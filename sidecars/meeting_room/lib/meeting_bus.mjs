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
    this.startingRounds = new Set(); // meetingId -> concurrency lock during round startup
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

  _assertOpenMeeting(meetingId, lang = 'zh-Hant') {
    const isEn = normalizeLang(lang) === 'en';
    const meeting = this.store.getMeeting(meetingId);
    if (!meeting) {
      return {
        ok: false,
        errorCode: 'meeting_not_found',
        error: isEn ? 'Meeting room not found' : '找不到指定的會議室場次',
      };
    }
    if (meeting.status === 'closed') {
      return {
        ok: false,
        errorCode: 'meeting_closed',
        error: isEn ? 'This meeting room is already closed' : '此會議室已結束，請先建立或切換至進行中的場次',
      };
    }
    return { ok: true, meeting };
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
    this.dispatchDeliveredSeq.clear();
    this.activeExchanges.clear();
    this.startingRounds.clear();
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
  async startRound({
    meetingId,
    mode,
    prompt,
    targetSeatIds = [],
    readOnly = true,
    lang = 'zh-Hant',
    turns = null,
    persistMode = true,
  } = {}) {
    const normLang = normalizeLang(lang);
    const isEn = normLang === 'en';
    this.meetingLangs.set(meetingId, normLang);
    const cleanPrompt = String(prompt || '').trim();
    if (!cleanPrompt) {
      return {
        ok: false,
        errorCode: 'empty_prompt',
        error: isEn ? 'Please enter a topic or message first' : '請輸入會議議題或發言內容',
      };
    }
    const openCheck = this._assertOpenMeeting(meetingId, normLang);
    if (!openCheck.ok) return openCheck;
    const meeting = openCheck.meeting;

    if (this.startingRounds.has(meetingId) || this.store.listActiveDispatches(meetingId).length > 0) {
      return {
        ok: false,
        errorCode: 'round_already_running',
        error: isEn
          ? 'A round is already running. Wait for it to finish or click Stop Round.'
          : '目前已有回合進行中，請等待完成或先按「停止本輪」',
      };
    }

    const seats = this.store.listSeats(meetingId);
    if (seats.length === 0) {
      return {
        ok: false,
        errorCode: 'no_seats',
        error: isEn
          ? 'No chats seated in this room yet—add or drag conversations first'
          : '會議室目前沒有入座對話，請先拖曳或加入對話',
      };
    }

    const COMPOSER_MODES = new Set(['directed', 'blind', 'round_robin']);
    const fallbackMode = COMPOSER_MODES.has(meeting.mode) ? meeting.mode : 'round_robin';
    const activeMode = COMPOSER_MODES.has(mode) ? mode : fallbackMode;
    let selectedSeats = [];

    if (activeMode === 'directed') {
      const explicitSet = new Set(Array.isArray(targetSeatIds) ? targetSeatIds : []);
      const mentionIds = parseMentions(cleanPrompt, seats);
      for (const id of mentionIds) explicitSet.add(id);
      selectedSeats = seats.filter((s) => explicitSet.has(s.id));
      if (selectedSeats.length === 0) {
        return {
          ok: false,
          errorCode: 'directed_needs_target',
          error: isEn
            ? 'In Directed mode, select at least one seat or mention @alias / @all'
            : '點名模式請先勾選至少一個席位，或在訊息中使用 @別名 / @all',
        };
      }
    } else {
      selectedSeats = [...seats];
    }

    this.startingRounds.add(meetingId);
    try {
      this.activeExchanges.delete(meetingId);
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
        sender_label: isEn ? 'Host' : '主持人',
        mode: activeMode,
        content: cleanPrompt,
        status: 'done',
      });

      this.store.updateMeeting(meetingId, persistMode ? { mode: activeMode, status: 'running' } : { status: 'running' });

      const maxHops = Math.max(1, Number(this.guardrails?.MAX_AUTO_HOPS ?? GUARDRAILS.MAX_AUTO_HOPS));
      const parsedTurns = Number.isInteger(Number(turns)) && Number(turns) > 0 ? Number(turns) : 0;
      const cappedTurns = parsedTurns > maxHops;
      const totalSlots =
        activeMode === 'round_robin'
          ? selectedSeats.length <= 1
            ? selectedSeats.length
            : parsedTurns > 0
              ? Math.min(parsedTurns, maxHops)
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
          round_mode: activeMode,
          read_only: readOnly,
          reason_code: isDeferredRoundRobin ? 'waiting_relay_turn' : 'preparing',
          reason_params: isDeferredRoundRobin ? { prevTurn: idx } : {},
          reason: isDeferredRoundRobin
            ? isEn
              ? `Waiting for turn ${idx} to finish`
              : `輪流接力等待第 ${idx} 棒完成`
            : isEn
              ? 'Preparing to send'
              : '準備送出',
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
        totalTurns: totalSlots,
        cappedTurns,
        skippedSeats: activeMode === 'round_robin' ? Math.max(0, selectedSeats.length - totalSlots) : 0,
        userMessage: userMsg,
        dispatches: createdDispatches.map((x) => this.store.getDispatch(x.dispatch.id)),
      };
    } finally {
      this.startingRounds.delete(meetingId);
    }
  }

  async _dispatchSeat(dispatchId, { epoch, force = false, isManualUserTrigger = false } = {}) {
    if (this.disposed) return;
    const d = this.store.getDispatch(dispatchId);
    if (!d || d.status === 'stopped' || d.status === 'done') return;
    if (epoch !== undefined && this._getEpoch(d.meeting_id) !== epoch) return;

    const seat = this.store.getSeat(d.seat_id);
    const meeting = this.store.getMeeting(d.meeting_id);
    const lang = this.meetingLangs.get(d.meeting_id) || 'zh-Hant';
    const isEn = normalizeLang(lang) === 'en';
    if (!seat || !meeting) {
      this.dispatchDeliveredSeq.delete(dispatchId);
      this.store.updateDispatch(dispatchId, {
        status: 'error',
        reason_code: 'seat_or_meeting_removed',
        reason_params: {},
        reason: isEn ? 'Seat or meeting room was removed' : '席位或會議室已移除',
      });
      this._refreshMeetingIdleStatus(d.meeting_id);
      return;
    }
    if (meeting.status === 'closed') {
      this.dispatchDeliveredSeq.delete(dispatchId);
      this.store.updateDispatch(dispatchId, {
        status: 'stopped',
        reason_code: 'meeting_closed',
        reason_params: {},
        reason: isEn ? 'Meeting room was closed' : '會議室已結束',
      });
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
      lang,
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
        const waitSecs = Math.ceil(remainMs / 1000);
        this.store.updateDispatch(dispatchId, {
          status: 'queued_waiting',
          reason_code: 'cooldown_short',
          reason_params: { seconds: waitSecs },
          reason: isEn
            ? `Brief cooldown (${waitSecs}s until auto-relay)`
            : `短暫冷卻（${waitSecs} 秒後自動接力）`,
        });
        this._clearDispatchTimers(dispatchId);
        const timer = setTimeout(() => {
          this.busyTimers.delete(dispatchId);
          this._dispatchSeat(dispatchId, { epoch, force, isManualUserTrigger });
        }, remainMs + 60);
        this.busyTimers.set(dispatchId, timer);
        return;
      }
      this.dispatchDeliveredSeq.delete(dispatchId);
      this.store.updateDispatch(dispatchId, {
        status: 'stopped',
        reason_code: policy.reasonCode || 'policy_blocked',
        reason_params: policy.params || {},
        reason: policy.reason,
      });
      this._refreshMeetingIdleStatus(d.meeting_id);
      const currentEpoch = epoch ?? this._getEpoch(d.meeting_id);
      await this._advanceRoundRobinIfNeeded(d, currentEpoch);
      await this._advanceExchangeIfNeeded(d.meeting_id, d.round_id, currentEpoch);
      return;
    }

    // Check target conversation runState before dispatching
    const convState = await this.agyClient.getConversationState(d.conv_id);
    if (this.disposed || this._getEpoch(d.meeting_id) !== (epoch ?? this._getEpoch(d.meeting_id))) return;

    if (!force && convState.ok && convState.runState === 'RUN_STATE_RUNNING') {
      this.store.updateDispatch(dispatchId, {
        status: 'queued_busy',
        reason_code: 'queued_busy',
        reason_params: {},
        reason: isEn
          ? 'Conversation busy; queued until idle (or click Send Now)'
          : '原對話忙碌中，已排隊待閒置送出（可按「馬上送出」）',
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
        mode: d.round_mode || 'round_robin',
        turnId: d.turn_id,
        seatAlias: seat.alias,
        agenda: roundUserMsg?.content || '',
        deltaMessages,
        blindMode: false,
        readOnly: d.read_only !== 0,
        isGoldfish: seat.is_temp_goldfish,
        rolePrompt: seat.role_prompt || '',
        lang,
      });
    }

    const baseLines = this.agyClient.readTranscriptLines(d.conv_id, false).length;
    this.store.updateDispatch(dispatchId, {
      status: 'sending',
      prompt: promptText,
      base_line_count: baseLines,
      reason_code: force ? 'sending_forced' : 'sending_waking',
      reason_params: {},
      reason: force
        ? isEn
          ? 'Force-sending message'
          : '手動強制送出中'
        : isEn
          ? 'Waking conversation'
          : '正在喚醒原對話',
    });

    const sendRes = await this.agyClient.sendToConversation(d.conv_id, promptText, {
      preferAsUser: true,
      model: seat.preferred_model || '',
      title: isEn ? `Meeting Room | ${meeting.title}` : `會議室｜${meeting.title}`,
    });

    if (this.disposed || this._getEpoch(d.meeting_id) !== (epoch ?? this._getEpoch(d.meeting_id))) return;

    if (!sendRes.ok) {
      this.dispatchDeliveredSeq.delete(dispatchId);
      const errDetail = sendRes.stderr || sendRes.stdout || 'send_failed';
      this.store.updateDispatch(dispatchId, {
        status: 'error',
        send_mode: sendRes.usedMode || 'failed',
        reason_code: 'send_failed',
        reason_params: { error: errDetail },
        reason: isEn ? `agentapi send failed: ${errDetail}` : sendRes.stderr || sendRes.stdout || 'agentapi 送訊失敗',
      });
      this._refreshMeetingIdleStatus(d.meeting_id);
      const currentEpoch = this._getEpoch(d.meeting_id);
      await this._advanceRoundRobinIfNeeded(d, currentEpoch);
      await this._advanceExchangeIfNeeded(d.meeting_id, d.round_id, currentEpoch);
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
      reason_code: sendRes.usedMode === 'as-user' ? 'waiting_reply_as_user' : 'waiting_reply_fallback',
      reason_params: {},
      reason:
        sendRes.usedMode === 'as-user'
          ? isEn
            ? 'Waiting for reply (--as-user)'
            : '等待回覆（--as-user）'
          : isEn
            ? 'Waiting for reply (system fallback)'
            : '等待回覆（系統訊息備援）',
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

      const isEn = normalizeLang(this.meetingLangs.get(current.meeting_id) || 'zh-Hant') === 'en';
      if (convState.ok && convState.runState && convState.runState !== 'UNKNOWN') {
        const reply = this.agyClient.findTurnReply(
          current.conv_id,
          current.turn_id,
          current.base_line_count,
          convState.runState,
        );

        if (reply.found) {
          this.activeWatchers.delete(dispatchId);
          if (reply.isError) {
            const errMsg = reply.error || '';
            this.store.updateDispatch(dispatchId, {
              status: 'error',
              reason_code: 'turn_error',
              reason_params: errMsg ? { error: errMsg } : {},
              reason: errMsg || (isEn ? 'Target conversation turn reported an error' : '目標對話回合回報錯誤'),
            });
          } else {
            const meeting = this.store.getMeeting(current.meeting_id);
            this.store.appendMessage({
              meeting_id: current.meeting_id,
              round_id: current.round_id,
              turn_id: current.turn_id,
              sender_kind: 'seat',
              sender_conv_id: current.conv_id,
              sender_label: current.seat_label,
              mode: current.round_mode || meeting?.mode || 'directed',
              content: reply.content,
              model: reply.model || '',
              input_tokens: reply.inputTokens || 0,
              output_tokens: reply.outputTokens || 0,
              cache_read_tokens: reply.cacheReadTokens || 0,
              send_mode: current.send_mode,
              status: 'done',
            });
            this.store.updateDispatch(dispatchId, {
              status: 'done',
              reason_code: 'turn_completed',
              reason_params: {},
              reason: isEn ? 'Completed reply' : '已完成發言',
            });
          }
          this._refreshMeetingIdleStatus(current.meeting_id);
          await this._advanceRoundRobinIfNeeded(current, epoch);
          await this._advanceExchangeIfNeeded(current.meeting_id, current.round_id, epoch);
          return;
        }
      }

      if (Date.now() - state.startedAt >= this.guardrails.TURN_TIMEOUT_MS) {
        const secs = Math.round(this.guardrails.TURN_TIMEOUT_MS / 1000);
        this.activeWatchers.delete(dispatchId);
        this.store.updateDispatch(dispatchId, {
          status: 'error',
          reason_code: 'turn_timeout',
          reason_params: { seconds: secs },
          reason: isEn ? `Timed out waiting for reply (over ${secs}s)` : `等候回覆逾時（超過 ${secs} 秒）`,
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
    if (!meeting || meeting.status === 'stopped' || meeting.status === 'closed') return;

    const roundDispatches = this.store.listDispatchesForRound(meeting.id, completedDispatch.round_id);
    const isRoundRobinRound =
      completedDispatch.round_mode === 'round_robin' ||
      roundDispatches.some((d) => d.round_mode === 'round_robin' || d.hop > 1);
    if (!isRoundRobinRound) return;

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
   * User override button 「馬上送出」 / Wake Now for a queued or stopped dispatch.
   */
  async forceSendDispatch(dispatchId, lang = '') {
    const d = this.store.getDispatch(dispatchId);
    const useLang = lang || (d ? this.meetingLangs.get(d.meeting_id) : 'zh-Hant') || 'zh-Hant';
    const isEn = normalizeLang(useLang) === 'en';
    if (!d) {
      return {
        ok: false,
        errorCode: 'dispatch_not_found',
        error: isEn ? 'Queued task not found' : '找不到指定的排隊任務',
      };
    }
    this.meetingLangs.set(d.meeting_id, normalizeLang(useLang));
    const openCheck = this._assertOpenMeeting(d.meeting_id, useLang);
    if (!openCheck.ok) return openCheck;
    if (
      d.round_mode === 'writeback' ||
      Boolean(d.send_mode) ||
      d.reason_code === 'sidecar_restarted_after_send' ||
      d.reason_code === 'goldfish_cleanup_stop'
    ) {
      return {
        ok: false,
        errorCode: 'dispatch_cannot_resend',
        error: isEn
          ? 'This task was already dispatched, is a writeback, or cannot be auto-resent. Open the source conversation first.'
          : '此任務已送出、屬核准回寫或不可重複喚醒，請先查看原對話狀態',
      };
    }
    if (d.status !== 'queued_busy' && d.status !== 'queued_waiting' && d.status !== 'stopped') {
      return {
        ok: false,
        errorCode: 'dispatch_not_forceable',
        params: { status: d.status },
        error: isEn
          ? `Cannot force-send in current state (${d.status})`
          : `目前狀態（${d.status}）不需強制送出`,
      };
    }
    this._clearDispatchTimers(dispatchId);
    if (d.status === 'stopped') {
      this.store.updateDispatch(dispatchId, {
        status: 'queued_waiting',
        reason_code: 'manual_wake',
        reason_params: {},
        reason: isEn ? 'Manually woken by user' : '使用者手動重新喚醒',
      });
    }
    const epoch = this._getEpoch(d.meeting_id);
    this.store.updateMeeting(d.meeting_id, { status: 'running' });
    await this._dispatchSeat(dispatchId, { epoch, force: true, isManualUserTrigger: true });
    return { ok: true, dispatch: this.store.getDispatch(dispatchId) };
  }

  cancelDispatch(dispatchId, lang = '') {
    const d = this.store.getDispatch(dispatchId);
    const useLang = lang || (d ? this.meetingLangs.get(d.meeting_id) : 'zh-Hant') || 'zh-Hant';
    const isEn = normalizeLang(useLang) === 'en';
    if (!d) {
      return {
        ok: false,
        errorCode: 'dispatch_not_found',
        error: isEn ? 'Queued task not found' : '找不到指定的排隊任務',
      };
    }
    if (d.status !== 'queued_busy' && d.status !== 'queued_waiting') {
      return {
        ok: false,
        errorCode: 'dispatch_not_cancellable',
        error: isEn
          ? 'Already sent and awaiting reply—click Stop Round instead'
          : '此席已送出並等待回覆中，請改用「停止本輪」中止',
      };
    }
    this._clearDispatchTimers(dispatchId);
    this.dispatchDeliveredSeq.delete(dispatchId);
    const updated = this.store.updateDispatch(dispatchId, {
      status: 'stopped',
      reason_code: 'user_cancel',
      reason_params: {},
      reason: isEn ? 'Cancelled from queue' : '使用者取消排隊',
    });
    this._refreshMeetingIdleStatus(d.meeting_id);
    return { ok: true, dispatch: updated };
  }

  /**
   * Cancels all active dispatches for one conversation in a meeting (used when cleaning up goldfish seats).
   */
  cancelDispatchesForConv(meetingId, convId) {
    const isEn = normalizeLang(this.meetingLangs.get(meetingId) || 'zh-Hant') === 'en';
    const active = this.store.listActiveDispatches(meetingId).filter((d) => d.conv_id === convId);
    for (const d of active) {
      this._clearDispatchTimers(d.id);
      this.dispatchDeliveredSeq.delete(d.id);
      this.store.updateDispatch(d.id, {
        status: 'stopped',
        reason_code: 'goldfish_cleanup_stop',
        reason_params: {},
        reason: isEn ? 'Stopped during Goldfish cleanup' : '金魚席位清理中止',
      });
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
    const isEn = normLang === 'en';
    const openCheck = this._assertOpenMeeting(meetingId, normLang);
    if (!openCheck.ok) return openCheck;
    const meeting = openCheck.meeting;

    if (this.startingRounds.has(meetingId) || this.store.listActiveDispatches(meetingId).length > 0) {
      return {
        ok: false,
        errorCode: 'round_already_running',
        error: isEn
          ? 'A round is already running. Wait for it to finish or click Stop Round.'
          : '目前已有回合進行中，請等待完成或先按「停止本輪」',
      };
    }

    const seats = this.store.listSeats(meetingId);
    if (seats.length === 0) {
      return {
        ok: false,
        errorCode: 'no_seats',
        error: isEn
          ? 'No chats seated in this room yet—add or drag conversations first'
          : '會議室目前沒有入座對話，請先拖曳或加入對話',
      };
    }

    const dossier = this._collectRound1Dossier(meetingId);
    if (!dossier || dossier.stances.length === 0) {
      return {
        ok: false,
        errorCode: 'cross_review_needs_round1',
        error: isEn
          ? 'No Round 1 participant replies yet—complete one discussion round first'
          : '尚無第一輪席位發言紀錄，請先完成一輪討論再進行二輪交叉互評',
      };
    }

    const explicitSet = new Set(Array.isArray(targetSeatIds) ? targetSeatIds : []);
    const selectedSeats = explicitSet.size > 0 ? seats.filter((s) => explicitSet.has(s.id)) : [...seats];
    if (selectedSeats.length === 0) {
      return {
        ok: false,
        errorCode: 'seat_not_found',
        error: isEn ? 'No matching target seats found' : '找不到符合的目標席位',
      };
    }

    this.startingRounds.add(meetingId);
    try {
      this.activeExchanges.delete(meetingId);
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

      this.store.updateMeeting(meetingId, { status: 'running' });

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
          round_mode: 'cross_review',
          read_only: readOnly,
          reason_code: 'cross_review_preparing',
          reason_params: {},
          reason: isEn ? 'Preparing Round 2 cross-review' : '準備進行第二輪交叉互評',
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
    } finally {
      this.startingRounds.delete(meetingId);
    }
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
    const isEn = normLang === 'en';
    const openCheck = this._assertOpenMeeting(meetingId, normLang);
    if (!openCheck.ok) return openCheck;

    if (this.startingRounds.has(meetingId) || this.store.listActiveDispatches(meetingId).length > 0) {
      return {
        ok: false,
        errorCode: 'round_already_running',
        error: isEn
          ? 'A round is already running. Wait for it to finish or click Stop Round.'
          : '目前已有回合進行中，請等待完成或先按「停止本輪」',
      };
    }

    const seats = this.store.listSeats(meetingId);
    if (seats.length < 2) {
      return {
        ok: false,
        errorCode: 'exchange_needs_two_seats',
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
        errorCode: 'exchange_needs_reply',
        error: isEn
          ? 'No participant replies yet—send an opening agenda first'
          : '目前尚無任何與會者回覆，請先送出第一輪議題',
      };
    }

    const explicitSet = new Set(Array.isArray(targetSeatIds) ? targetSeatIds : []);
    const selectedSeats = explicitSet.size > 0 ? seats.filter((s) => explicitSet.has(s.id)) : [...seats];
    if (selectedSeats.length === 0) {
      return {
        ok: false,
        errorCode: 'seat_not_found',
        error: isEn ? 'No matching target seats found' : '找不到符合的目標席位',
      };
    }

    const maxHops = Number(this.guardrails?.MAX_AUTO_HOPS ?? GUARDRAILS.MAX_AUTO_HOPS);
    const totalRounds = Math.min(Math.max(1, Number(rounds) || 1), Math.max(1, maxHops));
    const epoch = this._getEpoch(meetingId);

    this.startingRounds.add(meetingId);
    try {
      this.activeExchanges.delete(meetingId);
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
    } finally {
      this.startingRounds.delete(meetingId);
    }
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
    const openCheck = this._assertOpenMeeting(meetingId, normLang);
    if (!openCheck.ok) return openCheck;
    const meeting = openCheck.meeting;
    const seats = this.store.listSeats(meetingId);
    const explicitSet = new Set(Array.isArray(targetSeatIds) ? targetSeatIds : []);
    const selectedSeats = explicitSet.size > 0 ? seats.filter((s) => explicitSet.has(s.id)) : [...seats];
    if (selectedSeats.length === 0) {
      return {
        ok: false,
        errorCode: 'seat_not_found',
        error: isEn ? 'No matching target seats found' : '找不到符合的目標席位',
      };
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

    this.store.updateMeeting(meetingId, { status: 'running' });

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
        round_mode: 'directed',
        read_only: readOnly,
        reason_code: 'exchange_preparing',
        reason_params: { passNum, totalRounds },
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
    this.meetingLangs.set(meetingId, normLang);
    const isEn = normLang === 'en';
    if (approved !== true) {
      return {
        ok: false,
        errorCode: 'writeback_needs_approval',
        error: isEn
          ? 'Preview and check approval before sending writeback instructions'
          : '回寫施工必須先預覽並勾選核准才能送出',
      };
    }
    const openCheck = this._assertOpenMeeting(meetingId, normLang);
    if (!openCheck.ok) return openCheck;
    const meeting = openCheck.meeting;

    const cleanMinutesId = String(minutesId || '').trim();
    if (cleanMinutesId) {
      const minutesRow = this.store.getMinutes(cleanMinutesId);
      if (!minutesRow || minutesRow.meeting_id !== meetingId) {
        return {
          ok: false,
          errorCode: 'minutes_room_mismatch',
          error: isEn
            ? 'This minutes draft belongs to a different meeting room'
            : '此會議紀要草稿屬於另一個會議室，已拒絕跨場次核准回寫',
        };
      }
    }

    const seat = this.store.getSeat(seatId);
    if (!seat || seat.meeting_id !== meetingId) {
      return {
        ok: false,
        errorCode: 'seat_not_found',
        error: isEn ? 'Target writeback seat not found' : '找不到指定的回寫目標席位',
      };
    }
    if (seat.is_temp_goldfish) {
      return {
        ok: false,
        errorCode: 'writeback_goldfish_forbidden',
        error: isEn
          ? 'Writeback cannot target temporary Goldfish seats—pick an existing conversation seat'
          : '禁止將正式回寫任務派往金魚臨時席，請選擇既有原對話席位',
      };
    }
    const cleanInstruction = String(instruction || '').trim();
    if (!cleanInstruction) {
      return {
        ok: false,
        errorCode: 'writeback_empty_instruction',
        error: isEn ? 'Please enter writeback instructions' : '請輸入核准回寫的指示內容',
      };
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
      round_mode: 'writeback',
      read_only: false,
      reason_code: 'writeback_sending',
      reason_params: {},
      reason: isEn ? 'Sending approved writeback' : '核准回寫送出中',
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
  stopMeeting(meetingId, lang = '') {
    const useLang = lang || this.meetingLangs.get(meetingId) || 'zh-Hant';
    const isEn = normalizeLang(useLang) === 'en';
    this._bumpEpoch(meetingId);
    this.activeExchanges.delete(meetingId);
    const activeBeforeStop = this.store.stopAllDispatches(
      meetingId,
      isEn ? 'Stopped by user' : '使用者按下「停止本輪」',
      'user_stop',
    );
    for (const d of activeBeforeStop) {
      this._clearDispatchTimers(d.id);
      this.dispatchDeliveredSeq.delete(d.id);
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
