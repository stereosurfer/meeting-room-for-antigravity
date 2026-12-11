/**
 * Meeting Room orchestration bus:
 * - Directed (@mention / selected seats)
 * - Blind Fan-Out (parallel, sealed Round 1)
 * - Round-Robin (sequential by locked seat position, each seeing prior replies)
 * - Default busy queue + manual "馬上送出" override
 * - Instant Stop-All
 */

import { randomUUID } from 'node:crypto';
import { GUARDRAILS, normalizeLang } from './config.mjs';
import {
  buildMeetingPrompt,
  buildWritebackPrompt,
  evaluateAutoDispatchPolicy,
  parseMentions,
} from './guardrails.mjs';

export class MeetingBus {
  constructor({ store, agyClient, guardrails = GUARDRAILS }) {
    this.store = store;
    this.agyClient = agyClient;
    this.guardrails = guardrails;
    this.abortEpochs = new Map(); // meetingId -> number
    this.activeWatchers = new Map(); // dispatchId -> timer/cancelled flag
    this.busyTimers = new Map(); // dispatchId -> timer
    this.meetingLangs = new Map(); // meetingId -> 'en' | 'zh-Hant'
    this.dispatchDeliveredSeq = new Map(); // dispatchId -> snapshot seq included in prompt
    this.activeExchanges = new Map(); // meetingId -> multi-round Exchange Replies state
    this.disposed = false;
  }

  _getEpoch(meetingId) {
    return this.abortEpochs.get(meetingId) || 0;
  }

  _bumpEpoch(meetingId) {
    const next = this._getEpoch(meetingId) + 1;
    this.abortEpochs.set(meetingId, next);
    return next;
  }

  dispose() {
    this.disposed = true;
    for (const entry of this.activeWatchers.values()) {
      entry.cancelled = true;
      if (entry.timer) clearTimeout(entry.timer);
    }
    this.activeWatchers.clear();
    for (const timer of this.busyTimers.values()) {
      clearTimeout(timer);
    }
    this.busyTimers.clear();
    this.activeExchanges.clear();
  }

  _clearDispatchTimers(dispatchId) {
    const w = this.activeWatchers.get(dispatchId);
    if (w) {
      w.cancelled = true;
      if (w.timer) clearTimeout(w.timer);
      this.activeWatchers.delete(dispatchId);
    }
    const bt = this.busyTimers.get(dispatchId);
    if (bt) {
      clearTimeout(bt);
      this.busyTimers.delete(dispatchId);
    }
  }

  _refreshMeetingIdleStatus(meetingId) {
    const remaining = this.store.listActiveDispatches(meetingId);
    const meeting = this.store.getMeeting(meetingId);
    if (!meeting) return;
    if (remaining.length === 0 && meeting.status === 'running') {
      this.store.updateMeeting(meetingId, { status: 'idle' });
    }
  }

