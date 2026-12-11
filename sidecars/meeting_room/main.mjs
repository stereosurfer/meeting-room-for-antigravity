/**
 * Antigravity Meeting Room Plugin — Sidecar Entrypoint (Phase 1 MVP)
 *
 * Exposes loopback REST API routes via SidecarApp for:
 * - Listing Antigravity Desktop conversations & context health
 * - Creating/switching meetings & locking drag-ordered seats in SQLite WAL
 * - Starting rounds (Directed / Blind / Round-Robin)
 * - Instant Stop-All
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Response, SidecarApp } from 'sidecar_sdk';
import { AgyClient } from './lib/agy_client.mjs';
import { getRuntimeConfig, GOLDFISH_MODEL_PRESETS, normalizeLang } from './lib/config.mjs';
import { GoldfishManager } from './lib/goldfish.mjs';
import { MeetingBus } from './lib/meeting_bus.mjs';
import { MinutesManager } from './lib/minutes.mjs';
import { generateSessionToken, injectSessionMeta, verifyGetRequest, verifyPostRequest } from './lib/security.mjs';
import { MeetingStore } from './lib/store.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = join(__dirname, 'web');
const SESSION_TOKEN = generateSessionToken();

const config = getRuntimeConfig();
const store = new MeetingStore(join(config.dataDir, 'meeting_room.db'));
const recovered = store.recoverOrphanedDispatches();
if (recovered.recoveredDispatches > 0 || recovered.resetMeetings > 0) {
  console.log(
    `[meeting_room] Recovered ${recovered.recoveredDispatches} orphaned dispatches and reset ${recovered.resetMeetings} running meetings on startup.`,
  );
}
const agyClient = new AgyClient(config);
const bus = new MeetingBus({ store, agyClient });
const goldfishManager = new GoldfishManager({ store, agyClient, bus });
const minutesManager = new MinutesManager({ store, agyClient, config });

store.ensureDefaultMeeting();

function loadIndexHtml() {
  let html = readFileSync(join(WEB_DIR, 'index.html'), 'utf8');
  if (!html.includes('/preload.js')) {
    html = html.replace('</head>', '  <script src="/preload.js"></script>\n</head>');
  }
  return injectSessionMeta(html, SESSION_TOKEN);
}

function readStaticAsset(name, contentType) {
  const filePath = join(WEB_DIR, name);
  if (!existsSync(filePath)) {
    return new Response('Not Found', { status: 404, contentType: 'text/plain' });
  }
  return new Response(readFileSync(filePath, 'utf8'), {
    contentType,
    headers: { 'Cache-Control': 'no-store, no-cache, must-revalidate' },
  });
}

const app = new SidecarApp();

function assertMeetingEditable(meetingId, lang = 'zh-Hant') {
  const isEn = normalizeLang(lang) === 'en';
  const m = store.getMeeting(meetingId);
  if (!m) {
    return {
      ok: false,
      errorCode: 'meeting_not_found',
      error: isEn ? 'Meeting room not found' : '找不到指定的會議室場次',
    };
  }
  if (m.status === 'closed') {
    return {
      ok: false,
      errorCode: 'meeting_closed',
      error: isEn ? 'This meeting room is already closed' : '此會議室已結束，無法再修改或傳送訊息',
    };
  }
  return { ok: true, meeting: m };
}

function postApi(path, handler) {
  app.api(
    path,
    async (data, req) => {
      const check = verifyPostRequest({
        data,
        req,
        sessionToken: SESSION_TOKEN,
        webPort: config.webPort,
      });
      if (!check.ok) {
        return new Response(
          JSON.stringify({
            ok: false,
            errorCode: 'csrf_rejected',
            reason: check.reason,
            error: 'Session verification failed — please reload the Meeting Room panel.',
          }),
          {
            status: check.status || 403,
            contentType: 'application/json; charset=utf-8',
            headers: { 'Cache-Control': 'no-store' },
          },
        );
      }
      const cleanData = data && typeof data === 'object' ? { ...data } : {};
      delete cleanData._mrToken;
      return await handler(cleanData, req);
    },
    'POST',
  );
}

app.page('/', (_data, req) => {
  const hostCheck = verifyGetRequest({ req, webPort: config.webPort });
  if (!hostCheck.ok) {
    return new Response('Forbidden', { status: 403, contentType: 'text/plain' });
  }
  return new Response(loadIndexHtml(), {
    contentType: 'text/html; charset=utf-8',
    headers: { 'Cache-Control': 'no-store, no-cache, must-revalidate' },
  });
});

app.api('/styles.css', () => readStaticAsset('styles.css', 'text/css; charset=utf-8'), 'GET');
app.api('/i18n.js', () => readStaticAsset('i18n.js', 'application/javascript; charset=utf-8'), 'GET');
app.api('/app.js', () => readStaticAsset('app.js', 'application/javascript; charset=utf-8'), 'GET');

app.api(
  '/api/conversations',
  async (data, req) => {
    const hostCheck = verifyGetRequest({ req, webPort: config.webPort });
    if (!hostCheck.ok) {
      return new Response(JSON.stringify({ ok: false, errorCode: 'csrf_rejected', error: 'Invalid Host' }), {
        status: 403,
        contentType: 'application/json; charset=utf-8',
      });
    }
    const pageSize = Math.min(100, Math.max(10, Number(data?.pageSize || 60)));
    return await agyClient.listConversations({ pageSize, includeArchived: false });
  },
  'GET',
);

app.api(
  '/api/state',
  async (data, req) => {
    const hostCheck = verifyGetRequest({ req, webPort: config.webPort });
    if (!hostCheck.ok) {
      return new Response(JSON.stringify({ ok: false, errorCode: 'csrf_rejected', error: 'Invalid Host' }), {
        status: 403,
        contentType: 'application/json; charset=utf-8',
      });
    }
    const lang = normalizeLang(data?.lang);
    let meetings = store.listMeetings();
    const requestedId = typeof data?.meetingId === 'string' ? data.meetingId.trim() : '';
    const requestedMeeting = requestedId ? store.getMeeting(requestedId) : null;
    const activeMeeting =
      (requestedMeeting && requestedMeeting.status !== 'closed' ? requestedMeeting : null) ||
      meetings[0] ||
      store.ensureDefaultMeeting(lang);
    if (meetings.length === 0) {
      meetings = store.listMeetings();
    }

    const etag = store.computeStateVersion(activeMeeting.id);
    const includeConvs = data?.includeConversations === '1' || data?.includeConversations === 'true';

    if (data?.etag && data.etag === etag && !includeConvs) {
      return { ok: true, unchanged: true, etag, meetingId: activeMeeting.id };
    }

    const seats = store.listSeats(activeMeeting.id);
    const messages = store.listMessages(activeMeeting.id, { limit: 250 });
    const dispatches = store.listDispatches(activeMeeting.id, { limit: 120 });
    const goldfish = store.listActiveGoldfish(activeMeeting.id);
    const minutes = store.listMinutes(activeMeeting.id, { limit: 20 });
    const writebacks = store.listWritebacks(activeMeeting.id, { limit: 30 });

    let conversations = undefined;
    if (includeConvs) {
      const convRes = await agyClient.listConversations({ pageSize: 60, includeArchived: false });
      conversations = convRes.ok ? convRes.conversations : [];
    }

    return {
      ok: true,
      etag,
      meetings,
      activeMeeting,
      seats,
      messages,
      dispatches,
      goldfish,
      minutes,
      writebacks,
      goldfishPresets: GOLDFISH_MODEL_PRESETS,
      ...(conversations !== undefined ? { conversations } : {}),
      runtime: {
        webPort: config.webPort,
        hostConvId: app.config?.conversationId || '',
      },
    };
  },
  'GET',
);

postApi('/api/meetings/create', (data) => {
  const defaultTitle = normalizeLang(data?.lang) === 'en' ? 'New Meeting Room' : '新會議室';
  const m = store.createMeeting(data?.title || defaultTitle);
  return { ok: true, meeting: m };
});

postApi('/api/meetings/update', (data) => {
  const check = assertMeetingEditable(data?.meetingId, data?.lang);
  if (!check.ok) return check;
  const m = store.updateMeeting(data?.meetingId, {
    title: data?.title,
    mode: data?.mode,
    view_mode: data?.view_mode,
  });
  if (!m) {
    const isEn = normalizeLang(data?.lang) === 'en';
    return {
      ok: false,
      errorCode: 'meeting_not_found',
      error: isEn ? 'Meeting room not found' : '找不到會議室場次',
    };
  }
  return { ok: true, meeting: m };
});

postApi('/api/seats/add', (data) => {
  try {
    const meetingId = data?.meetingId || store.ensureDefaultMeeting(data?.lang).id;
    const check = assertMeetingEditable(meetingId, data?.lang);
    if (!check.ok) return check;
    const res = store.addSeat(meetingId, {
      convId: data?.convId,
      alias: data?.alias,
      origTitle: data?.origTitle || '',
      projectId: data?.projectId || '',
      insertAtIndex: Number.isInteger(data?.insertAtIndex) ? data.insertAtIndex : null,
    });
    return { ok: true, ...res, seats: store.listSeats(meetingId) };
  } catch (err) {
    const msg = String(err?.message || err);
    if (msg === 'meeting_closed' || msg === 'meeting_not_found') {
      return assertMeetingEditable(data?.meetingId, data?.lang);
    }
    return { ok: false, error: msg };
  }
});

postApi('/api/seats/update', (data) => {
  const isEn = normalizeLang(data?.lang) === 'en';
  const seat = store.getSeat(data?.seatId);
  if (!seat) {
    return {
      ok: false,
      errorCode: 'seat_not_found',
      error: isEn ? 'Seat not found' : '找不到指定席位',
    };
  }
  const check = assertMeetingEditable(seat.meeting_id, data?.lang);
  if (!check.ok) return check;
  const updated = store.updateSeat(data?.seatId, {
    alias: data?.alias,
    auto_wake: typeof data?.auto_wake === 'boolean' ? data.auto_wake : undefined,
  });
  return { ok: true, seat: updated, seats: store.listSeats(updated.meeting_id) };
});

postApi('/api/seats/remove', (data) => {
  const isEn = normalizeLang(data?.lang) === 'en';
  const seat = store.getSeat(data?.seatId);
  if (!seat) {
    return {
      ok: false,
      errorCode: 'seat_not_found',
      error: isEn ? 'Seat not found' : '找不到指定席位',
    };
  }
  const check = assertMeetingEditable(seat.meeting_id, data?.lang);
  if (!check.ok) return check;
  store.removeSeat(seat.id);
  return { ok: true, seats: store.listSeats(seat.meeting_id) };
});

postApi('/api/seats/reorder', (data) => {
  const meetingId = data?.meetingId || store.ensureDefaultMeeting(data?.lang).id;
  const check = assertMeetingEditable(meetingId, data?.lang);
  if (!check.ok) return check;
  const seats = store.reorderSeats(meetingId, data?.orderedSeatIds);
  return { ok: true, seats };
});

postApi('/api/rounds/start', async (data) => {
  return await bus.startRound({
    meetingId: data?.meetingId || store.ensureDefaultMeeting(data?.lang).id,
    mode: data?.mode,
    prompt: data?.prompt,
    targetSeatIds: data?.targetSeatIds,
    readOnly: data?.readOnly !== false,
    lang: data?.lang,
    turns: data?.turns,
    persistMode: data?.persistMode !== false,
  });
});

postApi('/api/dispatches/force-send', async (data) => {
  return await bus.forceSendDispatch(data?.dispatchId, data?.lang);
});

postApi('/api/dispatches/cancel', (data) => {
  return bus.cancelDispatch(data?.dispatchId, data?.lang);
});

postApi('/api/meetings/stop', (data) => {
  const meetingId = data?.meetingId || store.ensureDefaultMeeting(data?.lang).id;
  return bus.stopMeeting(meetingId, data?.lang);
});

postApi('/api/meetings/close', async (data) => {
  const meetingId = data?.meetingId;
  const normLang = normalizeLang(data?.lang);
  const isEn = normLang === 'en';
  if (!meetingId || !store.getMeeting(meetingId)) {
    return {
      ok: false,
      errorCode: 'meeting_not_found',
      error: isEn ? 'Meeting room not found' : '找不到指定的會議室場次',
    };
  }
  const action = data?.action === 'delete' ? 'delete' : 'archive';

  bus.stopMeeting(meetingId, normLang);

  let cleanupResult = null;
  if (data?.cleanupGoldfish === true) {
    const activeGf = store.listActiveGoldfish(meetingId);
    const requested =
      Array.isArray(data?.goldfishConvIds) && data.goldfishConvIds.length > 0
        ? new Set(data.goldfishConvIds)
        : null;
    const convIds = activeGf.map((g) => g.conv_id).filter((cid) => !requested || requested.has(cid));
    if (convIds.length > 0) {
      cleanupResult = await goldfishManager.cleanupGoldfish({
        meetingId,
        convIds,
        confirmed: true,
        lang: normLang,
      });
    }
  }

  const deletedCount = cleanupResult?.deleted?.length || 0;
  const failedCount = cleanupResult?.failed?.length || 0;
  const blockedCount = cleanupResult?.blocked?.length || 0;
  if (action === 'delete' && (failedCount > 0 || blockedCount > 0)) {
    return {
      ok: false,
      errorCode: 'goldfish_cleanup_partial',
      params: { deleted: deletedCount, failed: failedCount, blocked: blockedCount },
      error: isEn
        ? `Could not delete room: ${failedCount} Goldfish cleanup failed and ${blockedCount} were blocked. Clean them up or Archive instead.`
        : `部分金魚對話清理失敗（成功 ${deletedCount}、失敗 ${failedCount}、攔截 ${blockedCount}），已取消刪除場次以保留白名單，請先重試清理或改用封存`,
      action,
      cleanupResult,
    };
  }

  if (action === 'delete') {
    store.deleteMeeting(meetingId);
  } else {
    store.closeMeeting(meetingId);
  }

  const nextMeeting = store.ensureDefaultMeeting(normLang);
  return {
    ok: true,
    action,
    cleanupResult,
    nextMeetingId: nextMeeting.id,
    meetings: store.listMeetings(),
  };
});

postApi('/api/goldfish/spawn', async (data) => {
  const meetingId = data?.meetingId || store.ensureDefaultMeeting(data?.lang).id;
  if (data?.mode === 'dual') {
    return await goldfishManager.spawnDualModelTeam({
      meetingId,
      models: data?.models,
      rolePrompt: data?.rolePrompt,
      lang: data?.lang,
    });
  }
  return await goldfishManager.spawnGoldfish({
    meetingId,
    alias: data?.alias,
    model: data?.model,
    rolePrompt: data?.rolePrompt,
    lang: data?.lang,
  });
});

postApi('/api/goldfish/cleanup', async (data) => {
  const meetingId = data?.meetingId || store.ensureDefaultMeeting(data?.lang).id;
  return await goldfishManager.cleanupGoldfish({
    meetingId,
    convIds: data?.convIds,
    confirmed: data?.confirmed === true,
    lang: data?.lang,
  });
});

postApi('/api/rounds/cross-review', async (data) => {
  const meetingId = data?.meetingId || store.ensureDefaultMeeting(data?.lang).id;
  return await bus.startCrossReview({
    meetingId,
    focusPrompt: data?.focusPrompt,
    targetSeatIds: data?.targetSeatIds,
    readOnly: data?.readOnly !== false,
    lang: data?.lang,
  });
});

postApi('/api/rounds/exchange', async (data) => {
  const meetingId = data?.meetingId || store.ensureDefaultMeeting(data?.lang).id;
  return await bus.exchangeReplies({
    meetingId,
    prompt: data?.prompt,
    targetSeatIds: data?.targetSeatIds,
    readOnly: data?.readOnly !== false,
    lang: data?.lang,
    rounds: data?.rounds,
  });
});

postApi('/api/minutes/default-dir', async (data) => {
  const meetingId = data?.meetingId || store.ensureDefaultMeeting(data?.lang).id;
  const defaultDir = await minutesManager.resolveDefaultMeetingsDir(meetingId);
  return { ok: true, defaultDir };
});

postApi('/api/minutes/generate', async (data) => {
  const meetingId = data?.meetingId || store.ensureDefaultMeeting(data?.lang).id;
  return await minutesManager.generateMinutes({
    meetingId,
    useAi: data?.useAi === true,
    lang: data?.lang,
  });
});

postApi('/api/minutes/save', async (data) => {
  const meetingId = data?.meetingId || store.ensureDefaultMeeting(data?.lang).id;
  return await minutesManager.saveMinutesToFile({
    meetingId,
    minutesId: data?.minutesId,
    title: data?.title,
    consensus: data?.consensus,
    disagreements: data?.disagreements,
    open_questions: data?.open_questions,
    blind_spots: data?.blind_spots,
    action_items: data?.action_items,
    targetDir: data?.targetDir,
    lang: data?.lang,
  });
});

postApi('/api/minutes/approve-dispatch', async (data) => {
  const meetingId = data?.meetingId || store.ensureDefaultMeeting(data?.lang).id;
  return await bus.dispatchApprovedWriteback({
    meetingId,
    minutesId: data?.minutesId,
    seatId: data?.seatId,
    instruction: data?.instruction,
    minutesFilePath: data?.minutesFilePath,
    approved: data?.approved === true,
    lang: data?.lang,
  });
});

function shutdown() {
  bus.dispose();
  store.close();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

await app.run();
