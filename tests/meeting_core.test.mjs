import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import vm from 'node:vm';
import { AgyClient } from '../sidecars/meeting_room/lib/agy_client.mjs';
import { GUARDRAILS } from '../sidecars/meeting_room/lib/config.mjs';
import { GoldfishManager } from '../sidecars/meeting_room/lib/goldfish.mjs';
import {
  buildMeetingPrompt,
  buildWritebackPrompt,
  evaluateAutoDispatchPolicy,
  parseMentions,
} from '../sidecars/meeting_room/lib/guardrails.mjs';
import { MeetingBus } from '../sidecars/meeting_room/lib/meeting_bus.mjs';
import { MinutesManager } from '../sidecars/meeting_room/lib/minutes.mjs';
import {
  generateSessionToken,
  injectSessionMeta,
  verifyGetRequest,
  verifyPostRequest,
} from '../sidecars/meeting_room/lib/security.mjs';
import { MeetingStore } from '../sidecars/meeting_room/lib/store.mjs';

const FAST_GUARDRAILS = {
  ...GUARDRAILS,
  TURN_POLL_INTERVAL_MS: 20,
  BUSY_RECHECK_INTERVAL_MS: 25,
  TURN_TIMEOUT_MS: 5000,
};

function createMockAgyClient(initialStates = {}) {
  const states = { ...initialStates };
  const transcripts = new Map();
  const sentCalls = [];
  const createdConvs = [];
  const deletedConvs = [];
  let convSeq = 1;

  return {
    states,
    sentCalls,
    createdConvs,
    deletedConvs,
    setState(convId, runState) {
      states[convId] = runState;
    },
    pushReply(convId, turnId, content, model = 'gemini-4-pro') {
      const lines = transcripts.get(convId) || [];
      lines.push({
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        status: 'DONE',
        content: `[MR-TURN:${turnId}] prompt`,
      });
      lines.push({
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        status: 'DONE',
        model,
        input_tokens: 1200,
        output_tokens: 80,
        cache_read_tokens: 400,
        content,
      });
      transcripts.set(convId, lines);
    },
    async createConversation({ projectId = '', title = '', model = 'pro', tags = [] } = {}) {
      const convId = `gf-${convSeq++}-${model}`;
      createdConvs.push({ convId, projectId, title, model, tags });
      states[convId] = 'RUN_STATE_IDLE';
      return { ok: true, httpStatus: 200, convId, conversation: { id: convId } };
    },
    async deleteConversation(convId) {
      deletedConvs.push(convId);
      delete states[convId];
      return { ok: true, httpStatus: 200, body: {} };
    },
    async getConversationMetadata() {
      return { ok: false, workspacePaths: [], primaryWorkspace: '' };
    },
    async getConversationState(convId) {
      if (deletedConvs.includes(convId)) {
        return { ok: false, httpStatus: 404, runState: 'UNKNOWN', error: 'not_found' };
      }
      return { ok: true, id: convId, runState: states[convId] || 'RUN_STATE_IDLE' };
    },
    readTranscriptLines(convId) {
      return transcripts.get(convId) || [];
    },
    async sendToConversation(convId, content, opts = {}) {
      sentCalls.push({ convId, content, model: opts.model || '' });
      const match = content.match(/\[MR-TURN:([a-z0-9-]+)\]/i);
      const turnId = match ? match[1] : '';
      // Auto-produce reply asynchronously unless caller controls manually
      if (this.autoReplyMap && this.autoReplyMap[convId]) {
        const replyText = this.autoReplyMap[convId](content, turnId);
        setTimeout(() => {
          this.pushReply(convId, turnId, replyText, opts.model || 'gemini-4-pro');
        }, 15);
      } else if (this.defaultAutoReply) {
        const replyText = this.defaultAutoReply(convId, content, turnId, opts);
        if (replyText) {
          setTimeout(() => {
            this.pushReply(convId, turnId, replyText, opts.model || 'gemini-4-pro');
          }, 15);
        }
      }
      return { ok: true, usedMode: opts.model ? `as-user:${opts.model}` : 'as-user', fallbackReason: '', rc: 0, stdout: '{}', stderr: '' };
    },
    findTurnReply(convId, turnId) {
      const lines = transcripts.get(convId) || [];
      const marker = `[MR-TURN:${turnId}]`;
      const idx = lines.findIndex((l) => typeof l.content === 'string' && l.content.includes(marker));
      if (idx === -1) return { found: false };
      for (let i = idx + 1; i < lines.length; i += 1) {
        if (lines[i].type === 'PLANNER_RESPONSE' && lines[i].status === 'DONE') {
          return {
            found: true,
            content: lines[i].content,
            model: lines[i].model || '',
            inputTokens: lines[i].input_tokens || 0,
            outputTokens: lines[i].output_tokens || 0,
            cacheReadTokens: lines[i].cache_read_tokens || 0,
          };
        }
      }
      return { found: false };
    },
  };
}