  /**
   * Starts a round in the selected mode ('directed' | 'blind' | 'round_robin').
   */
  async startRound({ meetingId, mode, prompt, targetSeatIds = [], readOnly = true, lang = 'zh-Hant', turns = null } = {}) {
    const normLang = normalizeLang(lang);
    this.meetingLangs.set(meetingId, normLang);
    this.activeExchanges.delete(meetingId);
    const cleanPrompt = String(prompt || '').trim();
    if (!cleanPrompt) {
      return { ok: false, error: '請輸入會議議題或發言內容' };
    }
    const meeting = this.store.getMeeting(meetingId);
    if (!meeting) {
      return { ok: false, error: '找不到指定的會議室場次' };
    }
    const seats = this.store.listSeats(meetingId);
    if (seats.length === 0) {
      return { ok: false, error: '會議室目前沒有入座對話，請先拖曳對話進來' };
    }

    const activeMode = ['directed', 'blind', 'round_robin'].includes(mode) ? mode : meeting.mode || 'directed';
    let selectedSeats = [];

    if (activeMode === 'directed') {
      const explicitSet = new Set(Array.isArray(targetSeatIds) ? targetSeatIds : []);
      const mentionIds = parseMentions(cleanPrompt, seats);
      for (const id of mentionIds) explicitSet.add(id);
      selectedSeats = seats.filter((s) => explicitSet.has(s.id));
      if (selectedSeats.length === 0) {
        return { ok: false, error: '點名模式請先勾選至少一個席位，或在訊息中使用 @別名 / @all' };
      }
    } else {
      selectedSeats = [...seats];
    }

    const roundId = randomUUID();
    const epoch = this._getEpoch(meetingId);
    const priorSnapshotSeq = this.store.getLatestMessageSeq(meetingId);

    // Record the user's message first; each non-blind seat sees messages up to priorSnapshotSeq.
    const userMsg = this.store.appendMessage({
      meeting_id: meetingId,
      round_id: roundId,
      turn_id: roundId,
      sender_kind: 'user',
      sender_conv_id: '',
      sender_label: normLang === 'en' ? 'Host' : '主持人',
      mode: activeMode,
      content: cleanPrompt,
      status: 'done',
    });

    this.store.updateMeeting(meetingId, { mode: activeMode, status: 'running' });

    const parsedTurns = Number.isInteger(Number(turns)) && Number(turns) > 0 ? Number(turns) : 0;
    const totalSlots =
      activeMode === 'round_robin'
        ? selectedSeats.length <= 1
          ? selectedSeats.length
          : parsedTurns >= 2
            ? Math.min(parsedTurns, 10)
            : selectedSeats.length
        : selectedSeats.length;

    const createdDispatches = [];
    for (let idx = 0; idx < totalSlots; idx += 1) {
      const seat = selectedSeats[idx % selectedSeats.length];
      const turnId = randomUUID().slice(0, 8);
      const isDeferredRoundRobin = activeMode === 'round_robin' && idx > 0;
      const isBlind = activeMode === 'blind';
      const deltaMessages = isBlind
        ? []
        : this.store
            .getDeltaMessages(meetingId, seat.last_seen_msg_seq, seat.conv_id, priorSnapshotSeq)
            .filter((m) => !(m.round_id === roundId && m.sender_kind === 'user'));
      const initialPrompt = isDeferredRoundRobin
        ? ''
        : buildMeetingPrompt({
            meetingTitle: meeting.title,
            mode: activeMode,
            turnId,
            seatAlias: seat.alias,
            agenda: cleanPrompt,
            deltaMessages,
            blindMode: isBlind,
            readOnly,
            isGoldfish: seat.is_temp_goldfish,
            rolePrompt: seat.role_prompt || '',
            lang: normLang,
          });

      const d = this.store.createDispatch({
        meeting_id: meetingId,
        round_id: roundId,
        turn_id: turnId,
        seat_id: seat.id,
        conv_id: seat.conv_id,
        seat_label: seat.alias,
        prompt: initialPrompt,
        hop: activeMode === 'round_robin' ? idx + 1 : 1,
        status: 'queued_waiting',
        reason: isDeferredRoundRobin ? `輪流接力等待第 ${idx}棒完成` : '準備送出',
      });
      if (!isDeferredRoundRobin) {
        this.dispatchDeliveredSeq.set(d.id, isBlind ? 0 : priorSnapshotSeq);
      }
      createdDispatches.push({ dispatch: d, seat, isDeferredRoundRobin, readOnly, agenda: cleanPrompt });
    }

    // Dispatch immediately (non-deferred ones); catch unexpected async errors per seat
    await Promise.all(
      createdDispatches
        .filter((item) => !item.isDeferredRoundRobin)
        .map((item) =>
          this._dispatchSeat(item.dispatch.id, {
            epoch,
            force: false,
            isManualUserTrigger: true,
          }),
        ),
    );

    return {
      ok: true,
      roundId,
      userMessage: userMsg,
      dispatches: createdDispatches.map((x) => this.store.getDispatch(x.dispatch.id)),
    };
  }

