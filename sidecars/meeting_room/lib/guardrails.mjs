/**
 * Guardrails: mention parsing, read-only prompt framing, speaker attribution,
 * blind isolation, and auto-relay limits.
 */

import { DEFAULT_GOLDFISH_ROLE_PROMPT, DEFAULT_GOLDFISH_ROLE_PROMPT_EN, GUARDRAILS, normalizeLang } from './config.mjs';

/**
 * Resolves @mentions from agenda text against seated participants.
 * Supports `@all`, `@全員`, and `@<alias>` (case-insensitive).
 */
export function parseMentions(text, seats) {
  const raw = String(text || '');
  if (/(?:^|\s)@(?:all|全員)(?=$|[\s,，。：:；;!?！？])/i.test(raw)) {
    return seats.map((s) => s.id);
  }
  const matchedIds = [];
  const lower = raw.toLowerCase();
  for (const seat of seats) {
    const alias = String(seat.alias || '').trim();
    if (!alias) continue;
    const needle = `@${alias.toLowerCase()}`;
    let idx = lower.indexOf(needle);
    while (idx !== -1) {
      const beforeOk = idx === 0 || /[\s,，。：:；;(（\[]/.test(lower[idx - 1]);
      const afterPos = idx + needle.length;
      const afterOk =
        afterPos >= lower.length || /[\s,，。：:；;)）\]!?！？]/.test(lower[afterPos]);
      if (beforeOk && afterOk) {
        matchedIds.push(seat.id);
        break;
      }
      idx = lower.indexOf(needle, idx + 1);
    }
  }
  return matchedIds;
}

function formatDeltaTranscript(deltaMessages, maxChars = GUARDRAILS.MAX_CONTEXT_DELTA_CHARS, lang = 'zh-Hant') {
  if (!Array.isArray(deltaMessages) || deltaMessages.length === 0) return '';
  const isEn = normalizeLang(lang) === 'en';
  const blocks = [];
  let used = 0;
  const perMsgCap =
    deltaMessages.length > 1 ? Math.max(1200, Math.floor(maxChars / deltaMessages.length)) : maxChars;
  for (const m of deltaMessages) {
    const speaker =
      m.sender_kind === 'user'
        ? isEn
          ? 'Host (User)'
          : '主持人（使用者）'
        : isEn
          ? `Participant "${m.sender_label}"`
          : `與會者「${m.sender_label}」`;
    let body = String(m.content || '').trim();
    if (deltaMessages.length > 1 && body.length > perMsgCap) {
      body = `${body.slice(0, perMsgCap)}${isEn ? '… (truncated)' : '…（其餘略）'}`;
    }
    const block = isEn ? `- ${speaker}:\n${body}` : `- ${speaker}：\n${body}`;
    if (used + block.length > maxChars) {
      const remain = Math.max(0, maxChars - used);
      if (remain > 80) {
        blocks.push(`${block.slice(0, remain)}${isEn ? '… (truncated)' : '…（其餘略）'}`);
      }
      break;
    }
    blocks.push(block);
    used += block.length + 1;
  }
  return blocks.join('\n');
}

/**
 * Builds the prompt dispatched to a seated conversation with strict framing:
 * - [MR-TURN:<turnId>] tag for exact transcript matching
 * - Clear speaker role & attribution
 * - Optional read-only discussion guardrail (default true)
 * - Blind isolation vs cross-review rubric vs delta-only context
 */
