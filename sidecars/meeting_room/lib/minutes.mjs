/**
 * Four-Column Meeting Minutes Generator & Atomic Markdown Exporter:
 * - Column 1: 共識結論 (consensus)
 * - Column 2: 具名分歧 (disagreements)
 * - Column 3: 待驗問題 (open_questions)
 * - Column 4: 漏網風險 (blind_spots)
 * Supports instant deterministic local drafting and optional transient Flash AI JSON refinement.
 */

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { GUARDRAILS, normalizeLang } from './config.mjs';

function resolvePathFollowSymlinks(targetPath) {
  const abs = resolve(targetPath);
  const tail = [];
  let cursor = abs;
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    tail.unshift(relative(parent, cursor));
    cursor = parent;
  }
  let realBase = cursor;
  try {
    realBase = realpathSync(cursor);
  } catch {
    realBase = cursor;
  }
  return tail.length > 0 ? join(realBase, ...tail) : realBase;
}

function cleanLines(val) {
  if (Array.isArray(val)) {
    return val.map((x) => String(x || '').trim()).filter(Boolean);
  }
  if (typeof val === 'string') {
    return val
      .split('\n')
      .map((s) => s.replace(/^[-*]\s+/, '').trim())
      .filter(Boolean);
  }
  return [];
}

function formatStamp(ts = Date.now()) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return {
    filePrefix: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`,
    human: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`,
  };
}