  async _dispatchSeat(dispatchId, { epoch, force = false, isManualUserTrigger = false } = {}) {
    if (this.disposed) return;
    const d = this.store.getDispatch(dispatchId);
    if (!d || d.status === 'stopped' || d.status === 'done') return;
    if (epoch !== undefined && this._getEpoch(d.meeting_id) !== epoch) return;

    const seat = this.store.getSeat(d.seat_id);
    const meeting = this.store.getMeeting(d.meeting_id);
    if (!seat || !meeting) {
      this.store.updateDispatch(dispatchId, { status: 'error', reason: '席位或會議室已移除' });
      this._refreshMeetingIdleStatus(d.meeting_id);
      return;
    }

    const recentAuto = this.store.countRecentDispatchesForSeat(seat.id);
    const lastDispatchedAt = this.store.getLastDispatchTimeForSeat(seat.id);
    const policy = evaluateAutoDispatchPolicy({
      hop: d.hop,
      seat,
      isManualUserTrigger,
      recentAutoCount: recentAuto,
      lastDispatchedAt,
      guardrails: this.guardrails,
    });
    if (!policy.allowed) {
      const cooldownMs = Number(this.guardrails?.AUTO_COOLDOWN_MS ?? GUARDRAILS.AUTO_COOLDOWN_MS);
      const remainMs = cooldownMs > 0 && lastDispatchedAt > 0 ? cooldownMs - (Date.now() - Number(lastDispatchedAt)) : 0;
      if (
        !isManualUserTrigger &&
        seat.auto_wake &&
        d.hop <= Number(this.guardrails?.MAX_AUTO_HOPS ?? GUARDRAILS.MAX_AUTO_HOPS) &&
        recentAuto < Number(this.guardrails?.AUTO_MAX_PER_HOUR ?? GUARDRAILS.AUTO_MAX_PER_HOUR) &&
        remainMs > 0 &&
        remainMs <= 5_000
      ) {
        this.store.updateDispatch(dispatchId, {
          status: 'queued_waiting',
          reason: `短暫冷卻（${Math.ceil(remainMs / 1000)} 秒後自動接力）`,
        });
        this._clearDispatchTimers(dispatchId);
        const timer = setTimeout(() => {
          this.busyTimers.delete(dispatchId);
          this._dispatchSeat(dispatchId, { epoch, force, isManualUserTrigger });
        }, remainMs + 60);
        this.busyTimers.set(dispatchId, timer);
        return;
      }
      this.store.updateDispatch(dispatchId, { status: 'stopped', reason: policy.reason });
      this._refreshMeetingIdleStatus(d.meeting_id);
      await this._advanceRoundRobinIfNeeded(d, epoch);
      await this._advanceExchangeIfNeeded(d.meeting_id, d.round_id, epoch);
      return;
    }

    // Check target conversation runState before dispatching
    const convState = await this.agyClient.getConversationState(d.conv_id);
    if (this.disposed || this._getEpoch(d.meeting_id) !== (epoch ?? this._getEpoch(d.meeting_id))) return;

    if (!force && convState.ok && convState.runState === 'RUN_STATE_RUNNING') {
      this.store.updateDispatch(dispatchId, {
        status: 'queued_busy',
        reason: '原對話忙碌中，已排隊待閒置送出（可按「馬上送出」）',
      });
      this._scheduleBusyRecheck(dispatchId, this._getEpoch(d.meeting_id));
      return;
    }

    // Build prompt lazily if this is a deferred Round-Robin turn so it sees the latest replies
    let promptText = d.prompt;
    if (!promptText) {
      const roundUserMsg = this.store
        .listMessages(meeting.id, { limit: 50 })
        .reverse()
        .find((m) => m.round_id === d.round_id && m.sender_kind === 'user');
      const snapshotSeq = this.store.getLatestMessageSeq(meeting.id);
      const deltaMessages = this.store
        .getDeltaMessages(meeting.id, seat.last_seen_msg_seq, seat.conv_id, snapshotSeq)
        .filter((m) => !(m.round_id === d.round_id && m.sender_kind === 'user'));
      this.dispatchDeliveredSeq.set(dispatchId, snapshotSeq);
      promptText = buildMeetingPrompt({
        meetingTitle: meeting.title,
        mode: meeting.mode,
        turnId: d.turn_id,
        seatAlias: seat.alias,
        agenda: roundUserMsg?.content || '',
        deltaMessages,
        blindMode: false,
        readOnly: true,
        isGoldfish: seat.is_temp_goldfish,
        rolePrompt: seat.role_prompt || '',
        lang: this.meetingLangs.get(meeting.id) || 'zh-Hant',
      });
    }

    const baseLines = this.agyClient.readTranscriptLines(d.conv_id, false).length;
    this.store.updateDispatch(dispatchId, {
      status: 'sending',
      prompt: promptText,
      base_line_count: baseLines,
      reason: force ? '手動強制送出中' : '正在喚醒原對話',
    });

    const sendRes = await this.agyClient.sendToConversation(d.conv_id, promptText, {
      preferAsUser: true,
      model: seat.preferred_model || '',
      title: `會議室｜${meeting.title}`,
    });

    if (this.disposed || this._getEpoch(d.meeting_id) !== (epoch ?? this._getEpoch(d.meeting_id))) return;

    if (!sendRes.ok) {
      this.dispatchDeliveredSeq.delete(dispatchId);
      this.store.updateDispatch(dispatchId, {
        status: 'error',
        send_mode: sendRes.usedMode || 'failed',
        reason: sendRes.stderr || sendRes.stdout || 'agentapi 送訊失敗',
      });
      this._refreshMeetingIdleStatus(d.meeting_id);
      this._advanceRoundRobinIfNeeded(d, this._getEpoch(d.meeting_id));
      return;
    }

    // Advance seat cursor only to the exact snapshot seq actually included in this prompt
    const deliveredSeq = this.dispatchDeliveredSeq.get(dispatchId) || 0;
    this.dispatchDeliveredSeq.delete(dispatchId);
    if (deliveredSeq > seat.last_seen_msg_seq) {
      this.store.updateSeat(seat.id, { last_seen_msg_seq: deliveredSeq });
    }

    this.store.updateDispatch(dispatchId, {
      status: 'waiting_reply',
      send_mode: sendRes.usedMode || 'as-user',
      reason: sendRes.usedMode === 'as-user' ? '等待回覆（--as-user）' : '等待回覆（系統訊息備援）',
    });

    this._startReplyWatcher(dispatchId, this._getEpoch(d.meeting_id));
  }

  _scheduleBusyRecheck(dispatchId, epoch) {
    this._clearDispatchTimers(dispatchId);
    const timer = setTimeout(async () => {
      this.busyTimers.delete(dispatchId);
      if (this.disposed) return;
      const current = this.store.getDispatch(dispatchId);
      if (!current || current.status !== 'queued_busy') return;
      if (this._getEpoch(current.meeting_id) !== epoch) return;

      const convState = await this.agyClient.getConversationState(current.conv_id);
      if (this.disposed || this._getEpoch(current.meeting_id) !== epoch) return;

      if (!convState.ok || convState.runState === 'RUN_STATE_RUNNING') {
        this._scheduleBusyRecheck(dispatchId, epoch);
        return;
      }
      await this._dispatchSeat(dispatchId, { epoch, force: false, isManualUserTrigger: true });
    }, this.guardrails.BUSY_RECHECK_INTERVAL_MS);

    this.busyTimers.set(dispatchId, timer);
  }

