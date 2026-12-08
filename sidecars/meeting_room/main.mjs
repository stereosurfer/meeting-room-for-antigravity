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
import { getRuntimeConfig, GOLDFISH_MODEL_PRESETS, normalizeLang, sanitizeEnvSummary } from './lib/config.mjs';
import { GoldfishManager } from './lib/goldfish.mjs';
import { MeetingBus } from './lib/meeting_bus.mjs';
import { MinutesManager } from './lib/minutes.mjs';
import { MeetingStore } from './lib/store.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = join(__dirname, 'web');

const config = getRuntimeConfig();
const store = new MeetingStore(join(config.dataDir, 'meeting_room.db'));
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
  return html;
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

app.page('/', () => {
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
  async (data) => {
    const pageSize = Math.min(100, Math.max(10, Number(data?.pageSize || 60)));
    return await agyClient.listConversations({ pageSize, includeArchived: false });
  },
  'GET',
);

app.api(
  '/api/state',
  async (data) => {
    const meetings = store.listMeetings();
    const requestedId = typeof data?.meetingId === 'string' ? data.meetingId.trim() : '';
    const requestedMeeting = requestedId ? store.getMeeting(requestedId) : null;
    const activeMeeting =
      (requestedMeeting && requestedMeeting.status !== 'closed' ? requestedMeeting : null) ||
      meetings[0] ||
      store.ensureDefaultMeeting();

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
        envSummary: sanitizeEnvSummary(),
      },
    };
  },
  'GET',
);

app.api(
  '/api/meetings/create',
  (data) => {
    const defaultTitle = normalizeLang(data?.lang) === 'en' ? 'New Meeting Room' : '新會議室';
    const m = store.createMeeting(data?.title || defaultTitle);
    return { ok: true, meeting: m };
  },
  'POST',
);

app.api(
  '/api/meetings/update',
  (data) => {
    const m = store.updateMeeting(data?.meetingId, {
      title: data?.title,
      mode: data?.mode,
      view_mode: data?.view_mode,
    });
    if (!m) return { ok: false, error: '找不到會議室場次' };
    return { ok: true, meeting: m };
  },
  'POST',
);

