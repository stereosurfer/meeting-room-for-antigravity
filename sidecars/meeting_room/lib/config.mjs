/**
 * Centralized runtime configuration and guardrail constants for Meeting Room Sidecar.
 * All defaults live here; never hardcode ports or credential values elsewhere.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';

export const GUARDRAILS = Object.freeze({
  MAX_AUTO_HOPS: 2,
  AUTO_COOLDOWN_MS: 90_000,
  AUTO_MAX_PER_HOUR: 12,
  MAX_CONTEXT_DELTA_CHARS: 12000,
  DEFAULT_CONTEXT_SOFT_CAP: 256_000,
  TURN_POLL_INTERVAL_MS: 1200,
  BUSY_RECHECK_INTERVAL_MS: 2000,
  TURN_TIMEOUT_MS: 180_000,
  MINUTES_AI_TIMEOUT_MS: 90_000,
});

export function normalizeLang(lang) {
  return /^en/i.test(String(lang || '').trim()) ? 'en' : 'zh-Hant';
}

export const GOLDFISH_MODEL_PRESETS = Object.freeze([
  {
    id: 'claude-sonnet-5-5-high',
    label: 'Claude Sonnet 5.5',
    desc: '異模型紅隊（推薦與 Gemini 交叉挑刺）',
    descEn: 'Cross-family red-team model (recommended paired with Gemini)',
  },
  {
    id: 'claude-opus-5-5-medium',
    label: 'Claude Opus 5.5',
    desc: '深度架構與風險審查',
    descEn: 'Deep architecture & risk review',
  },
  {
    id: 'pro',
    label: 'Gemini Pro',
    desc: '高階推理紅隊',
    descEn: 'High-reasoning red-team critique',
  },
  {
    id: 'flash',
    label: 'Gemini Flash',
    desc: '快速輕量挑刺',
    descEn: 'Fast lightweight critique',
  },
]);

export const DEFAULT_GOLDFISH_ROLE_PROMPT =
  '你是零歷史第三方金魚紅隊，沒有既有對話包袱。請專注揭露隱含假設、盲點、邊界條件與反例，禁止空泛附和。';

export const DEFAULT_GOLDFISH_ROLE_PROMPT_EN =
  'You are a zero-history third-party Goldfish red-team reviewer with no prior conversation bias. Focus on surfacing hidden assumptions, blind spots, edge cases, and counterexamples; avoid empty agreement.';

export function getRuntimeConfig() {
  const home = homedir();
  const appDataDir =
    process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR ||
    process.env.ANTIGRAVITY_APP_DATA_DIR ||
    join(home, '.gemini', 'antigravity');

  const dataDir =
    process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR ||
    join(appDataDir, 'sidecar_data', 'meeting-room', 'meeting_room', 'data');

  return {
    lsAddress: process.env.ANTIGRAVITY_LS_ADDRESS || '',
    lsVersion: process.env.ANTIGRAVITY_LS_VERSION || '',
    csrfToken: process.env.ANTIGRAVITY_CSRF_TOKEN || '',
    projectId: process.env.ANTIGRAVITY_PROJECT_ID || '',
    webPort: Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || 0),
    appDataDir,
    dataDir,
    agentApiFallbackBin: join(home, '.gemini', 'antigravity', 'bin', 'agentapi'),
  };
}

/**
 * Returns sanitized ANTIGRAVITY_* / AGY_* environment variables for diagnostics.
 * Never outputs tokens, secrets, keys, or auth credentials.
 */
export function sanitizeEnvSummary() {
  const out = {};
  for (const key of Object.keys(process.env).sort()) {
    if (!key.startsWith('ANTIGRAVITY_') && !key.startsWith('AGY_')) continue;
    const val = process.env[key] || '';
    out[key] = /TOKEN|SECRET|KEY|AUTH/i.test(key) ? `<SET len=${val.length}>` : val;
  }
  return out;
}