  _startReplyWatcher(dispatchId, epoch) {
    this._clearDispatchTimers(dispatchId);
    const state = { cancelled: false, timer: null, startedAt: Date.now() };
    this.activeWatchers.set(dispatchId, state);

    const tick = async () => {
      if (this.disposed || state.cancelled) return;
      const current = this.store.getDispatch(dispatchId);
      if (!current || current.status !== 'waiting_reply') {
        this.activeWatchers.delete(dispatchId);
        return;
      }
      if (this._getEpoch(current.meeting_id) !== epoch) {
        this.activeWatchers.delete(dispatchId);
        return;
      }

      const convState = await this.agyClient.getConversationState(current.conv_id);
      if (this.disposed || state.cancelled || this._getEpoch(current.meeting_id) !== epoch) return;

      const reply = this.agyClient.findTurnReply(
        current.conv_id,
        current.turn_id,
        current.base_line_count,
        convState.runState,
      );

      if (reply.found) {
        this.activeWatchers.delete(dispatchId);
        if (reply.isError) {
          this.store.updateDispatch(dispatchId, { status: 'error', reason: reply.error || '回合錯誤' });
        } else {
          const meeting = this.store.getMeeting(current.meeting_id);
          this.store.appendMessage({
            meeting_id: current.meeting_id,
            round_id: current.round_id,
            turn_id: current.turn_id,
            sender_kind: 'seat',
            sender_conv_id: current.conv_id,
            sender_label: current.seat_label,
            mode: meeting?.mode || 'directed',
            content: reply.content,
            model: reply.model || '',
            input_tokens: reply.inputTokens || 0,
            output_tokens: reply.outputTokens || 0,
            cache_read_tokens: reply.cacheReadTokens || 0,
            send_mode: current.send_mode,
            status: 'done',
          });
          this.store.updateDispatch(dispatchId, { status: 'done', reason: '已完成發言' });
        }
        this._refreshMeetingIdleStatus(current.meeting_id);
        await this._advanceRoundRobinIfNeeded(current, epoch);
        await this._advanceExchangeIfNeeded(current.meeting_id, current.round_id, epoch);
        return;
      }

      if (Date.now() - state.startedAt >= this.guardrails.TURN_TIMEOUT_MS) {
        this.activeWatchers.delete(dispatchId);
        this.store.updateDispatch(dispatchId, {
          status: 'error',
          reason: `等候回覆逾時（超過 ${Math.round(this.guardrails.TURN_TIMEOUT_MS / 1000)} 秒）`,
        });
        this._refreshMeetingIdleStatus(current.meeting_id);
        await this._advanceRoundRobinIfNeeded(current, epoch);
        await this._advanceExchangeIfNeeded(current.meeting_id, current.round_id, epoch);
        return;
      }

      state.timer = setTimeout(tick, this.guardrails.TURN_POLL_INTERVAL_MS);
    };

    state.timer = setTimeout(tick, this.guardrails.TURN_POLL_INTERVAL_MS);
  }

  async _advanceRoundRobinIfNeeded(completedDispatch, epoch) {
    if (this.disposed || this._getEpoch(completedDispatch.meeting_id) !== epoch) return;
    const meeting = this.store.getMeeting(completedDispatch.meeting_id);
    if (!meeting || meeting.mode !== 'round_robin' || meeting.status === 'stopped') return;

    const roundDispatches = this.store.listDispatchesForRound(meeting.id, completedDispatch.round_id);

    const anyRunning = roundDispatches.some((d) =>
      ['queued_busy', 'sending', 'waiting_reply'].includes(d.status),
    );
    if (anyRunning) return;

    const next = roundDispatches.find((d) => d.status === 'queued_waiting');
    if (next) {
      await this._dispatchSeat(next.id, {
        epoch,
        force: false,
        isManualUserTrigger: false,
      });
    } else {
      this._refreshMeetingIdleStatus(meeting.id);
    }
  }

  /**
   * User override button 「馬上送出」 for a queued_busy dispatch.
   */
  async forceSendDispatch(dispatchId) {
    const d = this.store.getDispatch(dispatchId);
    if (!d) return { ok: false, error: '找不到指定的排隊任務' };
    if (d.status !== 'queued_busy' && d.status !== 'queued_waiting' && d.status !== 'stopped') {
      return { ok: false, error: `目前狀態（${d.status}）不需強制送出` };
    }
    this._clearDispatchTimers(dispatchId);
    if (d.status === 'stopped') {
      this.store.updateDispatch(dispatchId, { status: 'queued_waiting', reason: '使用者手動重新喚醒' });
    }
    const epoch = this._getEpoch(d.meeting_id);
    this.store.updateMeeting(d.meeting_id, { status: 'running' });
    await this._dispatchSeat(dispatchId, { epoch, force: true, isManualUserTrigger: true });
    return { ok: true, dispatch: this.store.getDispatch(dispatchId) };
  }

  cancelDispatch(dispatchId) {
    const d = this.store.getDispatch(dispatchId);
    if (!d) return { ok: false, error: '找不到指定的排隊任務' };
    if (d.status !== 'queued_busy' && d.status !== 'queued_waiting') {
      return { ok: false, error: '此席已送出並等待回覆中，請改用「停止本輪」中止' };
    }
    this._clearDispatchTimers(dispatchId);
    const updated = this.store.updateDispatch(dispatchId, { status: 'stopped', reason: '使用者取消排隊' });
    this._refreshMeetingIdleStatus(d.meeting_id);
    return { ok: true, dispatch: updated };
  }