function safeSlug(str) {
  const cleaned = String(str || 'meeting')
    .replace(/[\/\\:*?"<>|\s]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48);
  return cleaned || 'meeting';
}

function summarizeSnippet(text, maxLen = 180) {
  const oneLine = String(text || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (oneLine.length <= maxLen) return oneLine;
  return `${oneLine.slice(0, maxLen)}…`;
}

function extractSentencesMatching(messages, regex, maxItems = 6, lang = 'zh-Hant') {
  const isEn = normalizeLang(lang) === 'en';
  const out = [];
  const seen = new Set();
  for (let i = messages.length - 1; i >= 0 && out.length < maxItems; i -= 1) {
    const m = messages[i];
    if (m.sender_kind !== 'seat') continue;
    const chunks = String(m.content || '')
      .split(/\n+|(?<=[。！？?!.])/)
      .map((s) => s.replace(/^[-*\d.)\s]+/, '').trim())
      .filter((s) => s.length >= 6);
    for (const c of chunks) {
      if (!regex.test(c)) continue;
      const item = isEn
        ? `"${m.sender_label}": ${summarizeSnippet(c, 160)}`
        : `「${m.sender_label}」：${summarizeSnippet(c, 160)}`;
      if (!seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
      if (out.length >= maxItems) break;
    }
  }
  return out;
}

export class MinutesManager {
  constructor({ store, agyClient, config, guardrails = GUARDRAILS, allowedBaseDir = '' }) {
    this.store = store;
    this.agyClient = agyClient;
    this.config = config;
    this.guardrails = guardrails;
    this.allowedBaseDir = allowedBaseDir;
  }

  async resolveDefaultMeetingsDir(meetingId) {
    const seats = this.store.listSeats(meetingId);
    const preferredSeat = seats.find((s) => !s.is_temp_goldfish) || seats[0];
    if (preferredSeat && typeof this.agyClient.getConversationMetadata === 'function') {
      const meta = await this.agyClient.getConversationMetadata(preferredSeat.conv_id);
      if (meta?.ok && meta.primaryWorkspace) {
        return join(meta.primaryWorkspace, 'meetings');
      }
    }
    return join(this.config.dataDir, 'meetings');
  }

  buildLocalDraft(meetingId, lang = 'zh-Hant') {
    const normLang = normalizeLang(lang);
    const isEn = normLang === 'en';
    const meeting = this.store.getMeeting(meetingId);
    if (!meeting) return null;
    const seats = this.store.listSeats(meetingId);
    const messages = this.store.listMessages(meetingId, { limit: 250 });
    const seatMsgs = messages.filter((m) => m.sender_kind === 'seat' && m.content?.trim());
    const userMsgs = messages.filter((m) => m.sender_kind === 'user' && m.content?.trim());

    const latestByConv = new Map();
    for (const m of seatMsgs) {
      if (m.sender_conv_id) latestByConv.set(m.sender_conv_id, m);
    }

    const consensus = [];
    if (userMsgs.length > 0) {
      const lastTopic = userMsgs[userMsgs.length - 1];
      consensus.push(
        `${isEn ? 'Core discussion topic' : '核心討論議題'}：${summarizeSnippet(lastTopic.content, 160)}`.replace(
          isEn ? '：' : '',
          isEn ? ': ' : '',
        ),
      );
    }
    const crossReviewMsgs = seatMsgs.filter((m) => m.mode === 'cross_review');
    if (crossReviewMsgs.length > 0) {
      consensus.push(
        isEn
          ? `Completed ${crossReviewMsgs.length} Round 2 cross-review replies; key takeaways:`
          : `已完成 ${crossReviewMsgs.length} 則第二輪交叉互評發言，以下整理收斂重點：`,
      );
    }
    for (const m of [...latestByConv.values()].slice(0, 4)) {
      consensus.push(
        isEn
          ? `"${m.sender_label}" key point: ${summarizeSnippet(m.content, 150)}`
          : `「${m.sender_label}」要點：${summarizeSnippet(m.content, 150)}`,
      );
    }
    if (consensus.length === 0) {
      consensus.push(
        isEn
          ? 'Not enough transcript messages yet to summarize consensus. Complete at least one discussion round first.'
          : '尚無足夠發言紀錄可供整理共識，請先完成至少一輪討論。',
      );
    }

    const disagreements = [];
    for (const seat of seats) {
      const m = latestByConv.get(seat.conv_id);
      if (m) {
        const tag = seat.is_temp_goldfish
          ? `${seat.alias}${isEn ? ' (Goldfish)' : '（金魚紅隊）'}`
          : seat.alias;
        disagreements.push(
          isEn
            ? `"${tag}" stance: ${summarizeSnippet(m.content, 170)}`
            : `「${tag}」立場：${summarizeSnippet(m.content, 170)}`,
        );
      }
    }
    if (disagreements.length === 0) {
      disagreements.push(
        isEn
          ? '(No multi-seat stances yet; try Blind Round 1 or Round 2 Cross-Review.)'
          : '（目前尚無多席對照立場，建議執行「盲測第一輪」或「二輪交叉互評」）',
      );
    }

    let openQuestions = extractSentencesMatching(
      seatMsgs,
      /[？?]|驗證|確認|待驗|測試|需檢查|請釐清|\bverify\b|\bconfirm\b|\bcheck\b|\bquestion\b|\btest\b/i,
      6,
      normLang,
    );
    if (openQuestions.length === 0) {
      openQuestions = [
        isEn
          ? 'Verify that edge cases and implementation scope are aligned across participating seats.'
          : '請確認：各席建議之邊界條件與實作成本是否已明確對齊。',
      ];
    }

    const goldfishIds = new Set(seats.filter((s) => s.is_temp_goldfish).map((s) => s.conv_id));
    const goldfishNotes = seatMsgs
      .filter((m) => goldfishIds.has(m.sender_conv_id))
      .map((m) =>
        isEn
          ? `"${m.sender_label} (Goldfish)" warning: ${summarizeSnippet(m.content, 180)}`
          : `「${m.sender_label}（金魚紅隊）」警告：${summarizeSnippet(m.content, 180)}`,
      )
      .slice(-4);
    const riskLines = extractSentencesMatching(
      seatMsgs,
      /風險|盲點|漏洞|邊界|反例|假設|失敗|衝突|遺漏|注意|\brisk\b|\bblind\b|\bedge\b|\bfail|\bbug\b|\bcounterexample\b/i,
      6,
      normLang,
    );
    let blindSpots = [...new Set([...goldfishNotes, ...riskLines])].slice(0, 8);
    if (blindSpots.length === 0) {
      blindSpots = [
        isEn
          ? 'No Goldfish red-team critiques or explicit risk flags detected yet.'
          : '目前尚未召喚金魚紅隊挑戰或未檢出顯著風險條目。',
      ];
    }

    const actionItems = seats
      .filter((s) => !s.is_temp_goldfish)
      .map((s) => ({
        seatId: s.id,
        convId: s.conv_id,
        alias: s.alias,
        instruction: isEn
          ? 'Review the consensus points and open questions from the Meeting Room minutes and follow up in this conversation.'
          : '請依據會議紀錄的共識結論與待驗問題，在原對話檢視對應項目並執行後續處理。',
      }));

    const title = isEn ? `${meeting.title} — Minutes` : `${meeting.title} — 會議紀要`;
    const markdown = this.renderMarkdown({
      meetingTitle: title,
      createdAt: Date.now(),
      seats,
      consensus,
      disagreements,
      open_questions: openQuestions,
      blind_spots: blindSpots,
      action_items: actionItems,
      lang: normLang,
    });

    return {
      title,
      consensus,
      disagreements,
      open_questions: openQuestions,
      blind_spots: blindSpots,
      action_items: actionItems,
      markdown,
    };
  }

  renderMarkdown({
    meetingTitle,
    createdAt = Date.now(),
    seats = [],
    consensus = [],
    disagreements = [],
    open_questions = [],
    blind_spots = [],
    action_items = [],
    lang = 'zh-Hant',
  }) {
    const isEn = normalizeLang(lang) === 'en';
    const stamp = formatStamp(createdAt).human;
    const seatNames =
      seats.length > 0
        ? seats
            .map((s) => `${s.alias}${s.is_temp_goldfish ? (isEn ? ' (Goldfish)' : '（金魚紅隊）') : ''}`)
            .join(isEn ? ', ' : '、')
        : isEn
          ? '(No seated participants)'
          : '（無入座席位）';

    const bulletList = (arr, emptyMsg) =>
      arr.length > 0 ? arr.map((x) => `- ${x}`).join('\n') : `- ${emptyMsg}`;

    const actionLines =
      Array.isArray(action_items) && action_items.length > 0
        ? action_items.map((a) => `- [${a.alias || a.seatId}] ${a.instruction}`).join('\n')
        : isEn
          ? '- None'
          : '- 暫無預設回寫項目';

    if (isEn) {
      return [
        `# ${meetingTitle}`,
        '',
        `- **Time**: ${stamp}`,
        `- **Participants**: ${seatNames}`,
        '',
        '## 1. Consensus',
        bulletList(consensus, 'No consensus items recorded yet'),
        '',
        '## 2. Attributed Disagreements',
        bulletList(disagreements, 'No disagreements recorded yet'),
        '',
        '## 3. Open Questions',
        bulletList(open_questions, 'No open questions recorded yet'),
        '',
        '## 4. Blind Spots & Risks',
        bulletList(blind_spots, 'No blind spots recorded yet'),
        '',
        '## 5. Follow-up & Approved Writeback',
        actionLines,
        '',
      ].join('\n');
    }

    return [
      `# ${meetingTitle}`,
      '',
      `- **時間**：${stamp}`,
      `- **與會席位**：${seatNames}`,
      '',
      '## 1. 共識結論',
      bulletList(consensus, '暫無共識條目'),
      '',
      '## 2. 具名分歧',
      bulletList(disagreements, '暫無具名分歧'),
      '',
      '## 3. 待驗問題',
      bulletList(open_questions, '暫無待驗問題'),
      '',
      '## 4. 漏網風險',
      bulletList(blind_spots, '暫無漏網風險'),
      '',
      '## 5. 後續行動與核准回寫建議',
      actionLines,
      '',
    ].join('\n');
  }

  _tryParseAiJson(rawText) {
    const stripped = String(rawText || '')
      .trim()
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
    const start = stripped.indexOf('{');
    const end = stripped.lastIndexOf('}');
    if (start === -1 || end <= start) return null;
    try {
      const obj = JSON.parse(stripped.slice(start, end + 1));
      if (!obj || typeof obj !== 'object') return null;
      const parsed = {
        consensus: cleanLines(obj.consensus),
        disagreements: cleanLines(obj.disagreements),
        open_questions: cleanLines(obj.open_questions),
        blind_spots: cleanLines(obj.blind_spots),
      };
      const hasContent =
        parsed.consensus.length > 0 ||
        parsed.disagreements.length > 0 ||
        parsed.open_questions.length > 0 ||
        parsed.blind_spots.length > 0;
      return hasContent ? parsed : null;
    } catch {
      return null;
    }
  }

  async generateMinutes({ meetingId, useAi = false, lang = 'zh-Hant' } = {}) {
    const normLang = normalizeLang(lang);
    const isEn = normLang === 'en';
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
        error: isEn ? 'This meeting room is already closed' : '此會議室已結束，無法產生紀要',
      };
    }
    const messages = this.store.listMessages(meetingId, { limit: 250 });
    if (messages.length === 0) {
      return {
        ok: false,
        errorCode: 'minutes_empty_history',
        error: isEn
          ? 'No messages in this meeting yet to generate minutes'
          : '本場次尚無發言紀錄，無法產生會議紀要',
      };
    }

    const draft = this.buildLocalDraft(meetingId, normLang);
    const defaultDir = await this.resolveDefaultMeetingsDir(meetingId);

    if (!useAi) {
      const saved = this.store.saveMinutes({
        meeting_id: meetingId,
        ...draft,
        generated_by: 'local',
      });
      return { ok: true, minutes: saved, defaultDir, fallbackReason: '' };
    }

    const seats = this.store.listSeats(meetingId);
    const projectId =
      seats.find((s) => !s.is_temp_goldfish && s.project_id)?.project_id ||
      this.agyClient.config?.projectId ||
      '';

    const createRes = await this.agyClient.createConversation({
      projectId,
      title: isEn ? '[Minutes Synthesis Temp]' : '[會議紀要統整暫存]',
      model: 'flash',
      tags: ['meeting-room-synthesizer'],
      prompt: null,
    });

    if (!createRes.ok || !createRes.convId) {
      const saved = this.store.saveMinutes({
        meeting_id: meetingId,
        ...draft,
        generated_by: 'local',
      });
      return {
        ok: true,
        minutes: saved,
        defaultDir,
        fallbackReason: isEn
          ? `Could not create AI synthesizer chat, used local summary (${createRes.error || createRes.httpStatus})`
          : `無法建立 AI 統整對話，已改用本機整理：${createRes.error || createRes.httpStatus}`,
      };
    }

    const tempConvId = createRes.convId;
    this.store.registerGoldfish({
      convId: tempConvId,
      meetingId,
      alias: isEn ? 'Minutes Synthesizer' : '紀要統整暫存',
      model: 'flash',
      title: isEn ? '[Minutes Synthesis Temp]' : '[會議紀要統整暫存]',
    });

    let aiResult = null;
    let fallbackReason = '';
    try {
      const turnId = randomUUID().slice(0, 8);
      const transcriptDigest = messages
        .slice(-18)
        .map((m) => `- [${m.mode}] ${m.sender_label}: ${summarizeSnippet(m.content, 260)}`)
        .join('\n')
        .slice(0, 4200);

      const prompt = isEn
        ? [
            `[Meeting Room Minutes Synthesis | Session: ${meeting.title} | Turn: [MR-TURN:${turnId}]]`,
            'Act as a neutral meeting scribe. This is an isolated automated data summarization task: do NOT read any external files, do NOT call any tools, and output ONLY a single valid JSON object in English.',
            'Summarize the attributed discussion log below into 4 columns with no extra prose outside the JSON.',
            'JSON schema:',
            '{"consensus":["..."],"disagreements":["..."],"open_questions":["..."],"blind_spots":["..."]}',
            'Requirements: each field is an array of 2-5 concise strings; keep seat attribution ("Seat Name": ...) in disagreements and blind_spots.',
            `[Transcript Log]\n${transcriptDigest}`,
          ].join('\n\n')
        : [
            `[會議室紀要統整｜場次：${meeting.title}｜回合：[MR-TURN:${turnId}]]`,
            '請擔任中立會議紀錄員；這是獨立自動化資料整理任務，請勿讀取任何外部檔案（包含 MEMORY.md），不要呼叫任何工具，直接輸出單一純 JSON 物件（繁體中文）。',
            '請根據下列具名發言紀錄整理四欄紀要，不得包含 JSON 以外的解釋文字。',
            'JSON schema：',
            '{"consensus":["..."],"disagreements":["..."],"open_questions":["..."],"blind_spots":["..."]}',
            '要求：每個欄位皆為字串陣列（2–5 條）；disagreements 與 blind_spots 務必保留具名席位來源（「席位名」：...）。',
            `【發言紀錄】\n${transcriptDigest}`,
          ].join('\n\n');

      const baseLines = this.agyClient.readTranscriptLines(tempConvId, true).length;
      const sendRes = await this.agyClient.sendToConversation(tempConvId, prompt, {
        preferAsUser: true,
        model: 'flash',
        title: isEn ? 'Minutes Synthesis' : '會議紀要統整',
      });

      if (!sendRes.ok) {
        const errText = sendRes.stderr || sendRes.stdout || 'send_failed';
        fallbackReason = isEn
          ? `AI synthesis dispatch failed (${errText}), used local summary`
          : `AI 統整送訊失敗：${errText}`;
      } else {
        const deadline = Date.now() + this.guardrails.MINUTES_AI_TIMEOUT_MS;
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, this.guardrails.TURN_POLL_INTERVAL_MS));
          const st = await this.agyClient.getConversationState(tempConvId);
          if (!st.ok || !st.runState || st.runState === 'UNKNOWN') continue;
          const reply = this.agyClient.findTurnReply(tempConvId, turnId, baseLines, st.runState);
          if (reply.found) {
            if (reply.isError) {
              fallbackReason = reply.error || (isEn ? 'AI synthesis turn error' : 'AI 統整回合錯誤');
            } else {
              aiResult = this._tryParseAiJson(reply.content);
              if (!aiResult) {
                fallbackReason = isEn
                  ? `AI returned non-JSON output (len=${String(reply.content || '').length}), fell back to local summary`
                  : `AI 回覆非有效四欄 JSON（len=${String(reply.content || '').length}），已自動降級本機統整`;
              }
            }
            break;
          }
        }
        if (!aiResult && !fallbackReason) {
          fallbackReason = isEn
            ? 'AI synthesis timed out, fell back to local summary'
            : 'AI 統整等候逾時，已自動降級本機統整';
        }
      }
    } finally {
      await this.agyClient.deleteConversation(tempConvId);
      this.store.markGoldfishDeleted(tempConvId);
    }

    if (fallbackReason) {
      console.error('[minutes:ai] fallback:', fallbackReason);
    }

    const finalPayload = aiResult
      ? {
          ...draft,
          consensus: aiResult.consensus.length > 0 ? aiResult.consensus : draft.consensus,
          disagreements: aiResult.disagreements.length > 0 ? aiResult.disagreements : draft.disagreements,
          open_questions: aiResult.open_questions.length > 0 ? aiResult.open_questions : draft.open_questions,
          blind_spots: aiResult.blind_spots.length > 0 ? aiResult.blind_spots : draft.blind_spots,
        }
      : draft;

    finalPayload.markdown = this.renderMarkdown({
      meetingTitle: finalPayload.title,
      createdAt: Date.now(),
      seats,
      ...finalPayload,
      lang: normLang,
    });

    const latestMeeting = this.store.getMeeting(meetingId);
    if (!latestMeeting) {
      return {
        ok: false,
        errorCode: 'meeting_not_found',
        error: isEn ? 'Meeting room not found' : '找不到指定的會議室場次',
      };
    }
    if (latestMeeting.status === 'closed') {
      return {
        ok: false,
        errorCode: 'meeting_closed',
        error: isEn ? 'This meeting room was closed while generating minutes' : '會議室在整理紀要期間已結束，已取消寫入',
      };
    }

    const saved = this.store.saveMinutes({
      meeting_id: meetingId,
      ...finalPayload,
      generated_by: aiResult ? 'ai:flash' : 'local',
    });

    return { ok: true, minutes: saved, defaultDir, fallbackReason };
  }

  async saveMinutesToFile({
    meetingId,
    minutesId = '',
    title = '',
    consensus,
    disagreements,
    open_questions,
    blind_spots,
    action_items,
    targetDir = '',
    lang = 'zh-Hant',
  } = {}) {
    const normLang = normalizeLang(lang);
    const isEn = normLang === 'en';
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
        error: isEn ? 'This meeting room is already closed' : '此會議室已結束，無法儲存紀要',
      };
    }

    const seats = this.store.listSeats(meetingId);
    const existing = minutesId ? this.store.getMinutes(minutesId) : null;
    if (existing && existing.meeting_id !== meetingId) {
      return {
        ok: false,
        errorCode: 'minutes_room_mismatch',
        error: isEn
          ? 'This minutes draft belongs to a different meeting room'
          : '此會議紀要草稿屬於另一個會議室，已拒絕跨場次覆寫',
      };
    }
    const cleanTitle = String(
      title || existing?.title || `${meeting.title} — ${isEn ? 'Minutes' : '會議紀要'}`,
    ).trim();
    const cols = {
      consensus: cleanLines(consensus ?? existing?.consensus ?? []),
      disagreements: cleanLines(disagreements ?? existing?.disagreements ?? []),
      open_questions: cleanLines(open_questions ?? existing?.open_questions ?? []),
      blind_spots: cleanLines(blind_spots ?? existing?.blind_spots ?? []),
      action_items: Array.isArray(action_items) ? action_items : existing?.action_items || [],
    };

    const rawDir = String(targetDir || '').trim() || (await this.resolveDefaultMeetingsDir(meetingId));
    const resolvedDir = resolve(rawDir);
    const baseDir = resolve(this.allowedBaseDir || homedir());
    const realBaseDir = resolvePathFollowSymlinks(baseDir);
    const realTargetDir = resolvePathFollowSymlinks(resolvedDir);
    const rel = relative(realBaseDir, realTargetDir);
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      return {
        ok: false,
        errorCode: 'minutes_path_outside_allowed',
        params: { path: resolvedDir },
        error: isEn
          ? `Refused to write outside allowed directory: ${resolvedDir}`
          : `拒絕寫入許可範圍以外的系統路徑：${resolvedDir}`,
      };
    }

    mkdirSync(resolvedDir, { recursive: true });
    const stamp = formatStamp(Date.now()).filePrefix;
    const fileName = `${stamp}-${safeSlug(meeting.title)}.md`;
    const finalPath = join(resolvedDir, fileName);
    const tmpPath = `${finalPath}.tmp.${process.pid}.${Date.now()}`;

    const markdown = this.renderMarkdown({
      meetingTitle: cleanTitle,
      createdAt: existing?.created_at || Date.now(),
      seats,
      ...cols,
      lang: normLang,
    });

    writeFileSync(tmpPath, markdown, 'utf8');
    renameSync(tmpPath, finalPath);

    const saved = this.store.saveMinutes({
      id: existing?.id,
      meeting_id: meetingId,
      title: cleanTitle,
      ...cols,
      markdown,
      file_path: finalPath,
      generated_by: existing?.generated_by || 'local',
    });

    return { ok: true, filePath: finalPath, minutes: saved };
  }
}