async function waitFor(predicate, timeoutMs = 2000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

test('MeetingStore: CRUD, duplicate prevention, locked seat reorder, and ETag', () => {
  const store = new MeetingStore(':memory:');
  try {
    const m = store.ensureDefaultMeeting();
    const s1 = store.addSeat(m.id, { convId: 'conv-a', alias: '架構', origTitle: '架構設計' });
    const s2 = store.addSeat(m.id, { convId: 'conv-b', alias: '前端', origTitle: '前端UI' });
    const s3 = store.addSeat(m.id, { convId: 'conv-c', alias: '測試', origTitle: '測試套件' });

    assert.equal(s1.alreadySeated, false);
    const dup = store.addSeat(m.id, { convId: 'conv-a', alias: '重複' });
    assert.equal(dup.alreadySeated, true);

    const etagBefore = store.computeStateVersion(m.id);
    const reordered = store.reorderSeats(m.id, [s3.seat.id, s1.seat.id, s2.seat.id]);
    assert.deepEqual(
      reordered.map((s) => s.alias),
      ['測試', '架構', '前端'],
    );
    assert.deepEqual(
      reordered.map((s) => s.position),
      [0, 1, 2],
    );
    assert.notEqual(store.computeStateVersion(m.id), etagBefore);
  } finally {
    store.close();
  }
});

test('Guardrails: mention parsing, blind isolation, read-only framing, and hop limits', () => {
  const seats = [
    { id: '1', alias: '架構', auto_wake: true },
    { id: '2', alias: 'Frontend', auto_wake: false },
  ];
  assert.deepEqual(parseMentions('請問 @架構 跟 @frontend 怎麼看？', seats), ['1', '2']);
  assert.deepEqual(parseMentions('@all 請各自表態', seats), ['1', '2']);

  const blindPrompt = buildMeetingPrompt({
    meetingTitle: '技術評審',
    mode: 'blind',
    turnId: 't-123',
    seatAlias: '架構',
    agenda: '要不要用 SQLite？',
    deltaMessages: [{ sender_kind: 'seat', sender_label: 'Frontend', content: '我反對' }],
    blindMode: true,
    readOnly: true,
  });
  assert.ok(blindPrompt.includes('[MR-TURN:t-123]'));
  assert.ok(blindPrompt.includes('【唯讀討論護欄】'));
  assert.ok(blindPrompt.includes('【盲測隔離】'));
  assert.equal(blindPrompt.includes('我反對'), false);

  const openPrompt = buildMeetingPrompt({
    meetingTitle: '技術評審',
    mode: 'round_robin',
    turnId: 't-456',
    seatAlias: '架構',
    agenda: '接續討論',
    deltaMessages: [{ sender_kind: 'seat', sender_label: 'Frontend', content: '建議用 SQLite WAL' }],
    blindMode: false,
    readOnly: true,
  });
  assert.ok(openPrompt.includes('與會者「Frontend」：\n建議用 SQLite WAL'));

  assert.equal(evaluateAutoDispatchPolicy({ hop: 5, seat: seats[0], isManualUserTrigger: false }).allowed, true);
  assert.equal(evaluateAutoDispatchPolicy({ hop: 6, seat: seats[0], isManualUserTrigger: false }).allowed, false);
  assert.equal(evaluateAutoDispatchPolicy({ hop: 1, seat: seats[1], isManualUserTrigger: false }).allowed, false);
  assert.equal(evaluateAutoDispatchPolicy({ hop: 1, seat: seats[1], isManualUserTrigger: true }).allowed, true);
});

test('MeetingBus: Directed mode and Blind Fan-Out complete properly', async () => {
  const store = new MeetingStore(':memory:');
  const agy = createMockAgyClient();
  agy.autoReplyMap = {
    'conv-1': () => '架構組同意方案 A',
    'conv-2': () => '前端組建議補強無障礙',
  };
  const bus = new MeetingBus({ store, agyClient: agy, guardrails: FAST_GUARDRAILS });

  try {
    const m = store.ensureDefaultMeeting();
    store.addSeat(m.id, { convId: 'conv-1', alias: '架構' });
    store.addSeat(m.id, { convId: 'conv-2', alias: '前端' });

    const dirRes = await bus.startRound({
      meetingId: m.id,
      mode: 'directed',
      prompt: '@架構 請評估 schema',
    });
    assert.equal(dirRes.ok, true);
    await waitFor(() => store.listActiveDispatches(m.id).length === 0);
    assert.equal(agy.sentCalls.length, 1);
    assert.equal(agy.sentCalls[0].convId, 'conv-1');

    const blindRes = await bus.startRound({
      meetingId: m.id,
      mode: 'blind',
      prompt: 'Blind 第一輪各自表態',
    });
    assert.equal(blindRes.ok, true);
    await waitFor(() => store.listActiveDispatches(m.id).length === 0);
    assert.equal(agy.sentCalls.length, 3);
    const msgs = store.listMessages(m.id);
    assert.ok(msgs.some((x) => x.sender_label === '架構' && x.content === '架構組同意方案 A'));
    assert.ok(msgs.some((x) => x.sender_label === '前端' && x.content === '前端組建議補強無障礙'));
  } finally {
    bus.dispose();
    store.close();
  }
});

test('MeetingBus: Round-Robin hands Seat 1 reply into Seat 2 context in locked order', async () => {
  const store = new MeetingStore(':memory:');
  const agy = createMockAgyClient();
  agy.autoReplyMap = {
    'conv-1': () => '第一席結論：先做資料層',
    'conv-2': () => '第二席同意先做資料層，並補測試',
  };
  const bus = new MeetingBus({ store, agyClient: agy, guardrails: FAST_GUARDRAILS });

  try {
    const m = store.ensureDefaultMeeting();
    store.addSeat(m.id, { convId: 'conv-1', alias: '一號席' });
    store.addSeat(m.id, { convId: 'conv-2', alias: '二號席' });

    const res = await bus.startRound({
      meetingId: m.id,
      mode: 'round_robin',
      prompt: '討論開發順序',
    });
    assert.equal(res.ok, true);
    await waitFor(() => store.listActiveDispatches(m.id).length === 0);

    assert.equal(agy.sentCalls.length, 2);
    assert.equal(agy.sentCalls[0].convId, 'conv-1');
    assert.equal(agy.sentCalls[1].convId, 'conv-2');
    assert.ok(agy.sentCalls[1].content.includes('第一席結論：先做資料層'));
  } finally {
    bus.dispose();
    store.close();
  }
});

test('MeetingBus: Busy seat defaults to queued_busy, auto-sends on IDLE, and supports manual force-send', async () => {
  const store = new MeetingStore(':memory:');
  const agy = createMockAgyClient({ 'conv-busy': 'RUN_STATE_RUNNING', 'conv-force': 'RUN_STATE_RUNNING' });
  agy.autoReplyMap = {
    'conv-busy': () => '等到閒置後完成回覆',
    'conv-force': () => '手動馬上送出收到回覆',
  };
  const bus = new MeetingBus({ store, agyClient: agy, guardrails: FAST_GUARDRAILS });

  try {
    const m = store.ensureDefaultMeeting();
    const sBusy = store.addSeat(m.id, { convId: 'conv-busy', alias: '忙碌席' }).seat;
    const sForce = store.addSeat(m.id, { convId: 'conv-force', alias: '強送席' }).seat;

    // 1. Default queue then IDLE auto-dispatch
    await bus.startRound({
      meetingId: m.id,
      mode: 'directed',
      prompt: '請回覆',
      targetSeatIds: [sBusy.id],
    });
    let dispatches = store.listDispatches(m.id);
    assert.equal(dispatches[0].status, 'queued_busy');
    assert.equal(agy.sentCalls.length, 0);

    agy.setState('conv-busy', 'RUN_STATE_IDLE');
    await waitFor(() => store.listActiveDispatches(m.id).length === 0);
    assert.equal(agy.sentCalls.length, 1);

    // 2. Manual 「馬上送出」 while still RUNNING
    const r2 = await bus.startRound({
      meetingId: m.id,
      mode: 'directed',
      prompt: '立即確認',
      targetSeatIds: [sForce.id],
    });
    const dForceId = r2.dispatches[0].id;
    assert.equal(store.getDispatch(dForceId).status, 'queued_busy');

    const forced = await bus.forceSendDispatch(dForceId);
    assert.equal(forced.ok, true);
    await waitFor(() => store.listActiveDispatches(m.id).length === 0);
    assert.equal(agy.sentCalls.length, 2);
    assert.equal(agy.sentCalls[1].convId, 'conv-force');
  } finally {
    bus.dispose();
    store.close();
  }
});

test('MeetingBus: Instant Stop-All halts queued/round-robin dispatches immediately', async () => {
  const store = new MeetingStore(':memory:');
  const agy = createMockAgyClient();
  // Do NOT autoReply so seat 1 stays waiting_reply
  const bus = new MeetingBus({ store, agyClient: agy, guardrails: FAST_GUARDRAILS });

  try {
    const m = store.ensureDefaultMeeting();
    store.addSeat(m.id, { convId: 'conv-1', alias: '一號' });
    store.addSeat(m.id, { convId: 'conv-2', alias: '二號' });

    await bus.startRound({
      meetingId: m.id,
      mode: 'round_robin',
      prompt: '測試急停',
    });

    const stopRes = bus.stopMeeting(m.id);
    assert.equal(stopRes.ok, true);
    assert.equal(stopRes.stoppedCount, 2);
    assert.equal(stopRes.midTurnConversations.length, 1);
    assert.equal(stopRes.midTurnConversations[0].alias, '一號');
    assert.equal(store.getMeeting(m.id).status, 'stopped');
    assert.equal(store.listActiveDispatches(m.id).length, 0);
    // Seat 2 was never sent
    assert.equal(agy.sentCalls.length, 1);
  } finally {
    bus.dispose();
    store.close();
  }
});

test('Phase 2: In-place SQLite schema migration preserves Phase 1 rows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mr-mig-'));
  const dbPath = join(dir, 'legacy.db');
  try {
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE meetings (id TEXT PRIMARY KEY, title TEXT NOT NULL, mode TEXT NOT NULL DEFAULT 'directed', view_mode TEXT NOT NULL DEFAULT 'timeline', status TEXT NOT NULL DEFAULT 'idle', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE seats (id TEXT PRIMARY KEY, meeting_id TEXT NOT NULL, conv_id TEXT NOT NULL, alias TEXT NOT NULL, orig_title TEXT NOT NULL DEFAULT '', project_id TEXT NOT NULL DEFAULT '', position INTEGER NOT NULL, auto_wake INTEGER NOT NULL DEFAULT 1, is_temp_goldfish INTEGER NOT NULL DEFAULT 0, last_seen_msg_seq INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
      CREATE TABLE messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, meeting_id TEXT NOT NULL, round_id TEXT NOT NULL, turn_id TEXT NOT NULL, sender_kind TEXT NOT NULL, sender_conv_id TEXT NOT NULL DEFAULT '', sender_label TEXT NOT NULL, mode TEXT NOT NULL, content TEXT NOT NULL, model TEXT NOT NULL DEFAULT '', input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, cache_read_tokens INTEGER NOT NULL DEFAULT 0, send_mode TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'done', created_at INTEGER NOT NULL);
      CREATE TABLE pending_dispatches (id TEXT PRIMARY KEY, meeting_id TEXT NOT NULL, round_id TEXT NOT NULL, turn_id TEXT NOT NULL, seat_id TEXT NOT NULL, conv_id TEXT NOT NULL, seat_label TEXT NOT NULL, prompt TEXT NOT NULL, hop INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', send_mode TEXT NOT NULL DEFAULT '', base_line_count INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      INSERT INTO meetings VALUES ('m-1', '舊場次', 'directed', 'timeline', 'idle', 1000, 1000);
      INSERT INTO seats VALUES ('s-1', 'm-1', 'conv-old', '一號席', '原標題', 'proj-1', 0, 1, 0, 0, 1000);
    `);
    legacy.close();

    const store = new MeetingStore(dbPath);
    const seats = store.listSeats('m-1');
    assert.equal(seats.length, 1);
    assert.equal(seats[0].alias, '一號席');
    assert.equal(seats[0].preferred_model, '');
    assert.equal(seats[0].role_prompt, '');
    assert.deepEqual(store.listActiveGoldfish('m-1'), []);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 2: Goldfish single & dual spawn + guard_delete whitelist blocks Elephant deletion', async () => {
  const store = new MeetingStore(':memory:');
  const agy = createMockAgyClient();
  const bus = new MeetingBus({ store, agyClient: agy, guardrails: FAST_GUARDRAILS });
  const gf = new GoldfishManager({ store, agyClient: agy, bus });

  try {
    const m = store.ensureDefaultMeeting();
    const elephant = store.addSeat(m.id, { convId: 'conv-elephant-1', alias: '主對話一號', projectId: 'proj-xyz' }).seat;

    const single = await gf.spawnGoldfish({ meetingId: m.id, alias: '紅隊A', model: 'claude-sonnet-5-5-high' });
    assert.equal(single.ok, true);
    assert.equal(single.seat.is_temp_goldfish, true);
    assert.equal(single.seat.preferred_model, 'claude-sonnet-5-5-high');

    const dual = await gf.spawnDualModelTeam({ meetingId: m.id });
    assert.equal(dual.ok, true);
    assert.equal(dual.seats.length, 2);
    assert.equal(store.listActiveGoldfish(m.id).length, 3);

    // Must reject without confirmation
    const unconfirmed = await gf.cleanupGoldfish({
      meetingId: m.id,
      convIds: [single.seat.conv_id],
      confirmed: false,
    });
    assert.equal(unconfirmed.ok, false);
    assert.equal(agy.deletedConvs.length, 0);

    // Mix whitelisted goldfish + protected Elephant conv_id
    const mixed = await gf.cleanupGoldfish({
      meetingId: m.id,
      convIds: [single.seat.conv_id, elephant.conv_id],
      confirmed: true,
    });
    assert.equal(mixed.ok, false);
    assert.equal(mixed.deleted.length, 1);
    assert.equal(mixed.deleted[0].convId, single.seat.conv_id);
    assert.equal(mixed.blocked.length, 1);
    assert.equal(mixed.blocked[0].convId, elephant.conv_id);
    assert.ok(!agy.deletedConvs.includes(elephant.conv_id));
    assert.ok(store.listSeats(m.id).some((s) => s.conv_id === elephant.conv_id));
  } finally {
    bus.dispose();
    store.close();
  }
});

test('Phase 2: Round 2 Cross-Review attributes Round 1 stances and wakes Goldfish with role framing', async () => {
  const store = new MeetingStore(':memory:');
  const agy = createMockAgyClient();
  agy.defaultAutoReply = (convId) =>
    convId.startsWith('gf-') ? '金魚紅隊質疑：未驗證高併發下的寫入鎖競爭？' : '原對話回應：補上單元與壓測計畫。';

  const bus = new MeetingBus({ store, agyClient: agy, guardrails: FAST_GUARDRAILS });
  const gf = new GoldfishManager({ store, agyClient: agy, bus });

  try {
    const m = store.ensureDefaultMeeting();
    store.addSeat(m.id, { convId: 'conv-1', alias: '架構師' });
    store.addSeat(m.id, { convId: 'conv-2', alias: '維運席' });

    await bus.startRound({ meetingId: m.id, mode: 'blind', prompt: '評估改用單一 SQLite 檔案可行性' });
    await waitFor(() => store.listActiveDispatches(m.id).length === 0);

    const spawned = await gf.spawnGoldfish({ meetingId: m.id, model: 'claude-sonnet-5-5-high' });
    assert.equal(spawned.ok, true);

    agy.sentCalls.length = 0;
    const revRes = await bus.startCrossReview({ meetingId: m.id });
    assert.equal(revRes.ok, true);
    await waitFor(() => store.listActiveDispatches(m.id).length === 0);

    assert.equal(revRes.userMessage.mode, 'cross_review');
    assert.equal(store.getMeeting(m.id).mode, 'blind', 'Cross-Review must preserve saved composer mode');
    assert.equal(agy.sentCalls.length, 3);
    const gfCall = agy.sentCalls.find((c) => c.convId === spawned.seat.conv_id);
    assert.ok(gfCall);
    assert.ok(gfCall.content.includes('【金魚紅隊角色】'));
    assert.ok(gfCall.content.includes('【第二輪交叉互評規範'));
    assert.ok(gfCall.content.includes('架構師'));
  } finally {
    bus.dispose();
    store.close();
  }
});

test('Phase 2: Four-Column Minutes local draft, AI JSON refine, transient cleanup, and atomic .md write', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'mr-min-'));
  const workDir = join(tmpDir, 'proj');
  const meetingsDir = join(workDir, 'meetings');
  const store = new MeetingStore(':memory:');
  const agy = createMockAgyClient();
  agy.defaultAutoReply = (_convId, content) => {
    if (content.includes('中立會議紀錄員')) {
      return '```json\n{"consensus":["採用本機 SQLite WAL"],"disagreements":["「架構」與「金魚」對並發鎖策略有分歧"],"open_questions":["實測寫入延遲是否低於 5ms？"],"blind_spots":["「金魚紅隊」提醒需防備磁碟空間不足"]}\n```';
    }
    return '收到';
  };
  const bus = new MeetingBus({ store, agyClient: agy, guardrails: FAST_GUARDRAILS });
  const minMgr = new MinutesManager({
    store,
    agyClient: agy,
    config: { dataDir: tmpDir },
    guardrails: FAST_GUARDRAILS,
    allowedBaseDir: tmpDir,
  });
  const strictDefaultMinMgr = new MinutesManager({
    store,
    agyClient: agy,
    config: { dataDir: tmpDir },
    guardrails: FAST_GUARDRAILS,
  });

  try {
    const m = store.ensureDefaultMeeting();
    store.addSeat(m.id, { convId: 'conv-e1', alias: '架構' });
    store.appendMessage({
      meeting_id: m.id,
      round_id: 'r1',
      turn_id: 'r1',
      sender_kind: 'user',
      sender_label: '主持人',
      mode: 'blind',
      content: '是否採單檔 SQLite？',
    });
    store.appendMessage({
      meeting_id: m.id,
      round_id: 'r1',
      turn_id: 't1',
      sender_kind: 'seat',
      sender_conv_id: 'conv-e1',
      sender_label: '架構',
      mode: 'blind',
      content: '建議使用 WAL 模式，但需注意並發寫入鎖風險。',
    });

    const aiRes = await minMgr.generateMinutes({ meetingId: m.id, useAi: true });
    assert.equal(aiRes.ok, true);
    assert.equal(aiRes.minutes.generated_by, 'ai:flash');
    assert.equal(aiRes.minutes.consensus[0], '採用本機 SQLite WAL');
    // Transient flash synthesizer conversation must be deleted
    assert.equal(agy.createdConvs.length, 1);
    assert.equal(agy.deletedConvs.length, 1);
    assert.equal(store.listActiveGoldfish(m.id).length, 0);

    const blockedOutside = await strictDefaultMinMgr.saveMinutesToFile({
      meetingId: m.id,
      minutesId: aiRes.minutes.id,
      targetDir: '/etc/meetings',
    });
    assert.equal(blockedOutside.ok, false);

    const saveRes = await minMgr.saveMinutesToFile({
      meetingId: m.id,
      minutesId: aiRes.minutes.id,
      targetDir: meetingsDir,
    });
    assert.equal(saveRes.ok, true);
    assert.ok(existsSync(saveRes.filePath));
    const mdText = readFileSync(saveRes.filePath, 'utf8');
    assert.ok(mdText.includes('## 1. 共識結論'));
    assert.ok(mdText.includes('## 2. 具名分歧'));
    assert.ok(mdText.includes('## 3. 待驗問題'));
    assert.ok(mdText.includes('## 4. 漏網風險'));
  } finally {
    bus.dispose();
    store.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 2: Writeback preview/approval gate blocks unapproved & goldfish seats, omits read-only guard on approved Elephant', async () => {
  const store = new MeetingStore(':memory:');
  const agy = createMockAgyClient();
  agy.defaultAutoReply = () => '已依照核准決議施工完成';
  const bus = new MeetingBus({ store, agyClient: agy, guardrails: FAST_GUARDRAILS });
  const gf = new GoldfishManager({ store, agyClient: agy, bus });

  try {
    const m = store.ensureDefaultMeeting();
    const elephant = store.addSeat(m.id, { convId: 'conv-e1', alias: '施工席' }).seat;
    const spawned = await gf.spawnGoldfish({ meetingId: m.id, model: 'pro' });

    const blockedUnapproved = await bus.dispatchApprovedWriteback({
      meetingId: m.id,
      seatId: elephant.id,
      instruction: '請更新 schema',
      approved: false,
    });
    assert.equal(blockedUnapproved.ok, false);

    const blockedGoldfish = await bus.dispatchApprovedWriteback({
      meetingId: m.id,
      seatId: spawned.seat.id,
      instruction: '請更新 schema',
      approved: true,
    });
    assert.equal(blockedGoldfish.ok, false);

    const wbRes = await bus.dispatchApprovedWriteback({
      meetingId: m.id,
      seatId: elephant.id,
      instruction: '請在原對話實作 schema migration',
      minutesFilePath: '/tmp/meetings/2026-12-07.md',
      approved: true,
    });
    assert.equal(wbRes.ok, true);
    await waitFor(() => store.listActiveDispatches(m.id).length === 0);

    const sent = agy.sentCalls.find((c) => c.convId === 'conv-e1');
    assert.ok(sent);
    assert.ok(sent.content.includes('[會議室核准回寫'));
    assert.ok(sent.content.includes('/tmp/meetings/2026-12-07.md'));
    assert.equal(sent.content.includes('【唯讀討論護欄】'), false);
    assert.equal(store.listWritebacks(m.id).length, 1);

    const standaloneWb = buildWritebackPrompt({
      meetingTitle: '測試',
      turnId: 'wb1',
      seatAlias: '施工席',
      instruction: '執行',
    });
    assert.equal(standaloneWb.includes('【唯讀討論護欄】'), false);
  } finally {
    bus.dispose();
    store.close();
  }
});

test('Phase 2 fix: AgyClient.findTurnReply waits while RUNNING and reads untruncated transcript_full.jsonl', () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'mr-tr-'));
  try {
    const convId = 'conv-full-test';
    const logsDir = join(tmpRoot, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });

    const longJson = JSON.stringify({
      consensus: ['第一點共識'],
      disagreements: ['「席位一」vs「席位二」分歧'],
      open_questions: ['延遲如何驗證？'],
      blind_spots: ['「金魚」漏網檢查'],
    });
    const truncatedPreview = longJson.slice(0, 40) + '... (truncated)';

    writeFileSync(
      join(logsDir, 'transcript.jsonl'),
      [
        JSON.stringify({ type: 'USER_INPUT', status: 'DONE', content: '[MR-TURN:t999] summarize' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          model: 'flash',
          truncated_fields: ['content'],
          content: truncatedPreview,
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    writeFileSync(
      join(logsDir, 'transcript_full.jsonl'),
      [
        JSON.stringify({ type: 'USER_INPUT', status: 'DONE', content: '[MR-TURN:t999] summarize' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          model: 'flash',
          content: longJson,
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const client = new AgyClient({ appDataDir: tmpRoot });
    // While still RUNNING (e.g. intermediate pre-tool step), refuse premature capture
    const whileRunning = client.findTurnReply(convId, 't999', 0, 'RUN_STATE_RUNNING');
    assert.equal(whileRunning.found, false);

    // Once IDLE, must return full untruncated content from transcript_full.jsonl
    const onceIdle = client.findTurnReply(convId, 't999', 0, 'RUN_STATE_IDLE');
    assert.equal(onceIdle.found, true);
    assert.equal(onceIdle.content, longJson);
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Guardrails & MeetingBus: 90s auto-wakeup cooldown and Round-Robin hop cap (MAX_AUTO_HOPS=2)', async () => {
  const activeSeat = { id: 's1', alias: '審查席', auto_wake: 1 };
  const now = 1_700_000_100_000;

  // Direct policy checks
  const blockedCooldown = evaluateAutoDispatchPolicy({
    hop: 2,
    seat: activeSeat,
    isManualUserTrigger: false,
    lastDispatchedAt: now - 15_000,
    now,
    guardrails: { ...FAST_GUARDRAILS, AUTO_COOLDOWN_MS: 90_000 },
  });
  assert.equal(blockedCooldown.allowed, false);
  assert.ok(blockedCooldown.reason.includes('冷卻期'));

  const manualAllowed = evaluateAutoDispatchPolicy({
    hop: 2,
    seat: activeSeat,
    isManualUserTrigger: true,
    lastDispatchedAt: now - 15_000,
    now,
    guardrails: { ...FAST_GUARDRAILS, AUTO_COOLDOWN_MS: 90_000 },
  });
  assert.equal(manualAllowed.allowed, true);

  const afterCooldown = evaluateAutoDispatchPolicy({
    hop: 2,
    seat: activeSeat,
    isManualUserTrigger: false,
    lastDispatchedAt: now - 95_000,
    now,
    guardrails: { ...FAST_GUARDRAILS, AUTO_COOLDOWN_MS: 90_000 },
  });
  assert.equal(afterCooldown.allowed, true);

  // 1) 3-seat Round-Robin enforces hop cap (MAX_AUTO_HOPS = 2)
  const storeHop = new MeetingStore(':memory:');
  const agyHop = createMockAgyClient();
  agyHop.autoReplyMap = {
    'c-1': () => '一號意見',
    'c-2': () => '二號意見',
    'c-3': () => '三號意見',
  };
  const busHop = new MeetingBus({
    store: storeHop,
    agyClient: agyHop,
    guardrails: { ...FAST_GUARDRAILS, MAX_AUTO_HOPS: 2, AUTO_COOLDOWN_MS: 0 },
  });
  try {
    const m = storeHop.ensureDefaultMeeting();
    storeHop.addSeat(m.id, { convId: 'c-1', alias: '一號' });
    storeHop.addSeat(m.id, { convId: 'c-2', alias: '二號' });
    storeHop.addSeat(m.id, { convId: 'c-3', alias: '三號' });

    await busHop.startRound({ meetingId: m.id, mode: 'round_robin', prompt: '三席輪講測試' });
    await waitFor(() => storeHop.listActiveDispatches(m.id).length === 0);

    const dispatches = storeHop.listDispatches(m.id);
    const d3 = dispatches.find((d) => d.seat_label === '三號');
    assert.equal(d3.hop, 3);
    assert.equal(d3.status, 'stopped');
    assert.ok(d3.reason.includes('自動接力上限'));
    assert.equal(agyHop.sentCalls.length, 2);
  } finally {
    busHop.dispose();
    storeHop.close();
  }

  // 2) 2-seat Round-Robin blocks Seat 2 auto-wakeup when still inside 90s cooldown
  const storeCool = new MeetingStore(':memory:');
  const agyCool = createMockAgyClient();
  agyCool.autoReplyMap = {
    'c-1': () => '先發言',
    'c-2': () => '先前已發過言',
  };
  const busCool = new MeetingBus({
    store: storeCool,
    agyClient: agyCool,
    guardrails: { ...FAST_GUARDRAILS, AUTO_COOLDOWN_MS: 90_000 },
  });
  try {
    const m = storeCool.ensureDefaultMeeting();
    storeCool.addSeat(m.id, { convId: 'c-1', alias: '主導' });
    const s2 = storeCool.addSeat(m.id, { convId: 'c-2', alias: '複核' }).seat;

    await busCool.startRound({
      meetingId: m.id,
      mode: 'directed',
      prompt: '先叫複核發言',
      targetSeatIds: [s2.id],
    });
    await waitFor(() => storeCool.listActiveDispatches(m.id).length === 0);

    await busCool.startRound({
      meetingId: m.id,
      mode: 'round_robin',
      prompt: '立刻輪講進入複核',
    });
    await waitFor(() => storeCool.listActiveDispatches(m.id).length === 0);

    const latest = storeCool.listDispatches(m.id);
    const blocked = latest.find((d) => d.seat_label === '複核' && d.status === 'stopped');
    assert.ok(blocked);
    assert.ok(blocked.reason.includes('冷卻期'));
    assert.equal(agyCool.sentCalls.filter((c) => c.convId === 'c-2').length, 1);
  } finally {
    busCool.dispose();
    storeCool.close();
  }
});

test('AgyClient: resolves and caches readable projectName per unique projectId', async () => {
  const client = new AgyClient({ appDataDir: tmpdir(), lsAddress: '127.0.0.1:0', csrfToken: '' });
  let metaCalls = 0;
  client.projectsFetchedAt = Date.now(); // Skip network ListProjects attempt in offline unit test
  client.callConversationService = async (method) => {
    assert.equal(method, 'ListConversations');
    return {
      status: 200,
      ok: true,
      body: {
        conversations: [
          {
            id: 'conv-p1',
            annotations: { title: '第一篇' },
            state: { summary: '', runState: 'RUN_STATE_IDLE' },
            metadata: { projectId: 'proj-abc-123' },
          },
          {
            id: 'conv-p2',
            annotations: { title: '第二篇' },
            state: { summary: '', runState: 'RUN_STATE_IDLE' },
            metadata: { projectId: 'proj-abc-123' },
          },
          {
            id: 'conv-none',
            annotations: { title: '未歸類對話' },
            state: { summary: '', runState: 'RUN_STATE_IDLE' },
            metadata: { projectId: '' },
          },
        ],
      },
    };
  };
  client.getConversationMetadata = async () => {
    metaCalls += 1;
    return { ok: true, workspacePaths: ['/tmp/Research'], primaryWorkspace: '/tmp/Research' };
  };

  const res = await client.listConversations();
  assert.equal(res.ok, true);
  assert.equal(metaCalls, 1);
  assert.equal(res.conversations[0].projectName, 'Research');
  assert.equal(res.conversations[1].projectName, 'Research');
  assert.equal(res.conversations[2].projectName, '');
  assert.equal(res.projects.length, 2);
});

test('Bilingual (EN) mode: English meeting/writeback prompts, Goldfish aliases, 4-column Markdown, and i18n parity', async () => {
  const promptEn = buildMeetingPrompt({
    meetingTitle: 'Architecture Sync',
    mode: 'blind',
    turnId: 'en-turn1',
    seatAlias: 'Backend',
    agenda: 'Review SQLite concurrency',
    blindMode: true,
    readOnly: true,
    lang: 'en',
  });
  assert.ok(promptEn.includes('[MR-TURN:en-turn1]'));
  assert.ok(promptEn.includes('[Meeting Room | Session: Architecture Sync'));
  assert.ok(promptEn.includes('[Read-Only Discussion Guardrail]'));
  assert.ok(promptEn.includes('[Blind Isolation]'));

  const wbEn = buildWritebackPrompt({
    meetingTitle: 'Architecture Sync',
    turnId: 'wb-en1',
    seatAlias: 'Backend',
    instruction: 'Apply lock fix',
    minutesFilePath: '/tmp/meetings/sync.md',
    lang: 'en',
  });
  assert.ok(wbEn.includes('[MR-TURN:wb-en1]'));
  assert.ok(wbEn.includes('[Meeting Room Approved Writeback'));
  assert.equal(wbEn.includes('[Read-Only Discussion Guardrail]'), false);

  const store = new MeetingStore(':memory:');
  const agy = createMockAgyClient();
  const bus = new MeetingBus({ store, agyClient: agy, guardrails: FAST_GUARDRAILS });
  const gf = new GoldfishManager({ store, agyClient: agy, bus });
  const mins = new MinutesManager({ store, agyClient: agy, config: { dataDir: tmpdir() } });

  try {
    const m = store.createMeeting('English Sync');
    const gfRes = await gf.spawnGoldfish({ meetingId: m.id, model: 'claude-sonnet-5-5-high', lang: 'en' });
    assert.equal(gfRes.ok, true);
    assert.ok(gfRes.seat.alias.startsWith('Goldfish #1'));

    store.appendMessage({
      meeting_id: m.id,
      round_id: 'r1',
      turn_id: 't1',
      sender_kind: 'user',
      sender_label: 'Host',
      mode: 'blind',
      content: 'Should we ship bilingual UI?',
    });
    store.appendMessage({
      meeting_id: m.id,
      round_id: 'r1',
      turn_id: 't1',
      sender_kind: 'seat',
      sender_conv_id: gfRes.seat.conv_id,
      sender_label: gfRes.seat.alias,
      mode: 'blind',
      content: 'Verify edge cases and risk of fallback drift?',
    });

    const minRes = await mins.generateMinutes({ meetingId: m.id, useAi: false, lang: 'en' });
    assert.equal(minRes.ok, true);
    assert.ok(minRes.minutes.title.endsWith('— Minutes'));
    assert.ok(minRes.minutes.markdown.includes('## 1. Consensus'));
    assert.ok(minRes.minutes.markdown.includes('## 4. Blind Spots & Risks'));
  } finally {
    bus.dispose();
    store.close();
  }

  // Verify web/i18n.js loads cleanly and EN / zh-Hant have exact key parity
  const i18nPath = new URL('../sidecars/meeting_room/web/i18n.js', import.meta.url);
  const ctx = { globalThis: {} };
  vm.runInNewContext(readFileSync(i18nPath, 'utf8'), ctx);
  const { MESSAGES, t } = ctx.globalThis.MR_I18N;
  const zhKeys = Object.keys(MESSAGES['zh-Hant']).sort();
  const enKeys = Object.keys(MESSAGES.en).sort();
  assert.deepEqual(enKeys, zhKeys);
  assert.equal(t('en', 'sendRoundBtn'), 'Send');
  assert.equal(t('zh-Hant', 'sendRoundBtn'), '送出');
});

test('Parallel Round 1 cursor fix & exchangeReplies mutual visibility', async () => {
  const store = new MeetingStore(':memory:');
  const agy = createMockAgyClient();

  // Simulate Seat A replying first (seq 2), Seat B replying second (seq 3) in parallel Round 1
  agy.autoReplyMap = {
    'conv-p1': (turnId) => {
      // Slow enough for test determinism or fast; let's delay Seat B via findTurnReply or just natural order
      return '甲的第一輪進展';
    },
    'conv-p2': () => '乙的第一輪線索',
  };
  const origFind = agy.findTurnReply.bind(agy);
  let p2Delay = true;
  agy.findTurnReply = (convId, turnId, base, runState) => {
    if (convId === 'conv-p2' && p2Delay) {
      p2Delay = false;
      return { found: false }; // Forces Seat B to complete 1 poll cycle AFTER Seat A
    }
    return origFind(convId, turnId, base, runState);
  };

  const bus = new MeetingBus({
    store,
    agyClient: agy,
    guardrails: { ...FAST_GUARDRAILS, AUTO_COOLDOWN_MS: 0 },
  });

  try {
    const m = store.ensureDefaultMeeting();
    const s1 = store.addSeat(m.id, { convId: 'conv-p1', alias: '席位甲' }).seat;
    const s2 = store.addSeat(m.id, { convId: 'conv-p2', alias: '席位乙' }).seat;

    await bus.startRound({ meetingId: m.id, mode: 'directed', prompt: '@all 交換第一輪進展' });
    await waitFor(() => store.listActiveDispatches(m.id).length === 0);

    // Neither seat's cursor may skip the parallel peer's reply appended after dispatch!
    assert.equal(store.getSeat(s1.id).last_seen_msg_seq, 0);
    assert.equal(store.getSeat(s2.id).last_seen_msg_seq, 0);

    // Round 2 (user sends again OR clicks Exchange Replies): BOTH seats must see each other's Round 1 reply
    agy.autoReplyMap = {
      'conv-p1': () => '甲針對乙回覆的第二輪回應',
      'conv-p2': () => '乙針對甲回覆的第二輪回應',
    };
    const exRes = await bus.exchangeReplies({ meetingId: m.id });
    assert.equal(exRes.ok, true);
    await waitFor(() => store.listActiveDispatches(m.id).length === 0);

    const p1ExCall = agy.sentCalls.filter((c) => c.convId === 'conv-p1').at(-1);
    const p2ExCall = agy.sentCalls.filter((c) => c.convId === 'conv-p2').at(-1);
    assert.ok(p1ExCall.content.includes('與會者「席位乙」'));
    assert.ok(p1ExCall.content.includes('乙的第一輪線索'));
    assert.ok(p2ExCall.content.includes('與會者「席位甲」'));
    assert.ok(p2ExCall.content.includes('甲的第一輪進展'));

    // Calling exchangeReplies again even when cursors caught up falls back to latest peer replies
    const exRes2 = await bus.exchangeReplies({ meetingId: m.id, lang: 'en' });
    assert.equal(exRes2.ok, true);
    await waitFor(() => store.listActiveDispatches(m.id).length === 0);
    const p2Ex2Call = agy.sentCalls.filter((c) => c.convId === 'conv-p2').at(-1);
    assert.ok(p2Ex2Call.content.includes('甲針對乙回覆的第二輪回應'));
  } finally {
    bus.dispose();
    store.close();
  }
});

test('AgyClient.findTurnReply stops at SYSTEM_MESSAGE boundary and avoids background hijack', () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'mr-sysmsg-'));
  try {
    const convId = 'conv-sysmsg-test';
    const logsDir = join(tmpRoot, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });

    const lines = [
      JSON.stringify({ type: 'USER_INPUT', status: 'DONE', content: '[MR-TURN:turn-abc] peer context' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-pro', content: '這才是針對另一席的真正回覆' }),
      JSON.stringify({ type: 'SYSTEM_MESSAGE', status: 'DONE', content: 'background task notification' }),
      JSON.stringify({ type: 'GENERIC', status: 'DONE', content: 'tool status check' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-pro', content: '背景實驗 script 運作正常，繼續等待通知。' }),
    ];
    writeFileSync(join(logsDir, 'transcript_full.jsonl'), lines.join('\n') + '\n', 'utf8');

    const client = new AgyClient({ appDataDir: tmpRoot });
    // Even if runState is STILL RUNNING because of the background follow-up, SYSTEM_MESSAGE closed our turn cleanly
    const hitRunning = client.findTurnReply(convId, 'turn-abc', 0, 'RUN_STATE_RUNNING');
    assert.equal(hitRunning.found, true);
    assert.equal(hitRunning.content, '這才是針對另一席的真正回覆');

    const hitIdle = client.findTurnReply(convId, 'turn-abc', 0, 'RUN_STATE_IDLE');
    assert.equal(hitIdle.found, true);
    assert.equal(hitIdle.content, '這才是針對另一席的真正回覆');
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Meeting lifecycle (closeMeeting archive / deleteMeeting) and manual forceSend override on stopped dispatch', async () => {
  const store = new MeetingStore(':memory:');
  const agy = createMockAgyClient();
  agy.defaultAutoReply = () => '手動覆寫喚醒完成';
  const bus = new MeetingBus({ store, agyClient: agy, guardrails: FAST_GUARDRAILS });

  try {
    const m1 = store.createMeeting('場次 A');
    const m2 = store.createMeeting('場次 B');
    const s1 = store.addSeat(m1.id, { convId: 'conv-life-1', alias: '一號' }).seat;

    // Simulate a policy-stopped dispatch and verify forceSendDispatch wakes it cleanly
    const d = store.createDispatch({
      meeting_id: m1.id,
      round_id: 'r-stop',
      turn_id: 't-stop1',
      seat_id: s1.id,
      conv_id: s1.conv_id,
      seat_label: s1.alias,
      prompt: '[MR-TURN:t-stop1] hi',
      hop: 2,
      status: 'stopped',
      reason: '席位仍在自動喚醒冷卻期內',
    });
    const wakeRes = await bus.forceSendDispatch(d.id);
    assert.equal(wakeRes.ok, true);
    await waitFor(() => store.listActiveDispatches(m1.id).length === 0);
    assert.equal(store.getDispatch(d.id).status, 'done');

    // Archive m1 -> hidden from active listMeetings(), still inspectable with includeClosed
    const closed = store.closeMeeting(m1.id);
    assert.equal(closed.status, 'closed');
    assert.ok(closed.closed_at > 0);
    assert.equal(store.listMeetings().some((m) => m.id === m1.id), false);
    assert.equal(store.listMeetings({ includeClosed: true }).some((m) => m.id === m1.id), true);

    // Delete m2 -> gone completely, ensureDefaultMeeting recreates a replacement active meeting
    assert.equal(store.deleteMeeting(m2.id), true);
    assert.equal(store.listMeetings().length, 0);
    const replacement = store.ensureDefaultMeeting('en');
    assert.equal(replacement.title, 'Meeting Room');
    assert.equal(store.listMeetings().length, 1);
  } finally {
    bus.dispose();
    store.close();
  }
});

test('5-turn cap: default MAX_AUTO_HOPS=5 allows 5-hop cyclic Round-Robin and blocks hop 6', async () => {
  assert.equal(GUARDRAILS.MAX_AUTO_HOPS, 5);
  const store = new MeetingStore(':memory:');
  const agy = createMockAgyClient();
  let n = 0;
  agy.autoReplyMap = {
    'c-a': () => `Alpha第${++n}輪`,
    'c-b': () => `Beta第${++n}輪`,
  };
  const bus = new MeetingBus({
    store,
    agyClient: agy,
    guardrails: { ...FAST_GUARDRAILS, AUTO_COOLDOWN_MS: 0 },
  });

  try {
    const m = store.ensureDefaultMeeting();
    store.addSeat(m.id, { convId: 'c-a', alias: '甲席' });
    store.addSeat(m.id, { convId: 'c-b', alias: '乙席' });

    const res5 = await bus.startRound({
      meetingId: m.id,
      mode: 'round_robin',
      prompt: '進行 5 回合交替接力',
      turns: 5,
    });
    assert.equal(res5.ok, true);
    await waitFor(() => store.listActiveDispatches(m.id).length === 0, 5000);

    const d5 = store.listDispatchesForRound(m.id, res5.roundId);
    assert.equal(d5.length, 5);
    assert.deepEqual(
      d5.map((d) => [d.hop, d.seat_label, d.status]),
      [
        [1, '甲席', 'done'],
        [2, '乙席', 'done'],
        [3, '甲席', 'done'],
        [4, '乙席', 'done'],
        [5, '甲席', 'done'],
      ],
    );
    // Hop 3 (Alpha) must see Hop 2 (Beta), and Hop 5 (Alpha) must see Hop 4 (Beta)
    assert.ok(d5[2].prompt.includes('Beta第2輪'));
    assert.ok(d5[4].prompt.includes('Beta第4輪'));

    // 1 turn with >1 seats means 1 total reply (consistent semantics with turns=2..5)
    const mSingleTurn = store.createMeeting('單回合三席測試');
    store.addSeat(mSingleTurn.id, { convId: 'c-a', alias: 'S1' });
    store.addSeat(mSingleTurn.id, { convId: 'c-b', alias: 'S2' });
    store.addSeat(mSingleTurn.id, { convId: 'c-c', alias: 'S3' });
    const res1 = await bus.startRound({
      meetingId: mSingleTurn.id,
      mode: 'round_robin',
      prompt: 'turns=1 僅首席回覆一次',
      turns: 1,
    });
    assert.equal(res1.ok, true);
    assert.equal(res1.totalTurns, 1);
    assert.equal(res1.skippedSeats, 2);
    await waitFor(() => store.listActiveDispatches(mSingleTurn.id).length === 0, 5000);
    assert.equal(store.listDispatchesForRound(mSingleTurn.id, res1.roundId).length, 1);

    // Passing turns: 6 is capped by server at MAX_AUTO_HOPS (5), creating 5 executable turns
    const res6 = await bus.startRound({
      meetingId: m.id,
      mode: 'round_robin',
      prompt: '測試第 6 回合伺服器上限截斷',
      turns: 6,
    });
    assert.equal(res6.ok, true);
    assert.equal(res6.cappedTurns, true);
    assert.equal(res6.totalTurns, 5);
    await waitFor(() => store.listActiveDispatches(m.id).length === 0, 5000);
    const d6 = store.listDispatchesForRound(m.id, res6.roundId);
    assert.equal(d6.length, 5);
    assert.equal(d6[4].status, 'done');
  } finally {
    bus.dispose();
    store.close();
  }
});

test('Multi-round exchangeReplies runs 3 full back-and-forth rounds and respects Stop-All', async () => {
  const store = new MeetingStore(':memory:');
  const agy = createMockAgyClient();
  let turnIdx = 0;
  agy.autoReplyMap = {
    'c-x': () => `X回覆-${++turnIdx}`,
    'c-y': () => `Y回覆-${++turnIdx}`,
  };
  const bus = new MeetingBus({
    store,
    agyClient: agy,
    guardrails: { ...FAST_GUARDRAILS, AUTO_COOLDOWN_MS: 0 },
  });

  try {
    const m = store.ensureDefaultMeeting();
    store.addSeat(m.id, { convId: 'c-x', alias: 'X席' });
    store.addSeat(m.id, { convId: 'c-y', alias: 'Y席' });

    await bus.startRound({ meetingId: m.id, mode: 'blind', prompt: '首輪各自表態' });
    await waitFor(() => store.listActiveDispatches(m.id).length === 0);

    const beforeMsgs = store.listMessages(m.id).length;
    const ex3 = await bus.exchangeReplies({ meetingId: m.id, rounds: 3 });
    assert.equal(ex3.ok, true);
    assert.equal(ex3.totalRounds, 3);
    await waitFor(
      () =>
        store.listActiveDispatches(m.id).length === 0 &&
        !bus.activeExchanges.has(m.id) &&
        store.listMessages(m.id).filter((msg) => msg.sender_kind === 'seat').length >= 8,
      5000,
    );

    const addedSeatMsgs = store
      .listMessages(m.id)
      .slice(beforeMsgs)
      .filter((msg) => msg.sender_kind === 'seat');
    assert.equal(addedSeatMsgs.length, 6); // 3 rounds * 2 seats

    // Pass 3 of X must include Y's Pass 2 reply
    const xLastCall = agy.sentCalls.filter((c) => c.convId === 'c-x').at(-1);
    assert.ok(xLastCall.content.includes('第 3/3 回合'));

    // Stop-All during multi-round exchange halts remaining rounds immediately
    const origSend = agy.sendToConversation.bind(agy);
    agy.sendToConversation = async (convId, content, opts) => {
      const r = await origSend(convId, content, opts);
      bus.stopMeeting(m.id);
      return r;
    };
    const sentBeforeStop = agy.sentCalls.length;
    await bus.exchangeReplies({ meetingId: m.id, rounds: 5 });
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(bus.activeExchanges.has(m.id), false);
    assert.ok(agy.sentCalls.length - sentBeforeStop <= 2);
  } finally {
    bus.dispose();
    store.close();
  }
});

test('Dispatch cancel guard & newest-first listDispatches ordering', () => {
  const store = new MeetingStore(':memory:');
  const agy = createMockAgyClient();
  const bus = new MeetingBus({ store, agyClient: agy, guardrails: FAST_GUARDRAILS });

  try {
    const m = store.ensureDefaultMeeting();
    const s = store.addSeat(m.id, { convId: 'conv-q', alias: '測試席' }).seat;

    const waiting = store.createDispatch({
      meeting_id: m.id,
      round_id: 'r-w',
      turn_id: 't-w',
      seat_id: s.id,
      conv_id: s.conv_id,
      seat_label: s.alias,
      prompt: 'hi',
      status: 'waiting_reply',
    });
    const refused = bus.cancelDispatch(waiting.id);
    assert.equal(refused.ok, false);

    // Insert 65 dispatches after `waiting` and ensure listDispatches(limit=60) returns the newest rows
    const origNow = Date.now;
    let fakeTs = origNow() + 10_000;
    Date.now = () => ++fakeTs;
    let lastId = '';
    try {
      for (let i = 0; i < 65; i += 1) {
        const row = store.createDispatch({
          meeting_id: m.id,
          round_id: `r-${i}`,
          turn_id: `t-${i}`,
          seat_id: s.id,
          conv_id: s.conv_id,
          seat_label: s.alias,
          prompt: 'hi',
          status: 'done',
        });
        lastId = row.id;
      }
    } finally {
      Date.now = origNow;
    }

    const recent60 = store.listDispatches(m.id, { limit: 60 });
    assert.equal(recent60.length, 60);
    assert.equal(recent60[recent60.length - 1].id, lastId);
  } finally {
    bus.dispose();
    store.close();
  }
});

test('AgyClient.findTurnReply idle_tail_fallback skips post-SYSTEM_MESSAGE output', () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'mr-idle-tail-'));
  try {
    const convId = 'conv-idle-tail';
    const logsDir = join(tmpRoot, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });

    const lines = [
      JSON.stringify({ type: 'USER_INPUT', status: 'DONE', content: 'prompt without matching tag' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', model: 'flash', content: '真正的回覆內容' }),
      JSON.stringify({ type: 'SYSTEM_MESSAGE', status: 'DONE', content: 'background ping' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', model: 'flash', content: '不相關的背景通知回覆' }),
    ];
    writeFileSync(join(logsDir, 'transcript_full.jsonl'), lines.join('\n') + '\n', 'utf8');

    const client = new AgyClient({ appDataDir: tmpRoot });
    const res = client.findTurnReply(convId, 'missing-turn-id', 0, 'RUN_STATE_IDLE');
    assert.equal(res.found, true);
    assert.equal(res.matchedBy, 'idle_tail_fallback');
    assert.equal(res.content, '真正的回覆內容');
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('computeStateVersion reflects cross-meeting creation, rename, close, and deletion', () => {
  const store = new MeetingStore(':memory:');
  try {
    const m1 = store.createMeeting('場次 1');
    const v0 = store.computeStateVersion(m1.id);

    const m2 = store.createMeeting('場次 2');
    const v1 = store.computeStateVersion(m1.id);
    assert.notEqual(v1, v0, 'Creating a second meeting must invalidate ETag for m1');

    store.updateMeeting(m2.id, { title: '場次 2（改名）' });
    const v2 = store.computeStateVersion(m1.id);
    assert.notEqual(v2, v1, 'Renaming m2 must invalidate ETag for m1');

    store.closeMeeting(m2.id);
    const v3 = store.computeStateVersion(m1.id);
    assert.notEqual(v3, v2, 'Closing m2 must invalidate ETag for m1');

    const m3 = store.createMeeting('場次 3');
    const v4 = store.computeStateVersion(m1.id);
    store.deleteMeeting(m3.id);
    const v5 = store.computeStateVersion(m1.id);
    assert.notEqual(v5, v4, 'Deleting m3 must invalidate ETag for m1');
  } finally {
    store.close();
  }
});

test('Frontend app.js & styles.css parse cleanly and include scroll, security & responsive guards', () => {
  const appPath = join(import.meta.dirname, '..', 'sidecars', 'meeting_room', 'web', 'app.js');
  const code = readFileSync(appPath, 'utf8');
  assert.doesNotThrow(() => new vm.Script(code, { filename: 'app.js' }));
  for (const token of [
    'isStageNearBottom',
    'scrollStageToBottom',
    'renderJumpLatestButton',
    'lastStageRenderKey',
    'hasUnreadBelow',
    'forceScrollBottom',
    'jump-latest-btn',
    'getEffectiveViewMode',
    'resetRoomScopedState',
    'fetchSeq',
    'uiState.sending',
    'X-MR-Client',
    'mr-session-token',
    'formatApiError',
    'formatDispatchReason',
  ]) {
    assert.ok(code.includes(token), `app.js should include ${token}`);
  }
  const cssPath = join(import.meta.dirname, '..', 'sidecars', 'meeting_room', 'web', 'styles.css');
  const css = readFileSync(cssPath, 'utf8');
  assert.ok(css.includes('@media (max-width: 560px)'));
  assert.ok(css.includes('.app-root:not(.is-advanced) .mr-pool'));
});

test('Quick Mode defaults: round_robin default room, 1-seat cap, 5-turn selector, preserve mode & folded controls', async () => {
  const store = new MeetingStore(':memory:');
  const agyClient = createMockAgyClient();
  agyClient.defaultAutoReply = () => 'ok';
  const bus = new MeetingBus({
    store,
    agyClient,
    guardrails: { ...FAST_GUARDRAILS, AUTO_COOLDOWN_MS: 0 },
  });
  try {
    const m = store.createMeeting('快速場次');
    assert.equal(m.mode, 'round_robin');

    const { seat: s1 } = store.addSeat(m.id, { convId: 'conv-only', alias: 'Solo' });
    const res1 = await bus.startRound({
      meetingId: m.id,
      mode: 'round_robin',
      prompt: '單席不自轉測試',
      turns: 5,
    });
    assert.equal(res1.ok, true);
    assert.equal(res1.dispatches.length, 1, '1-seat room with turns=5 must dispatch only 1 turn');
    await waitFor(() => store.listActiveDispatches(m.id).length === 0, 3000);

    // Preserve Advanced directed mode preference when Quick send sets persistMode: false
    store.updateMeeting(m.id, { mode: 'directed' });
    const { seat: s2 } = store.addSeat(m.id, { convId: 'conv-two', alias: 'Peer' });
    assert.ok(s1.id && s2.id);
    const res2 = await bus.startRound({
      meetingId: m.id,
      mode: 'round_robin',
      prompt: '雙席自動接力測試',
      turns: 5,
      persistMode: false,
    });
    assert.equal(res2.ok, true);
    assert.equal(res2.dispatches.length, 5, '2-seat room with turns=5 must schedule 5 sequential turns');
    assert.equal(store.getMeeting(m.id).mode, 'directed', 'Quick send with persistMode:false must preserve saved mode');

    const htmlPath = join(import.meta.dirname, '..', 'sidecars', 'meeting_room', 'web', 'index.html');
    const html = readFileSync(htmlPath, 'utf8');
    assert.ok(html.includes('<option value="5" selected>5 回合</option>'));
    assert.ok(html.includes('class="mr-stage-bar mr-advanced-only"'));
    assert.ok(html.includes('class="mr-composer-top mr-advanced-only"'));

    const appPath = join(import.meta.dirname, '..', 'sidecars', 'meeting_room', 'web', 'app.js');
    const appCode = readFileSync(appPath, 'utf8');
    assert.ok(appCode.includes('relayTurns: 5'));
    assert.ok(appCode.includes('advancedOpen: false'));
    assert.ok(appCode.includes("const mode = isQuickMode ? 'round_robin'"));
  } finally {
    bus.dispose();
    store.close();
  }
});

test('Opus Review #1 & #2: manual Wake Now works past hop cap, and mid-relay mode switch does not stall', async () => {
  const store = new MeetingStore(':memory:');
  const agy = createMockAgyClient();
  let callNum = 0;
  agy.defaultAutoReply = () => `Reply-${++callNum}`;
  const bus = new MeetingBus({
    store,
    agyClient: agy,
    guardrails: { ...FAST_GUARDRAILS, MAX_AUTO_HOPS: 2, AUTO_COOLDOWN_MS: 0 },
  });

  try {
    const m = store.createMeeting('接力韌性');
    store.addSeat(m.id, { convId: 'c-1', alias: 'S1' });
    store.addSeat(m.id, { convId: 'c-2', alias: 'S2' });
    store.addSeat(m.id, { convId: 'c-3', alias: 'S3' });

    // Omitting turns runs 1 pass (3 slots), stopping hop 3 at MAX_AUTO_HOPS=2
    const r = await bus.startRound({ meetingId: m.id, mode: 'round_robin', prompt: '測試手動接續第3席' });
    assert.equal(r.ok, true);
    await waitFor(() => store.listActiveDispatches(m.id).length === 0, 3000);

    const hop3 = store.listDispatchesForRound(m.id, r.roundId)[2];
    assert.equal(hop3.status, 'stopped');
    assert.equal(hop3.reason_code, 'max_auto_hops');

    // Manual Wake Now must exempt hop > maxHops and finish S3 cleanly
    const wake = await bus.forceSendDispatch(hop3.id);
    assert.equal(wake.ok, true);
    await waitFor(() => store.listActiveDispatches(m.id).length === 0, 3000);
    assert.equal(store.getDispatch(hop3.id).status, 'done');

    // Switching meeting mode mid-relay must NOT stall queued hops, and overlapping startRound must be rejected
    const bus3 = new MeetingBus({
      store,
      agyClient: agy,
      guardrails: { ...FAST_GUARDRAILS, MAX_AUTO_HOPS: 5, AUTO_COOLDOWN_MS: 0 },
    });
    try {
      const m2 = store.createMeeting('中途切模式');
      store.addSeat(m2.id, { convId: 'c-a', alias: 'A' });
      store.addSeat(m2.id, { convId: 'c-b', alias: 'B' });
      const origSend = agy.sendToConversation.bind(agy);
      agy.sendToConversation = async (convId, content, opts) => {
        store.updateMeeting(m2.id, { mode: 'directed' });
        return await origSend(convId, content, opts);
      };
      const startP = bus3.startRound({ meetingId: m2.id, mode: 'round_robin', prompt: '接力3回合', turns: 3 });
      // Concurrent call while active must reject
      const overlap = await bus3.startRound({ meetingId: m2.id, mode: 'directed', prompt: '@A 撞車' });
      assert.equal(overlap.ok, false);
      assert.equal(overlap.errorCode, 'round_already_running');

      const r2 = await startP;
      assert.equal(r2.ok, true);
      await waitFor(() => store.listActiveDispatches(m2.id).length === 0, 4000);
      const dispatches = store.listDispatchesForRound(m2.id, r2.roundId);
      assert.deepEqual(
        dispatches.map((d) => d.status),
        ['done', 'done', 'done'],
      );
    } finally {
      bus3.dispose();
    }
  } finally {
    bus.dispose();
    store.close();
  }
});

test('Opus Review #3: findTurnReply & watcher skip UNKNOWN runState and wait for IDLE', async () => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'mr-unk-'));
  try {
    const convId = 'conv-unknown-state';
    const logsDir = join(tmpRoot, 'brain', convId, '.system_generated', 'logs');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(
      join(logsDir, 'transcript_full.jsonl'),
      [
        JSON.stringify({ type: 'USER_INPUT', status: 'DONE', content: '[MR-TURN:u1] check' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', model: 'flash', content: 'Intermediate note' }),
      ].join('\n') + '\n',
      'utf8',
    );
    const client = new AgyClient({ appDataDir: tmpRoot });
    assert.equal(client.findTurnReply(convId, 'u1', 0, 'UNKNOWN').found, false);
    assert.equal(client.findTurnReply(convId, 'u1', 0, '').found, false);
    assert.equal(client.findTurnReply(convId, 'u1', 0, 'RUN_STATE_IDLE').found, true);

    // Simulate transient UNKNOWN GetConversation ticks in MeetingBus watcher
    const store = new MeetingStore(':memory:');
    let stateChecks = 0;
    const mockAgy = createMockAgyClient();
    mockAgy.getConversationState = async (cid) => {
      stateChecks += 1;
      if (stateChecks <= 3) return { ok: false, httpStatus: 503, runState: 'UNKNOWN' };
      return { ok: true, id: cid, runState: 'RUN_STATE_IDLE' };
    };
    mockAgy.findTurnReply = (cid, tid, base, runState) => {
      if (runState !== 'RUN_STATE_IDLE') {
        throw new Error('findTurnReply must NOT be called when runState is UNKNOWN');
      }
      return { found: true, content: 'Recovered after IDLE', model: 'flash', inputTokens: 1, outputTokens: 2, cacheReadTokens: 0 };
    };
    const bus = new MeetingBus({ store, agyClient: mockAgy, guardrails: FAST_GUARDRAILS });
    try {
      const m = store.ensureDefaultMeeting();
      store.addSeat(m.id, { convId: 'conv-flaky', alias: 'Flaky' });
      await bus.startRound({ meetingId: m.id, mode: 'round_robin', prompt: 'Wait past UNKNOWN' });
      await waitFor(() => store.listActiveDispatches(m.id).length === 0, 3000);
      assert.ok(store.listMessages(m.id).some((x) => x.content === 'Recovered after IDLE'));
    } finally {
      bus.dispose();
      store.close();
    }
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Opus Review #5 & #6 & #8: closed-room guard, minutes cross-room/symlink check & startup orphan recovery', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'mr-sec-'));
  const allowedDir = join(tmpDir, 'allowed');
  const outsideDir = join(tmpDir, 'outside');
  mkdirSync(allowedDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  symlinkSync(outsideDir, join(allowedDir, 'escape-link'));
  const dotNotesDir = join(allowedDir, '..notes');

  const store = new MeetingStore(':memory:');
  const agy = createMockAgyClient();
  agy.defaultAutoReply = () => 'Done';
  const bus = new MeetingBus({ store, agyClient: agy, guardrails: FAST_GUARDRAILS });
  const gf = new GoldfishManager({ store, agyClient: agy, bus });
  const mins = new MinutesManager({ store, agyClient: agy, config: { dataDir: allowedDir }, allowedBaseDir: allowedDir });

  try {
    const mA = store.createMeeting('Room A');
    const mB = store.createMeeting('Room B');
    const seatA = store.addSeat(mA.id, { convId: 'c-a', alias: 'A' }).seat;
    store.appendMessage({
      meeting_id: mA.id,
      round_id: 'r1',
      turn_id: 't1',
      sender_kind: 'seat',
      sender_conv_id: 'c-a',
      sender_label: 'A',
      mode: 'round_robin',
      content: 'Important summary',
    });
    const minA = await mins.generateMinutes({ meetingId: mA.id, useAi: false, lang: 'en' });
    assert.equal(minA.ok, true);

    // Reject saving Room A's minutesId into Room B
    const mismatch = await mins.saveMinutesToFile({
      meetingId: mB.id,
      minutesId: minA.minutes.id,
      targetDir: allowedDir,
      lang: 'en',
    });
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.errorCode, 'minutes_room_mismatch');
    assert.equal(store.getMinutes(minA.minutes.id).meeting_id, mA.id);

    // Symlink escape rejected, legitimate '..notes' folder allowed
    const symEscape = await mins.saveMinutesToFile({
      meetingId: mA.id,
      minutesId: minA.minutes.id,
      targetDir: join(allowedDir, 'escape-link', 'sub'),
      lang: 'en',
    });
    assert.equal(symEscape.ok, false);
    assert.equal(symEscape.errorCode, 'minutes_path_outside_allowed');

    const dotOk = await mins.saveMinutesToFile({
      meetingId: mA.id,
      minutesId: minA.minutes.id,
      targetDir: dotNotesDir,
      lang: 'en',
    });
    assert.equal(dotOk.ok, true);

    // Orphan recovery distinguishes queued vs already-delivered dispatches & resets running room
    const dQueued = store.createDispatch({
      meeting_id: mB.id,
      round_id: 'r-orph-q',
      turn_id: 't-orph-q',
      seat_id: seatA.id,
      conv_id: 'c-b',
      seat_label: 'B',
      status: 'queued_waiting',
    });
    const dSent = store.createDispatch({
      meeting_id: mB.id,
      round_id: 'r-orph-s',
      turn_id: 't-orph-s',
      seat_id: seatA.id,
      conv_id: 'c-b',
      seat_label: 'B',
      status: 'waiting_reply',
    });
    store.updateMeeting(mB.id, { status: 'running' });
    const rec = store.recoverOrphanedDispatches();
    assert.equal(rec.recoveredDispatches, 2);
    assert.equal(rec.recoveredQueued, 1);
    assert.equal(rec.recoveredInFlight, 1);
    assert.equal(rec.resetMeetings, 1);
    assert.equal(store.getDispatch(dQueued.id).status, 'stopped');
    assert.equal(store.getDispatch(dQueued.id).reason_code, 'sidecar_restarted');
    assert.equal(store.getDispatch(dSent.id).status, 'error');
    assert.equal(store.getDispatch(dSent.id).reason_code, 'sidecar_restarted_after_send');
    assert.equal(store.getMeeting(mB.id).status, 'idle');

    // Close mA and verify NO mutation/action reopens or writes to it
    store.closeMeeting(mA.id);
    assert.equal(store.updateMeeting(mA.id, { status: 'running', title: 'Hijacked' }), null);
    assert.equal(store.getMeeting(mA.id).status, 'closed');
    assert.throws(() => store.addSeat(mA.id, { convId: 'c-new', alias: 'New' }), /meeting_closed/);

    const rStartClosed = await bus.startRound({ meetingId: mA.id, mode: 'round_robin', prompt: 'Wake closed', lang: 'en' });
    assert.equal(rStartClosed.ok, false);
    assert.equal(rStartClosed.errorCode, 'meeting_closed');
    const rXRevClosed = await bus.startCrossReview({ meetingId: mA.id, lang: 'en' });
    assert.equal(rXRevClosed.errorCode, 'meeting_closed');
    const rExClosed = await bus.exchangeReplies({ meetingId: mA.id, lang: 'en' });
    assert.equal(rExClosed.errorCode, 'meeting_closed');
    const rWbClosed = await bus.dispatchApprovedWriteback({
      meetingId: mA.id,
      seatId: seatA.id,
      instruction: 'edit',
      approved: true,
      lang: 'en',
    });
    assert.equal(rWbClosed.errorCode, 'meeting_closed');
    const rGfClosed = await gf.spawnGoldfish({ meetingId: mA.id, lang: 'en' });
    assert.equal(rGfClosed.errorCode, 'meeting_closed');
    const rMinClosed = await mins.generateMinutes({ meetingId: mA.id, lang: 'en' });
    assert.equal(rMinClosed.errorCode, 'meeting_closed');
    assert.equal(store.getMeeting(mA.id).status, 'closed');
  } finally {
    bus.dispose();
    store.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Opus Review #7, #10 & #11: partial Goldfish failure, zero CJK in EN errors, and CSRF verifyPostRequest', async () => {
  // #7 partial cleanup failure preserves failed Goldfish whitelist row
  const store = new MeetingStore(':memory:');
  const agy = createMockAgyClient();
  agy.deleteConversation = async (convId) => {
    if (convId.startsWith('gf-2')) {
      return { ok: false, httpStatus: 500, error: 'backend timeout' };
    }
    return { ok: true, httpStatus: 200, body: {} };
  };
  const bus = new MeetingBus({ store, agyClient: agy, guardrails: FAST_GUARDRAILS });
  const gf = new GoldfishManager({ store, agyClient: agy, bus });
  try {
    const m = store.createMeeting('Cleanup Test');
    const g1 = await gf.spawnGoldfish({ meetingId: m.id, lang: 'en' });
    const g2 = await gf.spawnGoldfish({ meetingId: m.id, lang: 'en' });
    const clean = await gf.cleanupGoldfish({
      meetingId: m.id,
      convIds: [g1.seat.conv_id, g2.seat.conv_id],
      confirmed: true,
      lang: 'en',
    });
    assert.equal(clean.ok, false);
    assert.equal(clean.deleted.length, 1);
    assert.equal(clean.failed.length, 1);
    assert.equal(store.listActiveGoldfish(m.id).length, 1);
    assert.equal(store.listActiveGoldfish(m.id)[0].conv_id, g2.seat.conv_id);

    // #10 zero Chinese characters in EN errors & reasons
    const hasCjk = (s) => /[\u4e00-\u9fff]/.test(String(s || ''));
    const emptyPrompt = await bus.startRound({ meetingId: m.id, prompt: '   ', lang: 'en' });
    assert.equal(hasCjk(emptyPrompt.error), false);
    const dirErr = await bus.startRound({ meetingId: m.id, mode: 'directed', prompt: 'no mention', lang: 'en' });
    assert.equal(hasCjk(dirErr.error), false);
    const mEmpty = store.createMeeting('No Seats');
    const noSeat = await bus.startRound({ meetingId: mEmpty.id, mode: 'round_robin', prompt: 'hi', lang: 'en' });
    assert.equal(hasCjk(noSeat.error), false);
    const pol = evaluateAutoDispatchPolicy({ hop: 6, seat: { alias: 'A', auto_wake: true }, lang: 'en' });
    assert.equal(hasCjk(pol.reason), false);
  } finally {
    bus.dispose();
    store.close();
  }

  // #11 CSRF security helpers
  const token = generateSessionToken();
  const injected = injectSessionMeta('<html><head><title>x</title></head><body></body></html>', token);
  assert.ok(injected.includes(`<meta name="mr-session-token" content="${token}" />`));

  const valid = verifyPostRequest({
    data: { _mrToken: token },
    req: {
      headers: {
        'x-mr-client': '1',
        'x-mr-token': token,
        'content-type': 'application/json',
        origin: 'http://127.0.0.1:43210',
        host: '127.0.0.1:43210',
      },
    },
    sessionToken: token,
    webPort: 43210,
  });
  assert.equal(valid.ok, true);

  assert.equal(
    verifyPostRequest({
      data: {},
      req: { headers: { 'x-mr-client': '1', 'content-type': 'application/json' } },
      sessionToken: token,
    }).reason,
    'invalid_token',
  );
  assert.equal(
    verifyPostRequest({
      data: { _mrToken: token },
      req: { headers: { 'content-type': 'application/json' } },
      sessionToken: token,
    }).reason,
    'missing_client_header',
  );
  assert.equal(
    verifyPostRequest({
      data: { _mrToken: token },
      req: { headers: { 'x-mr-client': '1', 'content-type': 'text/plain' } },
      sessionToken: token,
    }).reason,
    'invalid_content_type',
  );
  assert.equal(
    verifyPostRequest({
      data: { _mrToken: token },
      req: { headers: { 'x-mr-client': '1', 'content-type': 'application/json', origin: 'https://evil.example' } },
      sessionToken: token,
    }).reason,
    'invalid_origin',
  );
  assert.equal(
    verifyPostRequest({
      data: { _mrToken: token },
      req: { headers: { 'x-mr-client': '1', 'content-type': 'application/json', host: 'evil.example:43210' } },
      sessionToken: token,
      webPort: 43210,
    }).reason,
    'invalid_host',
  );
  assert.equal(
    verifyGetRequest({ req: { headers: { host: '127.0.0.1:43210' } }, webPort: 43210 }).ok,
    true,
  );
  assert.equal(
    verifyGetRequest({ req: { headers: { host: 'evil.example:43210' } }, webPort: 43210 }).reason,
    'invalid_host',
  );
});

test('Opus Pass 2 findings: cannot force-resend writeback/delivered tasks, writeback minutes mismatch, composer mode preservation, and mid-flight Goldfish close cleanup', async () => {
  const store = new MeetingStore(':memory:');
  const agy = createMockAgyClient();
  agy.defaultAutoReply = () => 'Reply ok';
  const bus = new MeetingBus({ store, agyClient: agy, guardrails: { ...FAST_GUARDRAILS, AUTO_COOLDOWN_MS: 0 } });
  const gf = new GoldfishManager({ store, agyClient: agy, bus });
  const mins = new MinutesManager({ store, agyClient: agy, config: { dataDir: tmpdir() } });

  try {
    const mA = store.createMeeting('Room A');
    const mB = store.createMeeting('Room B');
    const sA = store.addSeat(mA.id, { convId: 'c-a', alias: 'A' }).seat;
    const sB = store.addSeat(mA.id, { convId: 'c-b', alias: 'B' }).seat;
    const sB2 = store.addSeat(mB.id, { convId: 'c-b2', alias: 'B2' }).seat;

    // 1. forceSendDispatch must refuse writeback, already-sent, sidecar_restarted_after_send, and goldfish_cleanup_stop rows
    const dWb = store.createDispatch({
      meeting_id: mA.id,
      round_id: 'r1',
      turn_id: 't1',
      seat_id: sA.id,
      conv_id: 'c-a',
      seat_label: 'A',
      round_mode: 'writeback',
      status: 'stopped',
      reason_code: 'max_auto_hops',
    });
    const dSent = store.createDispatch({
      meeting_id: mA.id,
      round_id: 'r2',
      turn_id: 't2',
      seat_id: sA.id,
      conv_id: 'c-a',
      seat_label: 'A',
      send_mode: 'as-user',
      status: 'stopped',
    });
    const dClean = store.createDispatch({
      meeting_id: mA.id,
      round_id: 'r3',
      turn_id: 't3',
      seat_id: sA.id,
      conv_id: 'c-a',
      seat_label: 'A',
      status: 'stopped',
      reason_code: 'goldfish_cleanup_stop',
    });
    assert.equal((await bus.forceSendDispatch(dWb.id, 'en')).errorCode, 'dispatch_cannot_resend');
    assert.equal((await bus.forceSendDispatch(dSent.id, 'en')).errorCode, 'dispatch_cannot_resend');
    assert.equal((await bus.forceSendDispatch(dClean.id, 'en')).errorCode, 'dispatch_cannot_resend');

    // 2. dispatchApprovedWriteback rejects minutesId from another meeting
    store.appendMessage({
      meeting_id: mA.id,
      round_id: 'r-m',
      turn_id: 't-m',
      sender_kind: 'seat',
      sender_conv_id: 'c-a',
      sender_label: 'A',
      mode: 'round_robin',
      content: 'Concluded',
    });
    const minA = await mins.generateMinutes({ meetingId: mA.id, useAi: false, lang: 'en' });
    const crossWb = await bus.dispatchApprovedWriteback({
      meetingId: mB.id,
      minutesId: minA.minutes.id,
      seatId: sB2.id,
      instruction: 'Apply A minutes into B',
      approved: true,
      lang: 'en',
    });
    assert.equal(crossWb.ok, false);
    assert.equal(crossWb.errorCode, 'minutes_room_mismatch');

    // 3. exchangeReplies preserves round_robin mode, and legacy cross_review falls back to round_robin on startRound
    await bus.exchangeReplies({ meetingId: mA.id, rounds: 1, lang: 'en' });
    await waitFor(() => store.listActiveDispatches(mA.id).length === 0, 3000);
    assert.equal(store.getMeeting(mA.id).mode, 'round_robin', 'exchangeReplies must preserve composer mode');

    store.updateMeeting(mA.id, { mode: 'cross_review' });
    const afterCross = await bus.startRound({ meetingId: mA.id, mode: 'cross_review', prompt: 'Next topic', turns: 2, lang: 'en' });
    assert.equal(afterCross.ok, true);
    assert.equal(afterCross.userMessage.mode, 'round_robin');
    await waitFor(() => store.listActiveDispatches(mA.id).length === 0, 3000);

    // 4. Mid-flight room closure during createConversation cleans up spawned Goldfish conversation
    const origCreate = agy.createConversation.bind(agy);
    agy.createConversation = async (opts) => {
      const res = await origCreate(opts);
      store.closeMeeting(mA.id);
      return res;
    };
    const closedMidFlight = await gf.spawnGoldfish({ meetingId: mA.id, lang: 'en' });
    assert.equal(closedMidFlight.ok, false);
    assert.equal(closedMidFlight.errorCode, 'meeting_closed');
    assert.ok(agy.deletedConvs.length >= 1, 'Temp Goldfish conversation must be deleted if room closed mid-spawn');
    assert.ok(sB.id);
  } finally {
    bus.dispose();
    store.close();
  }
});