  /**
   * Cancels all active dispatches for one conversation in a meeting (used when cleaning up goldfish seats).
   */
  cancelDispatchesForConv(meetingId, convId) {
    const active = this.store.listActiveDispatches(meetingId).filter((d) => d.conv_id === convId);
    for (const d of active) {
      this._clearDispatchTimers(d.id);
      this.store.updateDispatch(d.id, { status: 'stopped', reason: '金魚席位清理中止' });
    }
    this._refreshMeetingIdleStatus(meetingId);
    return active.length;
  }

  _collectRound1Dossier(meetingId) {
    const allMsgs = this.store.listMessages(meetingId, { limit: 150 });
    const seatMsgs = allMsgs.filter((m) => m.sender_kind === 'seat' && m.content?.trim());
    if (seatMsgs.length === 0) return null;

    // Prefer latest blind round that has replies; otherwise latest round with seat replies
    const blindSeatMsgs = seatMsgs.filter((m) => m.mode === 'blind');
    const refMsg = blindSeatMsgs.length > 0 ? blindSeatMsgs[blindSeatMsgs.length - 1] : seatMsgs[seatMsgs.length - 1];
    const refRoundId = refMsg.round_id;
    const roundMsgs = allMsgs.filter((m) => m.round_id === refRoundId);
    const roundUserMsg = roundMsgs.find((m) => m.sender_kind === 'user');
    let roundSeatMsgs = roundMsgs.filter((m) => m.sender_kind === 'seat' && m.content?.trim());

    // If reference round only had 1 speaker (e.g., directed test), supplement latest reply per other seats
    if (roundSeatMsgs.length <= 1) {
      const byConv = new Map();
      for (const m of seatMsgs) {
        if (m.sender_conv_id) byConv.set(m.sender_conv_id, m);
      }
      if (byConv.size > roundSeatMsgs.length) {
        roundSeatMsgs = [...byConv.values()];
      }
    }

    return {
      refRoundId,
      agenda: roundUserMsg?.content || '',
      stances: roundSeatMsgs,
    };
  }

  _formatCrossReviewContext(seat, dossier, lang = 'zh-Hant') {
    const isEn = normalizeLang(lang) === 'en';
    const maxTotal = this.guardrails.MAX_CONTEXT_DELTA_CHARS;
    const ownStance = dossier.stances.find((m) => m.sender_conv_id === seat.conv_id);
    const peerStances = dossier.stances.filter((m) => m.sender_conv_id !== seat.conv_id);

    const parts = [];
    if (dossier.agenda) {
      parts.push(`${isEn ? '[Round 1 Original Agenda]' : '【第一輪原議題】'}\n${dossier.agenda.slice(0, 600)}`);
    }
    if (ownStance) {
      parts.push(
        isEn
          ? `[Your Round 1 Stance (${seat.alias})]\n${String(ownStance.content || '').trim().slice(0, 1100)}`
          : `【你上一輪的立場（${seat.alias}）】\n${String(ownStance.content || '').trim().slice(0, 1100)}`,
      );
    } else {
      parts.push(
        isEn
          ? '[Role Hint] You did not participate in Round 1 and bring a fresh third-party perspective. Stay rigorously critical.'
          : '【身分提示】你未參與第一輪作答，屬於本輪新加入的第三方視角，請保持獨立批判。',
      );
    }

    if (peerStances.length > 0) {
      const peerLines = [];
      let budget = Math.max(800, maxTotal - parts.join('\n\n').length - 120);
      for (const p of peerStances) {
        const block = isEn
          ? `- Participant "${p.sender_label}":\n${String(p.content || '').trim()}`
          : `- 與會者「${p.sender_label}」：\n${String(p.content || '').trim()}`;
        if (block.length > budget) {
          if (budget > 120) {
            peerLines.push(`${block.slice(0, budget)}${isEn ? '… (truncated)' : '…（其餘略）'}`);
          }
          break;
        }
        peerLines.push(block);
        budget -= block.length + 1;
      }
      parts.push(
        `${isEn ? '[Peer Round 1 Stances (Attributed)]' : '【其他與會者上一輪立場（各出自具名席位）】'}\n${peerLines.join('\n')}`,
      );
    }
    return parts.join('\n\n');
  }