app.api(
  '/api/seats/add',
  (data) => {
    try {
      const meetingId = data?.meetingId || store.ensureDefaultMeeting().id;
      const res = store.addSeat(meetingId, {
        convId: data?.convId,
        alias: data?.alias,
        origTitle: data?.origTitle || '',
        projectId: data?.projectId || '',
        insertAtIndex: Number.isInteger(data?.insertAtIndex) ? data.insertAtIndex : null,
      });
      return { ok: true, ...res, seats: store.listSeats(meetingId) };
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  },
  'POST',
);

app.api(
  '/api/seats/update',
  (data) => {
    const updated = store.updateSeat(data?.seatId, {
      alias: data?.alias,
      auto_wake: typeof data?.auto_wake === 'boolean' ? data.auto_wake : undefined,
    });
    if (!updated) return { ok: false, error: '找不到指定席位' };
    return { ok: true, seat: updated, seats: store.listSeats(updated.meeting_id) };
  },
  'POST',
);

app.api(
  '/api/seats/remove',
  (data) => {
    const seat = store.getSeat(data?.seatId);
    if (!seat) return { ok: false, error: '找不到指定席位' };
    store.removeSeat(seat.id);
    return { ok: true, seats: store.listSeats(seat.meeting_id) };
  },
  'POST',
);

app.api(
  '/api/seats/reorder',
  (data) => {
    const meetingId = data?.meetingId || store.ensureDefaultMeeting().id;
    const seats = store.reorderSeats(meetingId, data?.orderedSeatIds);
    return { ok: true, seats };
  },
  'POST',
);

app.api(
  '/api/rounds/start',
  async (data) => {
    return await bus.startRound({
      meetingId: data?.meetingId || store.ensureDefaultMeeting().id,
      mode: data?.mode,
      prompt: data?.prompt,
      targetSeatIds: data?.targetSeatIds,
      readOnly: data?.readOnly !== false,
      lang: data?.lang,
      turns: data?.turns,
    });
  },
  'POST',
);

app.api(
  '/api/dispatches/force-send',
  async (data) => {
    return await bus.forceSendDispatch(data?.dispatchId);
  },
  'POST',
);

app.api(
  '/api/dispatches/cancel',
  (data) => {
    return bus.cancelDispatch(data?.dispatchId);
  },
  'POST',
);

app.api(
  '/api/meetings/stop',
  (data) => {
    const meetingId = data?.meetingId || store.ensureDefaultMeeting().id;
    return bus.stopMeeting(meetingId);
  },
  'POST',
);

app.api(
  '/api/meetings/close',
  async (data) => {
    const meetingId = data?.meetingId;
    if (!meetingId || !store.getMeeting(meetingId)) {
      return { ok: false, error: '找不到指定的會議室場次' };
    }
    const action = data?.action === 'delete' ? 'delete' : 'archive';
    const normLang = normalizeLang(data?.lang);

    bus.stopMeeting(meetingId);

    let cleanupResult = null;
    if (data?.cleanupGoldfish === true) {
      const activeGf = store.listActiveGoldfish(meetingId);
      const requested = Array.isArray(data?.goldfishConvIds) && data.goldfishConvIds.length > 0
        ? new Set(data.goldfishConvIds)
        : null;
      const convIds = activeGf
        .map((g) => g.conv_id)
        .filter((cid) => !requested || requested.has(cid));
      if (convIds.length > 0) {
        cleanupResult = await goldfishManager.cleanupGoldfish({
          meetingId,
          convIds,
          confirmed: true,
        });
      }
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
  },
  'POST',
);

app.api(
  '/api/goldfish/spawn',
  async (data) => {
    const meetingId = data?.meetingId || store.ensureDefaultMeeting().id;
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
  },
  'POST',
);

app.api(
  '/api/goldfish/cleanup',
  async (data) => {
    const meetingId = data?.meetingId || store.ensureDefaultMeeting().id;
    return await goldfishManager.cleanupGoldfish({
      meetingId,
      convIds: data?.convIds,
      confirmed: data?.confirmed === true,
    });
  },
  'POST',
);

app.api(
  '/api/rounds/cross-review',
  async (data) => {
    const meetingId = data?.meetingId || store.ensureDefaultMeeting().id;
    return await bus.startCrossReview({
      meetingId,
      focusPrompt: data?.focusPrompt,
      targetSeatIds: data?.targetSeatIds,
      readOnly: data?.readOnly !== false,
      lang: data?.lang,
    });
  },
  'POST',
);

app.api(
  '/api/rounds/exchange',
  async (data) => {
    const meetingId = data?.meetingId || store.ensureDefaultMeeting().id;
    return await bus.exchangeReplies({
      meetingId,
      prompt: data?.prompt,
      targetSeatIds: data?.targetSeatIds,
      readOnly: data?.readOnly !== false,
      lang: data?.lang,
      rounds: data?.rounds,
    });
  },
  'POST',
);

app.api(
  '/api/minutes/default-dir',
  async (data) => {
    const meetingId = data?.meetingId || store.ensureDefaultMeeting().id;
    const defaultDir = await minutesManager.resolveDefaultMeetingsDir(meetingId);
    return { ok: true, defaultDir };
  },
  'POST',
);

app.api(
  '/api/minutes/generate',
  async (data) => {
    const meetingId = data?.meetingId || store.ensureDefaultMeeting().id;
    return await minutesManager.generateMinutes({
      meetingId,
      useAi: data?.useAi === true,
      lang: data?.lang,
    });
  },
  'POST',
);

app.api(
  '/api/minutes/save',
  async (data) => {
    const meetingId = data?.meetingId || store.ensureDefaultMeeting().id;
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
  },
  'POST',
);

app.api(
  '/api/minutes/approve-dispatch',
  async (data) => {
    const meetingId = data?.meetingId || store.ensureDefaultMeeting().id;
    return await bus.dispatchApprovedWriteback({
      meetingId,
      minutesId: data?.minutesId,
      seatId: data?.seatId,
      instruction: data?.instruction,
      minutesFilePath: data?.minutesFilePath,
      approved: data?.approved === true,
      lang: data?.lang,
    });
  },
  'POST',
);

function shutdown() {
  bus.dispose();
  store.close();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

await app.run();
