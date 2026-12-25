// Pilot-Only Sanitized Diagnostics Router
// POST /api/pilot/diagnostics (paired session or loopback over HTTPS)
// GET /api/pilot/diagnostics (strict loopback only) when Pilot is enabled.

import { CAPABILITY, isStrictLoopbackAddress } from './lan-authority-policy.mjs';

const DEFAULT_MAX_ENTRIES = 100;
const MAX_BODY_BYTES = 64 * 1024;

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

function sanitizeServerString(value, maxLen = 300) {
  if (value === null || value === undefined) return '';
  let text = typeof value === 'string' ? value : String(value);
  text = text
    .replace(/(?:https?|wss?):\/\/[^/\s]+/gi, '[ORIGIN]')
    .replace(/([?&](?:token|code|secret|auth|session|key|password|vre_session)=)[^&\s#]+/gi, '$1[REDACTED]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, '[IP]')
    .replace(/[A-Za-z]:\\[^\s"'`]+/g, '[REDACTED_PATH]')
    .replace(/\/(?:Users|home|var|etc|opt|srv|root|tmp|mnt|Volumes|Library)\/[^\s"'`]+/g, '[REDACTED_PATH]');
  return text.length > maxLen ? text.slice(0, maxLen - 3) + '...' : text;
}

function sanitizeEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const entry = {
    ts: typeof raw.ts === 'string' ? sanitizeServerString(raw.ts, 40) : new Date().toISOString(),
    kind: sanitizeServerString(raw.kind || 'unknown', 48),
    message: sanitizeServerString(raw.message || '', 300),
    filename: sanitizeServerString(raw.filename || '', 160),
    lineno: Number.isFinite(raw.lineno) ? raw.lineno : null,
    colno: Number.isFinite(raw.colno) ? raw.colno : null,
    errorName: raw.errorName ? sanitizeServerString(raw.errorName, 64) : null,
    stage: raw.stage !== undefined && raw.stage !== null ? sanitizeServerString(raw.stage, 24) : null,
    visibility: raw.visibility ? sanitizeServerString(raw.visibility, 24) : null
  };
  if (raw.extra && typeof raw.extra === 'object' && !Array.isArray(raw.extra)) {
    const cleanExtra = {};
    for (const [k, v] of Object.entries(raw.extra).slice(0, 12)) {
      cleanExtra[sanitizeServerString(k, 32)] = (v === null || v === undefined || typeof v === 'number' || typeof v === 'boolean')
        ? v
        : sanitizeServerString(v, 120);
    }
    entry.extra = cleanExtra;
  }
  return entry;
}

function readBoundedJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '', bytes = 0, aborted = false;
    req.on('data', (chunk) => {
      if (aborted) return;
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) { aborted = true; reject(new Error('PAYLOAD_TOO_LARGE')); return; }
      raw += chunk;
    });
    req.on('end', () => {
      if (aborted) return;
      if (!raw.trim()) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (err) { reject(err); }
    });
    req.on('error', reject);
  });
}

export function createPilotDiagnosticsHandler({ maxEntries = DEFAULT_MAX_ENTRIES, quiet = false } = {}) {
  const buffer = [];

  function pushEntry(entry) {
    if (buffer.length >= maxEntries) buffer.shift();
    buffer.push(entry);
    if (!quiet) {
      console.log(`[PilotDiag] [${entry.kind}] ${entry.message}${entry.filename ? ` (${entry.filename}:${entry.lineno ?? 0}:${entry.colno ?? 0})` : ''}`);
    }
  }

  return async function handlePilotDiagnosticsRoute(req, res, pathname, isHttps, pilotRouter) {
    if (pathname !== '/api/pilot/diagnostics' || !pilotRouter || pilotRouter.pilotEnabled !== true) {
      return false;
    }

    const remoteAddress = req.socket?.remoteAddress;
    const transport = isHttps ? 'https' : 'http';

    if (req.method === 'GET') {
      if (!isStrictLoopbackAddress(remoteAddress)) {
        sendJson(res, 403, { error: 'PC_LOOPBACK_ONLY' });
        return true;
      }
      sendJson(res, 200, { ok: true, count: buffer.length, maxEntries, entries: buffer.slice() });
      return true;
    }

    if (req.method === 'POST') {
      if (!isHttps) {
        sendJson(res, 403, { error: 'HTTPS_REQUIRED' });
        return true;
      }
      const auth = pilotRouter.authService.authorizeRequest(
        { headers: req.headers, transport, socket: req.socket },
        { capability: CAPABILITY.PLAYBACK_EVENT_REPORT, transport }
      );
      if (!auth.allowed) {
        sendJson(res, auth.statusCode, { error: auth.reason });
        return true;
      }

      try {
        const body = await readBoundedJsonBody(req);
        const rawList = Array.isArray(body.entries) ? body.entries : [body];
        let accepted = 0;
        for (const item of rawList) {
          const clean = sanitizeEntry(item);
          if (clean) { pushEntry(clean); accepted += 1; }
        }
        sendJson(res, 200, { ok: true, accepted, buffered: buffer.length });
      } catch (err) {
        sendJson(res, err && err.message === 'PAYLOAD_TOO_LARGE' ? 413 : 400, { error: err.message });
      }
      return true;
    }

    sendJson(res, 405, { error: 'METHOD_NOT_ALLOWED' });
    return true;
  };
}