  /**
   * Phase 2 Round 2 Cross-Review: dispatches compiled Round 1 stances to seated participants (including Goldfish).
   */
  async startCrossReview({ meetingId, focusPrompt = '', targetSeatIds = [], readOnly = true, lang = 'zh-Hant' } = {}) {
    const normLang = normalizeLang(lang);
    this.meetingLangs.set(meetingId, normLang);
    this.activeExchanges.delete(meetingId);
    const isEn = normLang === 'en';
    const meeting = this.store.getMeeting(meetingId);
    if (!meeting) return { ok: false, error: '找不到指定的會議室場次' };
    const seats = this.store.listSeats(meetingId);
    if (seats.length === 0) return { ok: false, error: '會議室目前沒有入座對話' };

    const dossier = this._collectRound1Dossier(meetingId);
    if (!dossier || dossier.stances.length === 0) {
      return { ok: false, error: '尚無第一輪席位發言紀錄，請先完成一輪討論再進行二輪交叉互評' };
    }

    const explicitSet = new Set(Array.isArray(targetSeatIds) ? targetSeatIds : []);
    const selectedSeats = explicitSet.size > 0 ? seats.filter((s) => explicitSet.has(s.id)) : [...seats];
    if (selectedSeats.length === 0) return { ok: false, error: '找不到符合的目標席位' };

    const reviewAgenda =
      String(focusPrompt || '').trim() ||
      (isEn
        ? 'Round 2 Cross-Review: critique each seat’s Round 1 stance to uncover hidden assumptions, risks, and verification questions.'
        : '第二輪交叉互評：請檢視各席第一輪立場，具體挑出假設盲點、漏網風險與拍板前必驗問題。');
    const roundId = randomUUID();
    const epoch = this._getEpoch(meetingId);

    const userMsg = this.store.appendMessage({
      meeting_id: meetingId,
      round_id: roundId,
      turn_id: roundId,
      sender_kind: 'user',
      sender_conv_id: '',
      sender_label: isEn ? 'Host' : '主持人',
      mode: 'cross_review',
      content: reviewAgenda,
      status: 'done',
    });

    this.store.updateMeeting(meetingId, { mode: 'cross_review', status: 'running' });

    const createdDispatches = [];
    for (const seat of selectedSeats) {
      const turnId = randomUUID().slice(0, 8);
      const crossReviewContext = this._formatCrossReviewContext(seat, dossier, normLang);
      const prompt = buildMeetingPrompt({
        meetingTitle: meeting.title,
        mode: 'cross_review',
        turnId,
        seatAlias: seat.alias,
        agenda: reviewAgenda,
        crossReviewContext,
        blindMode: false,
        readOnly,
        isGoldfish: seat.is_temp_goldfish,
        rolePrompt: seat.role_prompt || '',
        lang: normLang,
      });
      const d = this.store.createDispatch({
        meeting_id: meetingId,
        round_id: roundId,
        turn_id: turnId,
        seat_id: seat.id,
        conv_id: seat.conv_id,
        seat_label: seat.alias,
        prompt,
        hop: 1,
        status: 'queued_waiting',
        reason: '準備進行第二輪交叉互評',
      });
      const maxStanceSeq = Math.max(seat.last_seen_msg_seq, ...dossier.stances.map((m) => m.seq || 0));
      this.dispatchDeliveredSeq.set(d.id, maxStanceSeq);
      createdDispatches.push(d);
    }

    await Promise.all(
      createdDispatches.map((d) =>
        this._dispatchSeat(d.id, { epoch, force: false, isManualUserTrigger: true }),
      ),
    );

    return {
      ok: true,
      roundId,
      userMessage: userMsg,
      dispatches: createdDispatches.map((d) => this.store.getDispatch(d.id)),
    };
  }

  /**
   * Dispatches peer replies directly to each participating seat for 1..N sequential mutual exchange rounds (capped by MAX_AUTO_HOPS).
   */
  async exchangeReplies({
    meetingId,
    prompt = '',
    targetSeatIds = [],
    readOnly = true,
    lang = 'zh-Hant',
    rounds = 1,
  } = {}) {
    const normLang = normalizeLang(lang);
    this.meetingLangs.set(meetingId, normLang);
    this.activeExchanges.delete(meetingId);
    const isEn = normLang === 'en';
    const meeting = this.store.getMeeting(meetingId);
    if (!meeting) {
      return { ok: false, error: isEn ? 'Meeting room not found' : '找不到指定的會議室場次' };
    }
    const seats = this.store.listSeats(meetingId);
    if (seats.length < 2) {
      return {
        ok: false,
        error: isEn
          ? 'At least 2 seated conversations are needed to exchange replies'
          : '至少需要 2 個入座對話才能互相回應',
      };
    }
    const seatMsgsExist = this.store
      .listMessages(meetingId, { limit: 100 })
      .some((m) => m.sender_kind === 'seat' && String(m.content || '').trim());
    if (!seatMsgsExist) {
      return {
        ok: false,
        error: isEn
          ? 'No participant replies yet—send an opening agenda first'
          : '目前尚無任何與會者回覆，請先送出第一輪議題',
      };
    }

    const explicitSet = new Set(Array.isArray(targetSeatIds) ? targetSeatIds : []);
    const selectedSeats = explicitSet.size > 0 ? seats.filter((s) => explicitSet.has(s.id)) : [...seats];
    if (selectedSeats.length === 0) {
      return { ok: false, error: isEn ? 'No matching target seats found' : '找不到符合的目標席位' };
    }

    const maxHops = Number(this.guardrails?.MAX_AUTO_HOPS ?? GUARDRAILS.MAX_AUTO_HOPS);
    const totalRounds = Math.min(Math.max(1, Number(rounds) || 1), Math.max(1, maxHops));
    const epoch = this._getEpoch(meetingId);

    const firstPass = await this._runExchangePass({
      meetingId,
      prompt,
      targetSeatIds,
      readOnly,
      lang: normLang,
      epoch,
      passNum: 1,
      totalRounds,
      isManualUserTrigger: true,
    });
    if (!firstPass.ok) return firstPass;

    if (totalRounds > 1 && this._getEpoch(meetingId) === epoch && !this.disposed) {
      const hasStillActive = this.store.listActiveDispatches(meetingId).some((d) => d.round_id === firstPass.roundId);
      const exchangeState = {
        remainingRounds: totalRounds - 1,
        totalRounds,
        currentRoundNum: 1,
        currentRoundId: firstPass.roundId,
        prompt,
        targetSeatIds,
        readOnly,
        lang: normLang,
        epoch,
      };
      this.activeExchanges.set(meetingId, exchangeState);
      if (!hasStillActive) {
        await this._advanceExchangeIfNeeded(meetingId, firstPass.roundId, epoch);
      }
    }

    return {
      ...firstPass,
      totalRounds,
    };
  }

