/**
 * Official Antigravity Desktop integration client:
 * - ConversationService Connect HTTP (ListConversations, GetConversation)
 * - agentapi CLI (send-message --as-user with automatic standard fallback)
 * - Local transcript.jsonl / transcript_full.jsonl incremental readers
 */

import { execFile } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { GUARDRAILS } from './config.mjs';

const execFileAsync = promisify(execFile);

export class AgyClient {
  constructor(config) {
    this.config = config;
    this.projectNameCache = new Map();
    this.projectsFetchedAt = 0;
  }

  async resolveProjectNames(conversations) {
    const missing = new Map(); // projectId -> sample convId
    for (const c of conversations || []) {
      const pid = String(c?.projectId || '').trim();
      if (!pid || this.projectNameCache.has(pid) || missing.has(pid)) continue;
      if (c?.id) missing.set(pid, c.id);
    }
    if (missing.size === 0) return;

    const { lsAddress, csrfToken } = this.config || {};
    if (lsAddress && Date.now() - this.projectsFetchedAt > 15_000) {
      this.projectsFetchedAt = Date.now();
      try {
        const res = await fetch(
          `http://${lsAddress}/exa.language_server_pb.LanguageServerService/ListProjects`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Connect-Protocol-Version': '1',
              'x-codeium-csrf-token': csrfToken || '',
              'x-antigravity-csrf-token': csrfToken || '',
            },
            body: '{}',
            signal: AbortSignal.timeout(2000),
          },
        );
        if (res.ok) {
          const parsed = await res.json();
          const list = Array.isArray(parsed?.projects) ? parsed.projects : [];
          for (const p of list) {
            const pid = String(p?.id || p?.projectId || '').trim();
            const rawName = String(
              p?.name ||
                p?.title ||
                basename(String(p?.workspacePath || p?.rootPath || p?.workspaceDir || '')) ||
                '',
            ).trim();
            if (pid && rawName) {
              this.projectNameCache.set(pid, rawName);
              missing.delete(pid);
            }
          }
        }
      } catch {
        // Ignore if ListProjects RPC schema differs or is unavailable; fallback to metadata
      }
    }

    let lookups = 0;
    for (const [pid, convId] of missing.entries()) {
      if (lookups >= 8) {
        this.projectNameCache.set(pid, '');
        continue;
      }
      lookups += 1;
      try {
        const meta = await this.getConversationMetadata(convId);
        const wsName = meta?.ok && meta.primaryWorkspace ? basename(meta.primaryWorkspace) : '';
        this.projectNameCache.set(pid, wsName);
      } catch {
        this.projectNameCache.set(pid, '');
      }
    }
  }

  async callConversationService(method, payload = {}) {
    const { lsAddress, csrfToken } = this.config;
    if (!lsAddress) {
      return { status: -1, ok: false, body: { error: 'ANTIGRAVITY_LS_ADDRESS is not set' } };
    }
    const url = `http://${lsAddress}/product.v1.ConversationService/${method}`;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': csrfToken,
        },
        body: JSON.stringify(payload),
      });
      const text = await res.text();
      let parsed = text;
      try {
        parsed = JSON.parse(text);
      } catch {
        // keep text
      }
      return { status: res.status, ok: res.ok, body: parsed };
    } catch (err) {
      return { status: -1, ok: false, body: { error: String(err?.message || err) } };
    }
  }

  _transcriptPath(convId, full = false) {
    const file = full ? 'transcript_full.jsonl' : 'transcript.jsonl';
    return join(this.config.appDataDir, 'brain', convId, '.system_generated', 'logs', file);
  }

  /**
   * Fast tail read (last 24 KB) of transcript.jsonl to estimate context usage without parsing whole logs.
   */
  readTailContextHealth(convId) {
    const path = this._transcriptPath(convId, false);
    if (!existsSync(path)) {
      return { contextTokens: 0, cap: GUARDRAILS.DEFAULT_CONTEXT_SOFT_CAP, ratio: 0, model: '', health: 'unknown' };
    }
    let tailText = '';
    try {
      const st = statSync(path);
      const bytesToRead = Math.min(st.size, 24 * 1024);
      if (bytesToRead === 0) {
        return { contextTokens: 0, cap: GUARDRAILS.DEFAULT_CONTEXT_SOFT_CAP, ratio: 0, model: '', health: 'unknown' };
      }
      const fd = openSync(path, 'r');
      try {
        const buf = Buffer.allocUnsafe(bytesToRead);
        readSync(fd, buf, 0, bytesToRead, st.size - bytesToRead);
        tailText = buf.toString('utf8');
      } finally {
        closeSync(fd);
      }
    } catch {
      return { contextTokens: 0, cap: GUARDRAILS.DEFAULT_CONTEXT_SOFT_CAP, ratio: 0, model: '', health: 'unknown' };
    }

    const lines = tailText.split('\n').filter((l) => l.trim().length > 0);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const entry = JSON.parse(lines[i]);
        if (entry?.type === 'PLANNER_RESPONSE' || typeof entry?.input_tokens === 'number') {
          const inputTokens = Number(entry.input_tokens || 0);
          const cacheRead = Number(entry.cache_read_tokens || 0);
          const contextTokens = inputTokens + cacheRead;
          const cap = GUARDRAILS.DEFAULT_CONTEXT_SOFT_CAP;
          const ratio = cap > 0 ? Number((contextTokens / cap).toFixed(3)) : 0;
          let health = 'ok';
          if (ratio >= 0.85) health = 'high';
          else if (ratio >= 0.65) health = 'warn';
          return {
            contextTokens,
            cap,
            ratio,
            model: String(entry.model || ''),
            health,
          };
        }
      } catch {
        // skip partial first line from tail slice
      }
    }
    return { contextTokens: 0, cap: GUARDRAILS.DEFAULT_CONTEXT_SOFT_CAP, ratio: 0, model: '', health: 'unknown' };
  }

  async listConversations({ pageSize = 50, includeArchived = false } = {}) {
    const res = await this.callConversationService('ListConversations', { pageSize, includeArchived });
    if (!res.ok || !Array.isArray(res.body?.conversations)) {
      return {
        ok: false,
        httpStatus: res.status,
        error: res.body?.message || res.body?.error || `HTTP ${res.status}`,
        conversations: [],
      };
    }

    const rawConversations = res.body.conversations.map((c) => {
      const id = c?.id || '';
      return {
        id,
        title: c?.annotations?.title || '',
        summary: c?.state?.summary || '',
        runState: c?.state?.runState || 'RUN_STATE_IDLE',
        projectId: c?.metadata?.projectId || '',
        updateTime: c?.state?.updateTime || '',
        contextHealth: this.readTailContextHealth(id),
      };
    });

    await this.resolveProjectNames(rawConversations);

    const projectCounts = new Map();
    const conversations = rawConversations.map((c) => {
      const pid = c.projectId || '';
      const projectName = pid ? this.projectNameCache.get(pid) || `Project ${pid.slice(0, 6)}` : '';
      const key = pid || '__none__';
      const entry = projectCounts.get(key) || { id: key, name: projectName, count: 0 };
      entry.count += 1;
      projectCounts.set(key, entry);
      return { ...c, projectName };
    });

    const projects = [...projectCounts.values()].sort(
      (a, b) => b.count - a.count || a.name.localeCompare(b.name, 'zh-Hant'),
    );

    return { ok: true, httpStatus: res.status, conversations, projects };
  }

  async getConversationState(convId) {
    const res = await this.callConversationService('GetConversation', { conversationId: convId });
    if (!res.ok || !res.body || typeof res.body !== 'object') {
      return {
        ok: false,
        httpStatus: res.status,
        runState: 'UNKNOWN',
        error: res.body?.message || res.body?.error || `HTTP ${res.status}`,
      };
    }
    const conv = res.body.conversation || res.body;
    return {
      ok: true,
      httpStatus: res.status,
      id: conv?.id || convId,
      title: conv?.annotations?.title || '',
      summary: conv?.state?.summary || '',
      projectId: conv?.metadata?.projectId || '',
      runState: conv?.state?.runState || 'RUN_STATE_IDLE',
      updateTime: conv?.state?.updateTime || '',
    };
  }

  async createConversation({ projectId = '', title = '', model = 'pro', tags = [], prompt = null } = {}) {
    const payload = {
      model: model || 'pro',
      tags: Array.isArray(tags) ? tags : [],
    };
    if (projectId) payload.projectId = projectId;
    if (title) payload.title = title;
    if (typeof prompt === 'string' && prompt.trim()) {
      payload.prompt = [{ text: prompt.trim() }];
    }

    const res = await this.callConversationService('CreateConversation', payload);
    const conv = res.body?.conversation || res.body;
    const convId = conv?.id || '';
    return {
      ok: Boolean(res.ok && convId),
      httpStatus: res.status,
      convId,
      conversation: conv || null,
      error: res.ok ? '' : res.body?.message || res.body?.error || `HTTP ${res.status}`,
    };
  }

  async deleteConversation(convId) {
    const res = await this.callConversationService('DeleteConversation', { conversationId: convId });
    return {
      ok: res.ok,
      httpStatus: res.status,
      body: res.body,
      error: res.ok ? '' : res.body?.message || res.body?.error || `HTTP ${res.status}`,
    };
  }

  async getConversationMetadata(convId) {
    const res = await this._execAgentApi(['get-conversation-metadata', convId]);
    if (res.rc !== 0 || !res.stdout) {
      return { ok: false, workspacePaths: [], primaryWorkspace: '', error: res.stderr || `rc=${res.rc}` };
    }
    try {
      const parsed = JSON.parse(res.stdout);
      const workspaces = parsed?.response?.conversationMetadata?.metadata?.workspaces || [];
      const workspacePaths = [];
      for (const w of workspaces) {
        const uri = w?.workspaceFolderAbsoluteUri || '';
        if (!uri.startsWith('file://')) continue;
        try {
          const p = fileURLToPath(uri);
          if (existsSync(p)) workspacePaths.push(p);
        } catch {
          // skip invalid URI
        }
      }
      return {
        ok: true,
        workspacePaths,
        primaryWorkspace: workspacePaths[0] || '',
      };
    } catch (err) {
      return { ok: false, workspacePaths: [], primaryWorkspace: '', error: String(err?.message || err) };
    }
  }

  readTranscriptLines(convId, full = false) {
    const path = this._transcriptPath(convId, full);
    if (!existsSync(path)) return [];
    const raw = readFileSync(path, 'utf8');
    const out = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(line));
      } catch {
        // ignore malformed line
      }
    }
    return out;
  }

  /**
   * Matches the assistant reply corresponding to [MR-TURN:<turnId>] in transcript_full.jsonl (preferred) or transcript.jsonl.
   * Only captures a reply when runState === 'RUN_STATE_IDLE' or when a subsequent USER_INPUT / SYSTEM_MESSAGE boundary closed the turn.
   */
  findTurnReply(convId, turnId, baseLineCount = 0, runState = '') {
    const marker = `[MR-TURN:${turnId}]`;
    const isConfirmedIdle = runState === 'RUN_STATE_IDLE';

    const findFrom = (lines) => {
      const startScan = Math.max(0, Number(baseLineCount || 0) - 2);
      let markerIdx = -1;
      for (let i = startScan; i < lines.length; i += 1) {
        const content = typeof lines[i]?.content === 'string' ? lines[i].content : '';
        if (content.includes(marker)) {
          markerIdx = i;
          break;
        }
      }
      if (markerIdx !== -1) {
        let lastDoneReply = null;
        let turnEndedByNextBoundary = false;
        for (let j = markerIdx + 1; j < lines.length; j += 1) {
          const item = lines[j];
          if (item?.type === 'USER_INPUT' || item?.type === 'SYSTEM_MESSAGE') {
            turnEndedByNextBoundary = true;
            break;
          }
          if (item?.type === 'ERROR_MESSAGE') {
            return {
              found: true,
              isError: true,
              errorCode: 'turn_error',
              error: item.content || '',
            };
          }
          if (
            item?.type === 'PLANNER_RESPONSE' &&
            item?.status === 'DONE' &&
            typeof item?.content === 'string' &&
            item.content.trim()
          ) {
            lastDoneReply = {
              found: true,
              matchedBy: 'turn_marker',
              content: item.content,
              model: item.model || '',
              inputTokens: Number(item.input_tokens || 0),
              outputTokens: Number(item.output_tokens || 0),
              cacheReadTokens: Number(item.cache_read_tokens || 0),
            };
          }
        }
        if (lastDoneReply && (isConfirmedIdle || turnEndedByNextBoundary)) {
          return lastDoneReply;
        }
      }
      return null;
    };

    // Prefer untruncated transcript_full.jsonl first
    const fullLines = this.readTranscriptLines(convId, true);
    const hitFull = findFrom(fullLines);
    if (hitFull) return hitFull;

    const compactLines = this.readTranscriptLines(convId, false);
    const hitCompact = findFrom(compactLines);
    if (hitCompact) return hitCompact;

    // Fallback when conversation returned IDLE and produced new PLANNER_RESPONSE after baseLineCount
    // Scan only the latest USER_INPUT segment and ignore replies triggered after SYSTEM_MESSAGE.
    if (runState === 'RUN_STATE_IDLE') {
      const scanTail = (lines) => {
        if (lines.length <= baseLineCount) return null;
        let lastUserIdx = -1;
        for (let k = lines.length - 1; k >= baseLineCount; k -= 1) {
          if (lines[k]?.type === 'USER_INPUT') {
            lastUserIdx = k;
            break;
          }
        }
        if (lastUserIdx === -1) return null;
        let lastDone = null;
        for (let j = lastUserIdx + 1; j < lines.length; j += 1) {
          const item = lines[j];
          if (item?.type === 'USER_INPUT' || item?.type === 'SYSTEM_MESSAGE') break;
          if (item?.type === 'ERROR_MESSAGE') {
            return {
              found: true,
              isError: true,
              errorCode: 'turn_error',
              error: item.content || '',
            };
          }
          if (item?.type === 'PLANNER_RESPONSE' && item?.status === 'DONE' && typeof item?.content === 'string' && item.content.trim()) {
            lastDone = {
              found: true,
              matchedBy: 'idle_tail_fallback',
              content: item.content,
              model: item.model || '',
              inputTokens: Number(item.input_tokens || 0),
              outputTokens: Number(item.output_tokens || 0),
              cacheReadTokens: Number(item.cache_read_tokens || 0),
            };
          }
        }
        return lastDone;
      };
      const tailFull = scanTail(fullLines);
      if (tailFull) return tailFull;
      const tailCompact = scanTail(compactLines);
      if (tailCompact) return tailCompact;
    }

    return { found: false };
  }

  _resolveAgentApiBin() {
    if (this.config.agentApiFallbackBin && existsSync(this.config.agentApiFallbackBin)) {
      return this.config.agentApiFallbackBin;
    }
    return 'agentapi';
  }

  async _execAgentApi(args) {
    const bin = this._resolveAgentApiBin();
    try {
      const { stdout, stderr } = await execFileAsync(bin, args, {
        timeout: 25_000,
        encoding: 'utf8',
      });
      return { rc: 0, stdout: (stdout || '').trim(), stderr: (stderr || '').trim() };
    } catch (err) {
      return {
        rc: typeof err?.code === 'number' ? err.code : 1,
        stdout: String(err?.stdout || '').trim(),
        stderr: String(err?.stderr || err?.message || '').trim(),
      };
    }
  }

  async sendToConversation(convId, content, { preferAsUser = true, model = '', title = '會議室訊息' } = {}) {
    const cleanModel = String(model || '').trim();
    if (preferAsUser) {
      let modelFallbackReason = '';
      if (cleanModel) {
        const resWithModel = await this._execAgentApi([
          'send-message',
          '--as-user',
          `--model=${cleanModel}`,
          convId,
          content,
        ]);
        if (resWithModel.rc === 0) {
          return { ok: true, usedMode: `as-user:${cleanModel}`, fallbackReason: '', ...resWithModel };
        }
        modelFallbackReason = resWithModel.stderr || resWithModel.stdout || `rc=${resWithModel.rc}`;
      }

      const res = await this._execAgentApi(['send-message', '--as-user', convId, content]);
      if (res.rc === 0) {
        return { ok: true, usedMode: 'as-user', fallbackReason: modelFallbackReason, ...res };
      }
      const fb = await this._execAgentApi(['send-message', `--title=${title}`, convId, content]);
      return {
        ok: fb.rc === 0,
        usedMode: fb.rc === 0 ? 'system-fallback' : 'failed',
        fallbackReason: res.stderr || res.stdout || modelFallbackReason || `rc=${res.rc}`,
        ...fb,
      };
    }

    const res = await this._execAgentApi(['send-message', `--title=${title}`, convId, content]);
    return {
      ok: res.rc === 0,
      usedMode: res.rc === 0 ? 'system' : 'failed',
      fallbackReason: '',
      ...res,
    };
  }
}