export function buildMeetingPrompt({
  meetingTitle,
  mode,
  turnId,
  seatAlias,
  agenda,
  deltaMessages = [],
  blindMode = false,
  readOnly = true,
  isGoldfish = false,
  rolePrompt = '',
  crossReviewContext = '',
  lang = 'zh-Hant',
}) {
  const normLang = normalizeLang(lang);
  const isEn = normLang === 'en';

  const modeLabelsZh = {
    directed: '點名討論',
    blind: '盲測第一輪（彼此獨立作答）',
    round_robin: '圓桌輪流接力',
    cross_review: '第二輪交叉互評',
    writeback: '核准回寫施工',
  };
  const modeLabelsEn = {
    directed: 'Directed Discussion',
    blind: 'Blind Round 1 (Independent)',
    round_robin: 'Round-Robin Relay',
    cross_review: 'Round 2 Cross-Review',
    writeback: 'Approved Writeback',
  };

  const headerLines = isEn
    ? [
        `[Meeting Room | Session: ${meetingTitle} | Mode: ${modeLabelsEn[mode] || mode} | Turn: [MR-TURN:${turnId}]]`,
        `Your role in this session: "${seatAlias}".`,
      ]
    : [
        `[會議室通知｜場次：${meetingTitle}｜模式：${modeLabelsZh[mode] || mode}｜回合：[MR-TURN:${turnId}]]`,
        `你的本場會議角色稱呼：「${seatAlias}」。`,
      ];

  if (readOnly) {
    headerLines.push(
      isEn
        ? '[Read-Only Discussion Guardrail] You are in a Meeting Room session. Provide analysis, stances, and recommendations strictly based on your existing conversation context and the agenda below; do not modify files or run destructive/write actions unless explicitly approved later.'
        : '【唯讀討論護欄】目前在會議室開會，請僅根據你原本對話的脈絡與以下議題提供分析、立場與建議；未經使用者在原對話明確授權，請勿修改檔案或執行破壞性／寫入型操作。',
    );
  }

  const sections = [headerLines.join('\n')];

  if (isGoldfish) {
    const cleanRole = String(rolePrompt || '').trim();
    sections.push(
      isEn
        ? `[Goldfish Red-Team Role] ${cleanRole || DEFAULT_GOLDFISH_ROLE_PROMPT_EN}`
        : `【金魚紅隊角色】${cleanRole || DEFAULT_GOLDFISH_ROLE_PROMPT}`,
    );
  }

  if (blindMode) {
    sections.push(
      isEn
        ? '[Blind Isolation] This is Round 1 independent response: you cannot see other participants’ drafts. Provide your complete judgment and key reasoning directly.'
        : '【盲測隔離】本回合為第一輪獨立表態，你看不到其他與會者的草稿。請直接針對以下議題給出你的完整判斷與關鍵依據。',
    );
  } else if (mode === 'cross_review' && crossReviewContext) {
    sections.push(crossReviewContext);
    sections.push(
      isEn
        ? [
            '[Round 2 Cross-Review Rubric (No Empty Agreement)] Complete all three items clearly:',
            '1. Point out concrete, verifiable flaws, hidden assumptions, or missed risks in other seats’ arguments.',
            '2. State what part of your own stance you keep or revise after reviewing peer positions.',
            '3. List 1–3 critical open questions that must be verified before final sign-off.',
          ].join('\n')
        : [
            '【第二輪交叉互評規範（禁止空泛附和）】請確實完成以下三項：',
            '1. 指出其他席位論點中具體可驗證的弱點、隱含假設或漏網風險（勿只說「我同意」或客套話）。',
            '2. 說明你在看過其他席位觀點後，決定保留或修正哪些立場。',
            '3. 提出 1–3 個拍板前必須驗證的關鍵問題。',
          ].join('\n'),
    );
  } else {
    const deltaText = formatDeltaTranscript(deltaMessages, GUARDRAILS.MAX_CONTEXT_DELTA_CHARS, normLang);
    if (deltaText) {
      sections.push(
        isEn
          ? `[Prior Discussion Delta (Reference only; attributed to respective participants, not your own words)]\n${deltaText}`
          : `【本場會議先前發言紀錄（僅供參考，下列內容分別出自各與會者，非你自己的發言）】\n${deltaText}`,
      );
    }
  }

  sections.push(
    isEn
      ? `[Host Agenda / Instruction]\n${String(agenda || '').trim()}`
      : `【本回合主持人議題／指示】\n${String(agenda || '').trim()}`,
  );
  sections.push(
    isEn
      ? 'Please reply concisely with structured points; do not repeat the meeting rules.'
      : '請以精煉條理回覆你在本回合的意見，不需重複貼上會議規則。',
  );

  return sections.join('\n\n');
}

/**
 * Builds an explicit user-approved writeback prompt dispatched back to an Elephant conversation.
 * Intentionally omits the read-only guardrail because the user explicitly approved execution.
 */