  async _runExchangePass({
    meetingId,
    prompt = '',
    targetSeatIds = [],
    readOnly = true,
    lang = 'zh-Hant',
    epoch,
    passNum = 1,
    totalRounds = 1,
    isManualUserTrigger = false,
  }) {
    const normLang = normalizeLang(lang);
    const isEn = normLang === 'en';
    const meeting = this.store.getMeeting(meetingId);
    if (!meeting) return { ok: false, error: isEn ? 'Meeting room not found' : '找不到指定的會議室場次' };
    const seats = this.store.listSeats(meetingId);
    const explicitSet = new Set(Array.isArray(targetSeatIds) ? targetSeatIds : []);
    const selectedSeats = explicitSet.size > 0 ? seats.filter((s) => explicitSet.has(s.id)) : [...seats];
    if (selectedSeats.length === 0) {
      return { ok: false, error: isEn ? 'No matching target seats found' : '找不到符合的目標席位' };
    }

    const baseAgenda =
      String(prompt || '').trim() ||
      (isEn
        ? 'Review the other participants’ latest replies above and respond directly to their concrete overlaps, disagreements, technical details, or open questions to move toward consensus.'
        : '請直接閱讀上述其他與會者的最新回覆，針對具體交集、分歧、技術細節或待對齊問題互相回應，推動下一步共識。');

    const exchangeAgenda =
      totalRounds > 1
        ? `${baseAgenda} (${isEn ? `Round ${passNum}/${totalRounds}` : `第 ${passNum}/${totalRounds} 回合`})`
        : baseAgenda;

    const roundId = randomUUID();
    const priorSnapshotSeq = this.store.getLatestMessageSeq(meetingId);

    const userMsg = this.store.appendMessage({
      meeting_id: meetingId,
      round_id: roundId,
      turn_id: roundId,
      sender_kind: 'user',
      sender_conv_id: '',
      sender_label: isEn ? 'Host' : '主持人',
      mode: 'directed',
      content: exchangeAgenda,
      status: 'done',
    });

    this.store.updateMeeting(meetingId, { mode: 'directed', status: 'running' });

    const createdDispatches = [];
    for (const seat of selectedSeats) {
      const turnId = randomUUID().slice(0, 8);
      let deltaMessages = this.store
        .getDeltaMessages(meetingId, seat.last_seen_msg_seq, seat.conv_id, priorSnapshotSeq)
        .filter((m) => m.sender_kind === 'seat' && String(m.content || '').trim());
      if (deltaMessages.length === 0 && passNum === 1) {
        deltaMessages = this.store.getLatestPeerMessages(meetingId, seat.conv_id);
      }

      const promptText = buildMeetingPrompt({
        meetingTitle: meeting.title,
        mode: 'directed',
        turnId,
        seatAlias: seat.alias,
        agenda: exchangeAgenda,
        deltaMessages,
        blindMode: false,
        readOnly,
        isGoldfish: seat.is_temp_goldfish,
        rolePrompt: seat.role_prompt || '',
        lang: normLang,
      });

      const d = this.store.createDispatch({
        meeting_id: meetingId,
        round_id: roundId,
        turn_id: turnId,
        seat_id: seat.id,
        conv_id: seat.conv_id,
        seat_label: seat.alias,
        prompt: promptText,
        hop: passNum,
        status: 'queued_waiting',
        reason: isEn ? `Preparing exchange (${passNum}/${totalRounds})` : `準備進行互相回應（${passNum}/${totalRounds}）`,
      });
      this.dispatchDeliveredSeq.set(d.id, priorSnapshotSeq);
      createdDispatches.push(d);
    }

    await Promise.all(
      createdDispatches.map((d) =>
        this._dispatchSeat(d.id, { epoch, force: false, isManualUserTrigger }),
      ),
    );

    return {
      ok: true,
      roundId,
      userMessage: userMsg,
      dispatches: createdDispatches.map((d) => this.store.getDispatch(d.id)),
    };
  }

