/**
 * Request & CSRF protection helpers for Meeting Room Sidecar.
 * Enforces a per-process session token (both header and JSON body fallback)
 * and loopback/custom-header checks whenever the host SDK exposes req headers.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';

export function generateSessionToken() {
  return randomBytes(24).toString('hex');
}

export function injectSessionMeta(html, sessionToken) {
  const cleanHtml = String(html || '');
  const cleanToken = String(sessionToken || '').replace(/"/g, '');
  if (!cleanToken || cleanHtml.includes('name="mr-session-token"')) {
    return cleanHtml;
  }
  const metaTag = `  <meta name="mr-session-token" content="${cleanToken}" />\n`;
  if (cleanHtml.includes('</head>')) {
    return cleanHtml.replace('</head>', `${metaTag}</head>`);
  }
  return `${metaTag}${cleanHtml}`;
}

function getHeader(headers, name) {
  if (!headers || typeof headers !== 'object') return '';
  const target = name.toLowerCase();
  if (typeof headers.get === 'function') {
    return String(headers.get(name) ?? headers.get(target) ?? '');
  }
  for (const [k, v] of Object.entries(headers)) {
    if (String(k).toLowerCase() === target) {
      return Array.isArray(v) ? String(v[0] ?? '') : String(v ?? '');
    }
  }
  return '';
}

function safeTokenEquals(expected, provided) {
  const a = Buffer.from(String(expected || ''), 'utf8');
  const b = Buffer.from(String(provided || ''), 'utf8');
  if (a.length === 0 || a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function isLoopbackHostname(hostname) {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1';
}

function validateHostHeader(host, webPort = 0) {
  const cleanHost = String(host || '').trim();
  if (!cleanHost) return true;
  const m = cleanHost.match(/^(127\.0\.0\.1|localhost|\[::1\])(?::(\d+))?$/i);
  if (!m) return false;
  if (webPort > 0 && Number(m[2]) !== Number(webPort)) return false;
  return true;
}

export function verifyGetRequest({ req, webPort = 0 } = {}) {
  const headers = req && typeof req === 'object' ? req.headers : null;
  if (!headers) return { ok: true };
  const host = getHeader(headers, 'host');
  if (host && !validateHostHeader(host, webPort)) {
    return { ok: false, status: 403, errorCode: 'csrf_rejected', reason: 'invalid_host' };
  }
  return { ok: true };
}

export function verifyPostRequest({ data, req, sessionToken, webPort = 0 } = {}) {
  const headers = req && typeof req === 'object' ? req.headers : null;
  const headerToken = headers ? getHeader(headers, 'x-mr-token') : '';
  const bodyToken = typeof data?._mrToken === 'string' ? data._mrToken : '';
  const providedToken = headerToken || bodyToken;

  if (!safeTokenEquals(sessionToken, providedToken)) {
    return { ok: false, status: 403, errorCode: 'csrf_rejected', reason: 'invalid_token' };
  }

  if (headers) {
    const clientHeader = getHeader(headers, 'x-mr-client');
    if (clientHeader !== '1') {
      return { ok: false, status: 403, errorCode: 'csrf_rejected', reason: 'missing_client_header' };
    }

    const contentType = getHeader(headers, 'content-type').toLowerCase();
    if (!contentType.startsWith('application/json')) {
      return { ok: false, status: 415, errorCode: 'csrf_rejected', reason: 'invalid_content_type' };
    }

    const origin = getHeader(headers, 'origin').trim();
    if (origin) {
      let parsedOrigin;
      try {
        parsedOrigin = new URL(origin);
      } catch {
        return { ok: false, status: 403, errorCode: 'csrf_rejected', reason: 'invalid_origin' };
      }
      if (parsedOrigin.protocol !== 'http:' || !isLoopbackHostname(parsedOrigin.hostname)) {
        return { ok: false, status: 403, errorCode: 'csrf_rejected', reason: 'invalid_origin' };
      }
      if (webPort > 0 && Number(parsedOrigin.port) !== Number(webPort)) {
        return { ok: false, status: 403, errorCode: 'csrf_rejected', reason: 'invalid_origin' };
      }
    }

    const host = getHeader(headers, 'host');
    if (host && !validateHostHeader(host, webPort)) {
      return { ok: false, status: 403, errorCode: 'csrf_rejected', reason: 'invalid_host' };
    }
  }

  return { ok: true };
}