export function buildWritebackPrompt({
  meetingTitle,
  turnId,
  seatAlias,
  instruction,
  minutesFilePath = '',
  lang = 'zh-Hant',
}) {
  const isEn = normalizeLang(lang) === 'en';
  const sections = [
    (isEn
      ? [
          `[Meeting Room Approved Writeback | Session: ${meetingTitle} | Turn: [MR-TURN:${turnId}]]`,
          `Your role: "${seatAlias}". The user reviewed the four-column minutes in the Meeting Room and explicitly approved the action below for execution in this conversation.`,
        ]
      : [
          `[會議室核准回寫｜場次：${meetingTitle}｜回合：[MR-TURN:${turnId}]]`,
          `你的本場角色：「${seatAlias}」。使用者已在會議室審閱四欄會議紀要並明確核准以下行動／施工指示，請在原對話脈絡中直接據此處理。`,
        ]
    ).join('\n'),
  ];

  const cleanFilePath = String(minutesFilePath || '').trim();
  if (cleanFilePath) {
    sections.push(
      isEn ? `[Saved Minutes Markdown File] ${cleanFilePath}` : `【實體會議紀要檔案】${cleanFilePath}`,
    );
  }

  sections.push(
    isEn
      ? `[Approved Action / Instruction]\n${String(instruction || '').trim()}`
      : `【核准執行內容】\n${String(instruction || '').trim()}`,
  );
  return sections.join('\n\n');
}

/**
 * Evaluates whether an automated dispatch (e.g., round-robin follow-up) is allowed.
 * Manual user-initiated sends bypass cooldown/auto_wake/rate-limit up to MAX_AUTO_HOPS.
 */
export function evaluateAutoDispatchPolicy({
  hop = 1,
  seat,
  isManualUserTrigger = false,
  recentAutoCount = 0,
  lastDispatchedAt = 0,
  now = Date.now(),
  guardrails = GUARDRAILS,
  lang = 'zh-Hant',
}) {
  const isEn = normalizeLang(lang) === 'en';
  if (!seat) {
    return {
      allowed: false,
      reasonCode: 'seat_not_found',
      params: {},
      reason: isEn ? 'Target seat not found' : '找不到目標席位',
    };
  }
  const maxHops = Number(guardrails?.MAX_AUTO_HOPS ?? GUARDRAILS.MAX_AUTO_HOPS);
  const maxPerHour = Number(guardrails?.AUTO_MAX_PER_HOUR ?? GUARDRAILS.AUTO_MAX_PER_HOUR);
  const cooldownMs = Number(guardrails?.AUTO_COOLDOWN_MS ?? GUARDRAILS.AUTO_COOLDOWN_MS);

  if (!isManualUserTrigger && hop > maxHops) {
    return {
      allowed: false,
      reasonCode: 'max_auto_hops',
      params: { maxHops },
      reason: isEn
        ? `Auto-relay limit reached (max ${maxHops} hops). Click Wake Now to continue.`
        : `已達自動接力上限（最多 ${maxHops} 跳），請按「手動喚醒」或手動點名繼續`,
    };
  }
  if (!isManualUserTrigger && !seat.auto_wake) {
    return {
      allowed: false,
      reasonCode: 'auto_wake_disabled',
      params: { alias: seat.alias },
      reason: isEn
        ? `Seat "${seat.alias}" has Auto-Wake disabled. Click Wake Now to trigger manually.`
        : `席位「${seat.alias}」已關閉 Auto-Wake，請手動點選喚醒`,
    };
  }
  if (!isManualUserTrigger && cooldownMs > 0 && lastDispatchedAt > 0) {
    const elapsed = now - Number(lastDispatchedAt);
    if (elapsed >= 0 && elapsed < cooldownMs) {
      const remainSec = Math.max(1, Math.ceil((cooldownMs - elapsed) / 1000));
      return {
        allowed: false,
        reasonCode: 'cooldown_active',
        params: { alias: seat.alias, seconds: remainSec },
        reason: isEn
          ? `Seat "${seat.alias}" is still in auto-wakeup cooldown (${remainSec}s remaining). Wait or click Wake Now.`
          : `席位「${seat.alias}」仍在自動喚醒冷卻期內（剩餘約 ${remainSec} 秒），請稍候或手動點選喚醒`,
      };
    }
  }
  if (!isManualUserTrigger && recentAutoCount >= maxPerHour) {
    return {
      allowed: false,
      reasonCode: 'rate_limit_hourly',
      params: { maxPerHour },
      reason: isEn
        ? `Hourly auto-wakeup limit reached (${maxPerHour}/hr).`
        : `已達每小時自動喚醒上限（${maxPerHour} 次）`,
    };
  }
  return { allowed: true, reasonCode: 'ok', params: {}, reason: 'ok' };
}