  async _advanceExchangeIfNeeded(meetingId, completedRoundId, epoch) {
    if (this.disposed || this._getEpoch(meetingId) !== epoch) return;
    const ex = this.activeExchanges.get(meetingId);
    if (!ex || ex.epoch !== epoch || ex.currentRoundId !== completedRoundId) return;

    const roundDispatches = this.store.listDispatchesForRound(meetingId, completedRoundId);
    const anyActive = roundDispatches.some((d) =>
      ['queued_busy', 'queued_waiting', 'sending', 'waiting_reply'].includes(d.status),
    );
    if (anyActive) return;

    const anySucceeded = roundDispatches.some((d) => d.status === 'done');
    if (!anySucceeded || ex.remainingRounds <= 0) {
      this.activeExchanges.delete(meetingId);
      this._refreshMeetingIdleStatus(meetingId);
      return;
    }

    const meeting = this.store.getMeeting(meetingId);
    if (!meeting || meeting.status === 'stopped' || meeting.status === 'closed') {
      this.activeExchanges.delete(meetingId);
      return;
    }

    ex.remainingRounds -= 1;
    ex.currentRoundNum += 1;

    const nextPass = await this._runExchangePass({
      meetingId,
      prompt: ex.prompt,
      targetSeatIds: ex.targetSeatIds,
      readOnly: ex.readOnly,
      lang: ex.lang,
      epoch,
      passNum: ex.currentRoundNum,
      totalRounds: ex.totalRounds,
      isManualUserTrigger: false,
    });

    if (!nextPass.ok) {
      this.activeExchanges.delete(meetingId);
      this._refreshMeetingIdleStatus(meetingId);
      return;
    }
    ex.currentRoundId = nextPass.roundId;

    const nextActive = this.store.listActiveDispatches(meetingId).some((d) => d.round_id === nextPass.roundId);
    if (!nextActive) {
      await this._advanceExchangeIfNeeded(meetingId, nextPass.roundId, epoch);
    }
  }

  /**
   * Phase 2 Writeback Gate: dispatches user-approved instructions back to an Elephant seat (without read-only guard).
   */
  async dispatchApprovedWriteback({
    meetingId,
    minutesId = '',
    seatId,
    instruction,
    minutesFilePath = '',
    approved = false,
    lang = 'zh-Hant',
  } = {}) {
    const normLang = normalizeLang(lang);
    const isEn = normLang === 'en';
    if (approved !== true) {
      return { ok: false, error: '回寫施工必須先預覽並勾選核准才能送出' };
    }
    const meeting = this.store.getMeeting(meetingId);
    if (!meeting) return { ok: false, error: '找不到指定的會議室場次' };
    const seat = this.store.getSeat(seatId);
    if (!seat || seat.meeting_id !== meetingId) {
      return { ok: false, error: '找不到指定的回寫目標席位' };
    }
    if (seat.is_temp_goldfish) {
      return { ok: false, error: '禁止將正式回寫任務派往金魚臨時席，請選擇既有原對話席位' };
    }
    const cleanInstruction = String(instruction || '').trim();
    if (!cleanInstruction) {
      return { ok: false, error: '請輸入核准回寫的指示內容' };
    }

    const roundId = randomUUID();
    const turnId = randomUUID().slice(0, 8);
    const epoch = this._getEpoch(meetingId);
    const promptText = buildWritebackPrompt({
      meetingTitle: meeting.title,
      turnId,
      seatAlias: seat.alias,
      instruction: cleanInstruction,
      minutesFilePath,
      lang: normLang,
    });

    this.store.appendMessage({
      meeting_id: meetingId,
      round_id: roundId,
      turn_id: turnId,
      sender_kind: 'user',
      sender_conv_id: '',
      sender_label: isEn ? 'Host (Approved Writeback)' : '主持人（核准回寫）',
      mode: 'writeback',
      content: `${isEn ? '[Approved Writeback' : '【核准回寫'} → ${seat.alias}${isEn ? ']' : '】'}\n${cleanInstruction}`,
      status: 'done',
    });

    this.store.updateMeeting(meetingId, { status: 'running' });

    const d = this.store.createDispatch({
      meeting_id: meetingId,
      round_id: roundId,
      turn_id: turnId,
      seat_id: seat.id,
      conv_id: seat.conv_id,
      seat_label: seat.alias,
        prompt: promptText,
      hop: 1,
      status: 'queued_waiting',
      reason: '核准回寫送出中',
    });

    const writeback = this.store.createWriteback({
      meeting_id: meetingId,
      minutes_id: minutesId,
      seat_id: seat.id,
      conv_id: seat.conv_id,
      seat_label: seat.alias,
      prompt: promptText,
      dispatch_id: d.id,
      status: 'dispatched',
    });

    await this._dispatchSeat(d.id, { epoch, force: false, isManualUserTrigger: true });

    return {
      ok: true,
      writeback,
      dispatch: this.store.getDispatch(d.id),
    };
  }

  /**
   * Instant Stop-All: halts all pending queues, watchers, and round-robin relays immediately.
   * Returns any desktop conversations that were already mid-turn so the UI offers 1-click jump.
   */
  stopMeeting(meetingId) {
    this._bumpEpoch(meetingId);
    this.activeExchanges.delete(meetingId);
    const activeBeforeStop = this.store.stopAllDispatches(meetingId, '使用者按下「停止本輪」');
    for (const d of activeBeforeStop) {
      this._clearDispatchTimers(d.id);
    }
    const midTurnConversations = activeBeforeStop
      .filter((d) => d.status === 'waiting_reply' || d.status === 'sending')
      .map((d) => ({ convId: d.conv_id, alias: d.seat_label }));

    return {
      ok: true,
      stoppedCount: activeBeforeStop.length,
      midTurnConversations,
    };
  }
}
