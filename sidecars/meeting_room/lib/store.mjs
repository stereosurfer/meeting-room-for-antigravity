/**
 * SQLite WAL persistence store for Antigravity Meeting Room (zero external deps).
 */

import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const ACTIVE_DISPATCH_STATUSES = new Set(['queued_busy', 'queued_waiting', 'sending', 'waiting_reply']);

export class MeetingStore {
  constructor(dbPath) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this._initSchema();
  }

  _initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS meetings (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'directed',
        view_mode TEXT NOT NULL DEFAULT 'timeline',
        status TEXT NOT NULL DEFAULT 'idle',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS seats (
        id TEXT PRIMARY KEY,
        meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
        conv_id TEXT NOT NULL,
        alias TEXT NOT NULL,
        orig_title TEXT NOT NULL DEFAULT '',
        project_id TEXT NOT NULL DEFAULT '',
        position INTEGER NOT NULL,
        auto_wake INTEGER NOT NULL DEFAULT 1,
        is_temp_goldfish INTEGER NOT NULL DEFAULT 0,
        last_seen_msg_seq INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        UNIQUE(meeting_id, conv_id)
      );

      CREATE TABLE IF NOT EXISTS messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
        round_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        sender_kind TEXT NOT NULL,
        sender_conv_id TEXT NOT NULL DEFAULT '',
        sender_label TEXT NOT NULL,
        mode TEXT NOT NULL,
        content TEXT NOT NULL,
        model TEXT NOT NULL DEFAULT '',
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        send_mode TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'done',
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pending_dispatches (
        id TEXT PRIMARY KEY,
        meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
        round_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        seat_id TEXT NOT NULL,
        conv_id TEXT NOT NULL,
        seat_label TEXT NOT NULL,
        prompt TEXT NOT NULL,
        hop INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        send_mode TEXT NOT NULL DEFAULT '',
        base_line_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_seats_meeting_pos ON seats(meeting_id, position);
      CREATE INDEX IF NOT EXISTS idx_messages_meeting_seq ON messages(meeting_id, seq);
      CREATE INDEX IF NOT EXISTS idx_dispatch_meeting_status ON pending_dispatches(meeting_id, status);

      CREATE TABLE IF NOT EXISTS goldfish_registry (
        conv_id TEXT PRIMARY KEY,
        meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
        alias TEXT NOT NULL,
        model TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        deleted_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS minutes (
        id TEXT PRIMARY KEY,
        meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        consensus_json TEXT NOT NULL,
        disagreements_json TEXT NOT NULL,
        open_questions_json TEXT NOT NULL,
        blind_spots_json TEXT NOT NULL,
        action_items_json TEXT NOT NULL DEFAULT '[]',
        markdown TEXT NOT NULL,
        file_path TEXT NOT NULL DEFAULT '',
        generated_by TEXT NOT NULL DEFAULT 'local',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS writebacks (
        id TEXT PRIMARY KEY,
        meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
        minutes_id TEXT NOT NULL DEFAULT '',
        seat_id TEXT NOT NULL,
        conv_id TEXT NOT NULL,
        seat_label TEXT NOT NULL,
        prompt TEXT NOT NULL,
        approved_at INTEGER NOT NULL,
        dispatch_id TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'dispatched'
      );

      CREATE INDEX IF NOT EXISTS idx_goldfish_meeting_created ON goldfish_registry(meeting_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_minutes_meeting_created ON minutes(meeting_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_writebacks_meeting_created ON writebacks(meeting_id, approved_at);
    `);

    const seatCols = new Set(this.db.prepare('PRAGMA table_info(seats)').all().map((c) => c.name));
    if (!seatCols.has('preferred_model')) {
      this.db.exec("ALTER TABLE seats ADD COLUMN preferred_model TEXT NOT NULL DEFAULT ''");
    }
    if (!seatCols.has('role_prompt')) {
      this.db.exec("ALTER TABLE seats ADD COLUMN role_prompt TEXT NOT NULL DEFAULT ''");
    }

    const meetingCols = new Set(this.db.prepare('PRAGMA table_info(meetings)').all().map((c) => c.name));
    if (!meetingCols.has('closed_at')) {
      this.db.exec('ALTER TABLE meetings ADD COLUMN closed_at INTEGER');
    }

    const dispatchCols = new Set(this.db.prepare('PRAGMA table_info(pending_dispatches)').all().map((c) => c.name));
    if (!dispatchCols.has('round_mode')) {
      this.db.exec("ALTER TABLE pending_dispatches ADD COLUMN round_mode TEXT NOT NULL DEFAULT ''");
    }
    if (!dispatchCols.has('read_only')) {
      this.db.exec('ALTER TABLE pending_dispatches ADD COLUMN read_only INTEGER NOT NULL DEFAULT 1');
    }
    if (!dispatchCols.has('reason_code')) {
      this.db.exec("ALTER TABLE pending_dispatches ADD COLUMN reason_code TEXT NOT NULL DEFAULT ''");
    }
    if (!dispatchCols.has('reason_params_json')) {
      this.db.exec("ALTER TABLE pending_dispatches ADD COLUMN reason_params_json TEXT NOT NULL DEFAULT '{}'");
    }
  }

  close() {
    this.db.close();
  }

  listMeetings({ includeClosed = false } = {}) {
    const sql = includeClosed
      ? 'SELECT id, title, mode, view_mode, status, closed_at, created_at, updated_at FROM meetings ORDER BY updated_at DESC'
      : "SELECT id, title, mode, view_mode, status, closed_at, created_at, updated_at FROM meetings WHERE status != 'closed' ORDER BY updated_at DESC";
    return this.db.prepare(sql).all();
  }

  getMeeting(meetingId) {
    if (!meetingId) return null;
    return (
      this.db
        .prepare('SELECT id, title, mode, view_mode, status, closed_at, created_at, updated_at FROM meetings WHERE id = ?')
        .get(meetingId) || null
    );
  }

  createMeeting(title = '專案會議室') {
    const now = Date.now();
    const id = randomUUID();
    const cleanTitle = String(title || '').trim() || '專案會議室';
    this.db
      .prepare(
        `INSERT INTO meetings (id, title, mode, view_mode, status, created_at, updated_at)
         VALUES (?, ?, 'round_robin', 'timeline', 'idle', ?, ?)`,
      )
      .run(id, cleanTitle, now, now);
    return this.getMeeting(id);
  }

  ensureDefaultMeeting(lang = 'zh-Hant') {
    const rows = this.listMeetings();
    if (rows.length > 0) return rows[0];
    return this.createMeeting(/^en/i.test(String(lang || '').trim()) ? 'Meeting Room' : '預設會議室');
  }

  updateMeeting(meetingId, patch = {}) {
    const existing = this.getMeeting(meetingId);
    if (!existing || existing.status === 'closed') return null;
    const validModes = new Set(['directed', 'blind', 'round_robin', 'cross_review']);
    const validViews = new Set(['timeline', 'compare', 'minutes']);
    const validStatuses = new Set(['idle', 'running', 'stopped', 'closed']);

    const title = typeof patch.title === 'string' && patch.title.trim() ? patch.title.trim() : existing.title;
    const mode = validModes.has(patch.mode) ? patch.mode : existing.mode;
    const viewMode = validViews.has(patch.view_mode) ? patch.view_mode : existing.view_mode;
    const status = validStatuses.has(patch.status) ? patch.status : existing.status;
    const now = Date.now();

    this.db
      .prepare('UPDATE meetings SET title = ?, mode = ?, view_mode = ?, status = ?, updated_at = ? WHERE id = ?')
      .run(title, mode, viewMode, status, now, meetingId);
    return this.getMeeting(meetingId);
  }

  closeMeeting(meetingId) {
    const existing = this.getMeeting(meetingId);
    if (!existing) return null;
    const now = Date.now();
    this.db
      .prepare("UPDATE meetings SET status = 'closed', closed_at = ?, updated_at = ? WHERE id = ?")
      .run(now, now, meetingId);
    return this.getMeeting(meetingId);
  }

  deleteMeeting(meetingId) {
    const existing = this.getMeeting(meetingId);
    if (!existing) return false;
    this.db.prepare('DELETE FROM meetings WHERE id = ?').run(meetingId);
    return true;
  }

  _touchMeeting(meetingId) {
    this.db.prepare('UPDATE meetings SET updated_at = ? WHERE id = ?').run(Date.now(), meetingId);
  }

  listSeats(meetingId) {
    return this.db
      .prepare(
        `SELECT id, meeting_id, conv_id, alias, orig_title, project_id, position,
                auto_wake, is_temp_goldfish, preferred_model, role_prompt, last_seen_msg_seq, created_at
         FROM seats WHERE meeting_id = ? ORDER BY position ASC, created_at ASC`,
      )
      .all(meetingId)
      .map((r) => ({
        ...r,
        preferred_model: r.preferred_model || '',
        role_prompt: r.role_prompt || '',
        auto_wake: Boolean(r.auto_wake),
        is_temp_goldfish: Boolean(r.is_temp_goldfish),
      }));
  }

  getSeat(seatId) {
    const r = this.db
      .prepare(
        `SELECT id, meeting_id, conv_id, alias, orig_title, project_id, position,
                auto_wake, is_temp_goldfish, preferred_model, role_prompt, last_seen_msg_seq, created_at
         FROM seats WHERE id = ?`,
      )
      .get(seatId);
    if (!r) return null;
    return {
      ...r,
      preferred_model: r.preferred_model || '',
      role_prompt: r.role_prompt || '',
      auto_wake: Boolean(r.auto_wake),
      is_temp_goldfish: Boolean(r.is_temp_goldfish),
    };
  }

  addSeat(
    meetingId,
    {
      convId,
      alias,
      origTitle = '',
      projectId = '',
      insertAtIndex = null,
      isTempGoldfish = false,
      preferredModel = '',
      rolePrompt = '',
    },
  ) {
    const cleanConvId = String(convId || '').trim();
    if (!cleanConvId) throw new Error('convId is required');
    const meeting = this.getMeeting(meetingId);
    if (!meeting) throw new Error('meeting_not_found');
    if (meeting.status === 'closed') throw new Error('meeting_closed');
    const current = this.listSeats(meetingId);
    const dup = current.find((s) => s.conv_id === cleanConvId);
    if (dup) return { seat: dup, alreadySeated: true };

    const seatId = randomUUID();
    const now = Date.now();
    const cleanAlias = String(alias || '').trim() || String(origTitle || '').trim().slice(0, 24) || `席位 ${current.length + 1}`;
    const targetIdx =
      Number.isInteger(insertAtIndex) && insertAtIndex >= 0 && insertAtIndex <= current.length
        ? insertAtIndex
        : current.length;

    const latestSeqRow = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM messages WHERE meeting_id = ?')
      .get(meetingId);
    const initialLastSeen = Number(latestSeqRow?.max_seq || 0);

    this.db.exec('BEGIN');
    try {
      const orderedIds = current.map((s) => s.id);
      orderedIds.splice(targetIdx, 0, seatId);

      this.db
        .prepare(
          `INSERT INTO seats (
            id, meeting_id, conv_id, alias, orig_title, project_id, position,
            auto_wake, is_temp_goldfish, preferred_model, role_prompt, last_seen_msg_seq, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
        )
        .run(
          seatId,
          meetingId,
          cleanConvId,
          cleanAlias,
          String(origTitle || ''),
          String(projectId || ''),
          targetIdx,
          isTempGoldfish ? 1 : 0,
          String(preferredModel || ''),
          String(rolePrompt || ''),
          initialLastSeen,
          now,
        );

      const updatePos = this.db.prepare('UPDATE seats SET position = ? WHERE id = ? AND meeting_id = ?');
      orderedIds.forEach((id, pos) => updatePos.run(pos, id, meetingId));
      this._touchMeeting(meetingId);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return { seat: this.getSeat(seatId), alreadySeated: false };
  }

  updateSeat(seatId, patch = {}) {
    const existing = this.getSeat(seatId);
    if (!existing) return null;
    const alias = typeof patch.alias === 'string' && patch.alias.trim() ? patch.alias.trim().slice(0, 48) : existing.alias;
    const autoWake = typeof patch.auto_wake === 'boolean' ? (patch.auto_wake ? 1 : 0) : existing.auto_wake ? 1 : 0;
    const preferredModel =
      typeof patch.preferred_model === 'string' ? patch.preferred_model.trim() : existing.preferred_model;
    const rolePrompt = typeof patch.role_prompt === 'string' ? patch.role_prompt : existing.role_prompt;

    if (Number.isInteger(patch.last_seen_msg_seq)) {
      this.db
        .prepare(
          `UPDATE seats
           SET alias = ?, auto_wake = ?, preferred_model = ?, role_prompt = ?,
               last_seen_msg_seq = MAX(last_seen_msg_seq, ?)
           WHERE id = ?`,
        )
        .run(alias, autoWake, preferredModel, rolePrompt, patch.last_seen_msg_seq, seatId);
    } else {
      this.db
        .prepare('UPDATE seats SET alias = ?, auto_wake = ?, preferred_model = ?, role_prompt = ? WHERE id = ?')
        .run(alias, autoWake, preferredModel, rolePrompt, seatId);
    }
    this._touchMeeting(existing.meeting_id);
    return this.getSeat(seatId);
  }

  removeSeat(seatId) {
    const existing = this.getSeat(seatId);
    if (!existing) return false;
    this.db.exec('BEGIN');
    try {
      this.db.prepare('DELETE FROM seats WHERE id = ?').run(seatId);
      const remaining = this.listSeats(existing.meeting_id);
      const upd = this.db.prepare('UPDATE seats SET position = ? WHERE id = ?');
      remaining.forEach((s, idx) => upd.run(idx, s.id));
      this._touchMeeting(existing.meeting_id);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return true;
  }

  reorderSeats(meetingId, orderedSeatIds) {
    const current = this.listSeats(meetingId);
    const currentSet = new Set(current.map((s) => s.id));
    const cleanOrder = (Array.isArray(orderedSeatIds) ? orderedSeatIds : []).filter((id) => currentSet.has(id));
    for (const s of current) {
      if (!cleanOrder.includes(s.id)) cleanOrder.push(s.id);
    }

    this.db.exec('BEGIN');
    try {
      const upd = this.db.prepare('UPDATE seats SET position = ? WHERE id = ? AND meeting_id = ?');
      cleanOrder.forEach((id, pos) => upd.run(pos, id, meetingId));
      this._touchMeeting(meetingId);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return this.listSeats(meetingId);
  }

  appendMessage(entry) {
    const now = Date.now();
    const res = this.db
      .prepare(
        `INSERT INTO messages (
          meeting_id, round_id, turn_id, sender_kind, sender_conv_id, sender_label,
          mode, content, model, input_tokens, output_tokens, cache_read_tokens,
          send_mode, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.meeting_id,
        entry.round_id || '',
        entry.turn_id || '',
        entry.sender_kind || 'seat',
        entry.sender_conv_id || '',
        entry.sender_label || '',
        entry.mode || 'directed',
        entry.content || '',
        entry.model || '',
        Number(entry.input_tokens || 0),
        Number(entry.output_tokens || 0),
        Number(entry.cache_read_tokens || 0),
        entry.send_mode || '',
        entry.status || 'done',
        entry.created_at || now,
      );
    this._touchMeeting(entry.meeting_id);
    return this.db.prepare('SELECT * FROM messages WHERE seq = ?').get(Number(res.lastInsertRowid));
  }

  listMessages(meetingId, { limit = 200 } = {}) {
    const rows = this.db
      .prepare('SELECT * FROM messages WHERE meeting_id = ? ORDER BY seq DESC LIMIT ?')
      .all(meetingId, Math.max(1, Number(limit) || 200));
    return rows.reverse();
  }

  getDeltaMessages(meetingId, afterSeq = 0, excludeConvId = '', maxSeq = null) {
    if (Number.isInteger(maxSeq) && maxSeq > 0) {
      return this.db
        .prepare(
          `SELECT * FROM messages
           WHERE meeting_id = ? AND seq > ? AND seq <= ? AND sender_conv_id != ?
           ORDER BY seq ASC`,
        )
        .all(meetingId, Number(afterSeq || 0), maxSeq, excludeConvId || '');
    }
    return this.db
      .prepare(
        `SELECT * FROM messages
         WHERE meeting_id = ? AND seq > ? AND sender_conv_id != ?
         ORDER BY seq ASC`,
      )
      .all(meetingId, Number(afterSeq || 0), excludeConvId || '');
  }

  getLatestPeerMessages(meetingId, excludeConvId = '') {
    const rows = this.db
      .prepare(
        `SELECT * FROM messages
         WHERE meeting_id = ? AND sender_kind = 'seat' AND sender_conv_id != '' AND sender_conv_id != ?
         ORDER BY seq ASC`,
      )
      .all(meetingId, excludeConvId || '');
    const byConv = new Map();
    for (const r of rows) {
      if (String(r.content || '').trim()) {
        byConv.set(r.sender_conv_id, r);
      }
    }
    return [...byConv.values()].sort((a, b) => a.seq - b.seq);
  }

  getLatestMessageSeq(meetingId) {
    const row = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM messages WHERE meeting_id = ?')
      .get(meetingId);
    return Number(row?.max_seq || 0);
  }

  createDispatch(item) {
    const now = Date.now();
    const id = item.id || randomUUID();
    const readOnlyVal = item.read_only === false || item.read_only === 0 ? 0 : 1;
    const reasonParamsJson =
      typeof item.reason_params_json === 'string'
        ? item.reason_params_json
        : JSON.stringify(item.reason_params && typeof item.reason_params === 'object' ? item.reason_params : {});
    this.db
      .prepare(
        `INSERT INTO pending_dispatches (
          id, meeting_id, round_id, turn_id, seat_id, conv_id, seat_label,
          prompt, hop, status, reason, send_mode, base_line_count,
          round_mode, read_only, reason_code, reason_params_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        item.meeting_id,
        item.round_id,
        item.turn_id,
        item.seat_id,
        item.conv_id,
        item.seat_label,
        item.prompt || '',
        Number(item.hop || 1),
        item.status || 'queued_waiting',
        item.reason || '',
        item.send_mode || '',
        Number(item.base_line_count || 0),
        String(item.round_mode || ''),
        readOnlyVal,
        String(item.reason_code || ''),
        reasonParamsJson,
        now,
        now,
      );
    return this.getDispatch(id);
  }

  getDispatch(dispatchId) {
    return this.db.prepare('SELECT * FROM pending_dispatches WHERE id = ?').get(dispatchId) || null;
  }

  updateDispatch(dispatchId, patch = {}) {
    const existing = this.getDispatch(dispatchId);
    if (!existing) return null;
    const status = patch.status !== undefined ? patch.status : existing.status;
    const reason = patch.reason !== undefined ? patch.reason : existing.reason;
    const sendMode = patch.send_mode !== undefined ? patch.send_mode : existing.send_mode;
    const prompt = patch.prompt !== undefined ? patch.prompt : existing.prompt;
    const baseLineCount =
      patch.base_line_count !== undefined ? Number(patch.base_line_count) : existing.base_line_count;
    const roundMode = patch.round_mode !== undefined ? String(patch.round_mode || '') : existing.round_mode || '';
    const readOnlyVal =
      patch.read_only !== undefined
        ? patch.read_only === false || patch.read_only === 0
          ? 0
          : 1
        : existing.read_only ?? 1;
    const reasonCode =
      patch.reason_code !== undefined ? String(patch.reason_code || '') : existing.reason_code || '';
    const reasonParamsJson =
      patch.reason_params !== undefined
        ? JSON.stringify(patch.reason_params && typeof patch.reason_params === 'object' ? patch.reason_params : {})
        : patch.reason_params_json !== undefined
          ? String(patch.reason_params_json || '{}')
          : existing.reason_params_json || '{}';
    const now = Date.now();

    this.db
      .prepare(
        `UPDATE pending_dispatches
         SET status = ?, reason = ?, send_mode = ?, prompt = ?, base_line_count = ?,
             round_mode = ?, read_only = ?, reason_code = ?, reason_params_json = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        status,
        reason,
        sendMode,
        prompt,
        baseLineCount,
        roundMode,
        readOnlyVal,
        reasonCode,
        reasonParamsJson,
        now,
        dispatchId,
      );
    this._touchMeeting(existing.meeting_id);
    return this.getDispatch(dispatchId);
  }

  listDispatches(meetingId, { limit = 60 } = {}) {
    const rows = this.db
      .prepare('SELECT * FROM pending_dispatches WHERE meeting_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(meetingId, Math.max(1, limit));
    return rows.reverse();
  }

  listDispatchesForRound(meetingId, roundId) {
    return this.db
      .prepare(
        `SELECT * FROM pending_dispatches
         WHERE meeting_id = ? AND round_id = ?
         ORDER BY hop ASC, created_at ASC`,
      )
      .all(meetingId, roundId);
  }

  listActiveDispatches(meetingId) {
    const rows = this.db
      .prepare('SELECT * FROM pending_dispatches WHERE meeting_id = ? ORDER BY created_at ASC')
      .all(meetingId);
    return rows.filter((r) => ACTIVE_DISPATCH_STATUSES.has(r.status));
  }

  listAllActiveDispatches() {
    const rows = this.db.prepare('SELECT * FROM pending_dispatches ORDER BY created_at ASC').all();
    return rows.filter((r) => ACTIVE_DISPATCH_STATUSES.has(r.status));
  }

  stopAllDispatches(meetingId, reason = '使用者點擊急停', reasonCode = 'user_stop') {
    const active = this.listActiveDispatches(meetingId);
    const now = Date.now();
    this.db.exec('BEGIN');
    try {
      this.db
        .prepare(
          `UPDATE pending_dispatches
           SET status = 'stopped', reason = ?, reason_code = ?, reason_params_json = '{}', updated_at = ?
           WHERE meeting_id = ? AND status IN ('queued_busy', 'queued_waiting', 'sending', 'waiting_reply')`,
        )
        .run(reason, String(reasonCode || 'user_stop'), now, meetingId);
      this.db
        .prepare("UPDATE meetings SET status = 'stopped', updated_at = ? WHERE id = ? AND status != 'closed'")
        .run(now, meetingId);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return active;
  }

  recoverOrphanedDispatches({
    queuedReason = 'Sidecar 重啟，已中止尚未送出的排隊任務',
    inFlightReason = 'Sidecar 於訊息送出後重啟，請先查看原對話確認是否已執行',
  } = {}) {
    const active = this.listAllActiveDispatches();
    const runningMeetings = this.db.prepare("SELECT id FROM meetings WHERE status = 'running'").all();
    if (active.length === 0 && runningMeetings.length === 0) {
      return { recoveredDispatches: 0, recoveredQueued: 0, recoveredInFlight: 0, resetMeetings: 0 };
    }
    const now = Date.now();
    this.db.exec('BEGIN');
    try {
      const queuedRes = this.db
        .prepare(
          `UPDATE pending_dispatches
           SET status = 'stopped', reason = ?, reason_code = 'sidecar_restarted', reason_params_json = '{}', updated_at = ?
           WHERE status IN ('queued_busy', 'queued_waiting')`,
        )
        .run(queuedReason, now);
      const sentRes = this.db
        .prepare(
          `UPDATE pending_dispatches
           SET status = 'error', reason = ?, reason_code = 'sidecar_restarted_after_send', reason_params_json = '{}', updated_at = ?
           WHERE status IN ('sending', 'waiting_reply')`,
        )
        .run(inFlightReason, now);
      const mtgRes = this.db
        .prepare("UPDATE meetings SET status = 'idle', updated_at = ? WHERE status = 'running'")
        .run(now);
      this.db.exec('COMMIT');
      const recoveredQueued = Number(queuedRes.changes || 0);
      const recoveredInFlight = Number(sentRes.changes || 0);
      return {
        recoveredDispatches: recoveredQueued + recoveredInFlight,
        recoveredQueued,
        recoveredInFlight,
        resetMeetings: Number(mtgRes.changes || 0),
      };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  countRecentDispatchesForSeat(seatId, windowMs = 3_600_000) {
    const cutoff = Date.now() - windowMs;
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM pending_dispatches
         WHERE seat_id = ? AND created_at >= ? AND status IN ('sending', 'waiting_reply', 'done')`,
      )
      .get(seatId, cutoff);
    return Number(row?.cnt || 0);
  }

  getLastDispatchTimeForSeat(seatId) {
    const row = this.db
      .prepare(
        `SELECT MAX(updated_at) AS last_at FROM pending_dispatches
         WHERE seat_id = ? AND status IN ('sending', 'waiting_reply', 'done')`,
      )
      .get(seatId);
    return Number(row?.last_at || 0);
  }

  registerGoldfish({ convId, meetingId, alias, model = '', title = '' }) {
    const cleanConvId = String(convId || '').trim();
    if (!cleanConvId) throw new Error('convId is required for goldfish registry');
    const now = Date.now();
    this.db
      .prepare(
        `INSERT OR REPLACE INTO goldfish_registry (
          conv_id, meeting_id, alias, model, title, created_at, deleted_at
        ) VALUES (?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(cleanConvId, meetingId, String(alias || '金魚紅隊'), String(model || ''), String(title || ''), now);
    this._touchMeeting(meetingId);
    return this.db.prepare('SELECT * FROM goldfish_registry WHERE conv_id = ?').get(cleanConvId);
  }

  listActiveGoldfish(meetingId) {
    return this.db
      .prepare(
        `SELECT * FROM goldfish_registry
         WHERE meeting_id = ? AND deleted_at IS NULL
         ORDER BY created_at ASC`,
      )
      .all(meetingId);
  }

  isWhitelistedGoldfish(meetingId, convId) {
    const cleanConvId = String(convId || '').trim();
    if (!cleanConvId) return false;
    const regRow = this.db
      .prepare(
        `SELECT conv_id FROM goldfish_registry
         WHERE meeting_id = ? AND conv_id = ? AND deleted_at IS NULL`,
      )
      .get(meetingId, cleanConvId);
    if (!regRow) return false;

    const nonGoldfishSeat = this.db
      .prepare('SELECT id FROM seats WHERE conv_id = ? AND is_temp_goldfish = 0 LIMIT 1')
      .get(cleanConvId);
    return !nonGoldfishSeat;
  }

  markGoldfishDeleted(convId) {
    const cleanConvId = String(convId || '').trim();
    if (!cleanConvId) return false;
    const now = Date.now();
    this.db.exec('BEGIN');
    try {
      const affectedMeetings = this.db
        .prepare('SELECT DISTINCT meeting_id FROM seats WHERE conv_id = ? AND is_temp_goldfish = 1')
        .all(cleanConvId)
        .map((r) => r.meeting_id);
      const regRow = this.db
        .prepare('SELECT meeting_id FROM goldfish_registry WHERE conv_id = ?')
        .get(cleanConvId);
      if (regRow && !affectedMeetings.includes(regRow.meeting_id)) {
        affectedMeetings.push(regRow.meeting_id);
      }

      this.db.prepare('UPDATE goldfish_registry SET deleted_at = ? WHERE conv_id = ?').run(now, cleanConvId);
      this.db.prepare('DELETE FROM seats WHERE conv_id = ? AND is_temp_goldfish = 1').run(cleanConvId);

      const upd = this.db.prepare('UPDATE seats SET position = ? WHERE id = ?');
      for (const mId of affectedMeetings) {
        const remaining = this.listSeats(mId);
        remaining.forEach((s, idx) => upd.run(idx, s.id));
        this._touchMeeting(mId);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return true;
  }

  _hydrateMinutesRow(row) {
    if (!row) return null;
    const parseArr = (txt) => {
      try {
        const parsed = JSON.parse(txt);
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    };
    return {
      id: row.id,
      meeting_id: row.meeting_id,
      title: row.title,
      consensus: parseArr(row.consensus_json),
      disagreements: parseArr(row.disagreements_json),
      open_questions: parseArr(row.open_questions_json),
      blind_spots: parseArr(row.blind_spots_json),
      action_items: parseArr(row.action_items_json),
      markdown: row.markdown,
      file_path: row.file_path || '',
      generated_by: row.generated_by || 'local',
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  saveMinutes(entry) {
    const now = Date.now();
    const existing = entry.id ? this.getMinutes(entry.id) : null;
    if (existing && existing.meeting_id !== entry.meeting_id) {
      throw new Error('minutes_room_mismatch');
    }
    const id = existing ? existing.id : entry.id || randomUUID();
    const createdAt = existing ? existing.created_at : entry.created_at || now;

    this.db
      .prepare(
        `INSERT OR REPLACE INTO minutes (
          id, meeting_id, title, consensus_json, disagreements_json,
          open_questions_json, blind_spots_json, action_items_json,
          markdown, file_path, generated_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        entry.meeting_id,
        String(entry.title || '會議紀要'),
        JSON.stringify(Array.isArray(entry.consensus) ? entry.consensus : []),
        JSON.stringify(Array.isArray(entry.disagreements) ? entry.disagreements : []),
        JSON.stringify(Array.isArray(entry.open_questions) ? entry.open_questions : []),
        JSON.stringify(Array.isArray(entry.blind_spots) ? entry.blind_spots : []),
        JSON.stringify(Array.isArray(entry.action_items) ? entry.action_items : []),
        String(entry.markdown || ''),
        String(entry.file_path ?? existing?.file_path ?? ''),
        String(entry.generated_by ?? existing?.generated_by ?? 'local'),
        createdAt,
        now,
      );
    this._touchMeeting(entry.meeting_id);
    return this.getMinutes(id);
  }

  getMinutes(minutesId) {
    if (!minutesId) return null;
    const row = this.db.prepare('SELECT * FROM minutes WHERE id = ?').get(minutesId);
    return this._hydrateMinutesRow(row);
  }

  listMinutes(meetingId, { limit = 20 } = {}) {
    return this.db
      .prepare('SELECT * FROM minutes WHERE meeting_id = ? ORDER BY updated_at DESC LIMIT ?')
      .all(meetingId, Math.max(1, Number(limit) || 20))
      .map((r) => this._hydrateMinutesRow(r));
  }

  createWriteback(entry) {
    const id = entry.id || randomUUID();
    const now = entry.approved_at || Date.now();
    this.db
      .prepare(
        `INSERT INTO writebacks (
          id, meeting_id, minutes_id, seat_id, conv_id, seat_label, prompt, approved_at, dispatch_id, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        entry.meeting_id,
        String(entry.minutes_id || ''),
        entry.seat_id,
        entry.conv_id,
        entry.seat_label,
        entry.prompt,
        now,
        String(entry.dispatch_id || ''),
        String(entry.status || 'dispatched'),
      );
    this._touchMeeting(entry.meeting_id);
    return this.db.prepare('SELECT * FROM writebacks WHERE id = ?').get(id);
  }

  listWritebacks(meetingId, { limit = 30 } = {}) {
    return this.db
      .prepare('SELECT * FROM writebacks WHERE meeting_id = ? ORDER BY approved_at DESC LIMIT ?')
      .all(meetingId, Math.max(1, Number(limit) || 30));
  }

  computeStateVersion(meetingId) {
    const meetingsSummary = this.listMeetings().map((row) => [row.id, row.title, row.status, row.updated_at]);
    const m = this.getMeeting(meetingId);
    const seats = this.listSeats(meetingId);
    const msgAgg = this.db
      .prepare('SELECT COUNT(*) AS cnt, COALESCE(MAX(seq), 0) AS max_seq FROM messages WHERE meeting_id = ?')
      .get(meetingId);
    const dispRows = this.db
      .prepare('SELECT id, status, updated_at FROM pending_dispatches WHERE meeting_id = ? ORDER BY updated_at DESC LIMIT 20')
      .all(meetingId);
    const activeGoldfish = this.listActiveGoldfish(meetingId).map((g) => g.conv_id);
    const minAgg = this.db
      .prepare('SELECT COUNT(*) AS cnt, COALESCE(MAX(updated_at), 0) AS max_upd FROM minutes WHERE meeting_id = ?')
      .get(meetingId);
    const wbAgg = this.db
      .prepare('SELECT COUNT(*) AS cnt, COALESCE(MAX(approved_at), 0) AS max_app FROM writebacks WHERE meeting_id = ?')
      .get(meetingId);
    const payload = JSON.stringify({
      meetingsSummary,
      m,
      seats: seats.map((s) => [s.id, s.position, s.alias, s.auto_wake, s.is_temp_goldfish, s.preferred_model, s.last_seen_msg_seq]),
      msgAgg,
      dispRows,
      activeGoldfish,
      minAgg,
      wbAgg,
    });
    return createHash('sha256').update(payload).digest('hex').slice(0, 24);
  }
}
