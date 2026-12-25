// ============================================================
// Issue #29: LAN Auth Middleware & Isolated HTTP Test Server
// ============================================================

import crypto from 'node:crypto';
import http from 'node:http';
import {
  ACTOR_ROLE,
  CAPABILITY,
  evaluateLanAuthority,
  sanitizeForClientExposure
} from './lan-authority-policy.mjs';

const DEFAULT_CODE_TTL_MS = 5 * 60 * 1000;
const DEFAULT_SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_FAILED_ATTEMPTS_PER_IP = 5;
const PAIRING_COOKIE_NAME = 'vre_session';

const sha256Hex = (v) => crypto.createHash('sha256').update(String(v), 'utf8').digest('hex');
const sha256Buffer = (v) => crypto.createHash('sha256').update(String(v), 'utf8').digest();

function parseCookies(cookieHeader) {
  const cookies = Object.create(null);
  if (typeof cookieHeader !== 'string' || !cookieHeader) return cookies;
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    if (key) cookies[key] = part.slice(eqIdx + 1).trim();
  }
  return cookies;
}

function extractRemoteAddress(reqOrCtx) {
  if (!reqOrCtx || typeof reqOrCtx !== 'object') return null;
  if (typeof reqOrCtx.socket?.remoteAddress === 'string') return reqOrCtx.socket.remoteAddress;
  if (typeof reqOrCtx.remoteAddress === 'string') return reqOrCtx.remoteAddress;
  return null;
}

function extractTransport(reqOrCtx, explicitTransport) {
  if (typeof explicitTransport === 'string') return explicitTransport.toLowerCase();
  if (typeof reqOrCtx?.transport === 'string') return reqOrCtx.transport.toLowerCase();
  return 'https';
}

function extractSessionTokenHash(reqOrCtx) {
  const cookies = parseCookies(reqOrCtx?.headers?.cookie);
  if (!Object.prototype.hasOwnProperty.call(cookies, PAIRING_COOKIE_NAME)) return undefined;
  const raw = cookies[PAIRING_COOKIE_NAME];
  return typeof raw === 'string' && raw.length > 0 && raw === raw.trim()
    ? sha256Hex(raw)
    : raw;
}

function denialStatusCode(decision) {
  if (decision.reason === 'HTTP_NON_ONBOARDING_DENIED') return 403;
  if (
    decision.actorRole === ACTOR_ROLE.UNPAIRED_DEVICE ||
    decision.actorRole === ACTOR_ROLE.UNKNOWN_OR_EXPIRED
  ) {
    return 401;
  }
  return 403;
}

function buildCookieHeader(rawToken, { secureCookie = true, maxAgeSec } = {}) {
  const attrs = [`${PAIRING_COOKIE_NAME}=${rawToken}`, 'Path=/', 'HttpOnly', 'SameSite=Strict'];
  if (typeof maxAgeSec === 'number' && Number.isFinite(maxAgeSec)) {
    attrs.push(`Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`);
  }
  if (secureCookie) attrs.push('Secure');
  return attrs.join('; ');
}

/**
 * Creates the LAN authentication and authorization service.
 */
export function createLanAuthService({
  codeTtlMs = DEFAULT_CODE_TTL_MS,
  sessionTtlMs = DEFAULT_SESSION_TTL_MS,
  maxFailedAttemptsPerIp = DEFAULT_MAX_FAILED_ATTEMPTS_PER_IP,
  secureCookie = true,
  nowFn = () => Date.now()
} = {}) {
  const pairingCodes = [];
  const sessions = new Map();
  const revokedSessionIds = new Set();
  const failedAttemptsByIp = new Map();
  const validProbeNonces = new Map();

  const getPolicyState = (now) => ({ now, sessions, revokedSessionIds, validProbeNonces });

  function evaluateContext(reqOrCtx, capability, { transport, probeNonce } = {}) {
    const now = nowFn();
    const sessionToken = extractSessionTokenHash(reqOrCtx);
    const decision = evaluateLanAuthority(
      {
        remoteAddress: extractRemoteAddress(reqOrCtx),
        transport: extractTransport(reqOrCtx, transport),
        port: reqOrCtx?.policyPort,
        headers: reqOrCtx?.headers,
        capability,
        sessionToken,
        probeNonce,
        now
      },
      getPolicyState(now)
    );
    return { now, sessionToken, decision };
  }

  function createPairingCode(requestContext) {
    const { now, decision } = evaluateContext(requestContext, CAPABILITY.ROOT_AND_CATALOG_ADMIN);
    if (!decision.allowed) {
      return {
        allowed: false,
        statusCode: denialStatusCode(decision),
        reason: decision.reason,
        actorRole: decision.actorRole
      };
    }

    const code = crypto.randomBytes(6).toString('hex').toUpperCase();
    const expiresAt = now + codeTtlMs;
    pairingCodes.push({ hashBuf: sha256Buffer(code), createdAt: now, expiresAt, used: false });

    return { allowed: true, statusCode: 200, code, expiresAt, actorRole: decision.actorRole };
  }

  function exchangePairingCode(requestContext, code) {
    const { now, decision } = evaluateContext(requestContext, CAPABILITY.PAIRING_EXCHANGE);
    if (!decision.allowed) {
      return {
        allowed: false,
        statusCode: denialStatusCode(decision),
        reason: decision.reason,
        actorRole: decision.actorRole
      };
    }

    const remoteAddress = extractRemoteAddress(requestContext);
    const ipKey = remoteAddress || 'unknown';
    const attempts = failedAttemptsByIp.get(ipKey) ?? 0;
    if (attempts >= maxFailedAttemptsPerIp) {
      return { allowed: false, statusCode: 429, reason: 'PAIRING_RATE_LIMITED', actorRole: decision.actorRole };
    }

    if (typeof code !== 'string' || code.trim().length === 0) {
      failedAttemptsByIp.set(ipKey, attempts + 1);
      return { allowed: false, statusCode: 401, reason: 'INVALID_PAIRING_CODE', actorRole: decision.actorRole };
    }

    const candidateHash = sha256Buffer(code.trim().toUpperCase());
    let matchedRecord = null;
    for (const record of pairingCodes) {
      if (record.hashBuf.length === candidateHash.length && crypto.timingSafeEqual(record.hashBuf, candidateHash)) {
        matchedRecord = record;
      }
    }

    if (!matchedRecord || matchedRecord.used || matchedRecord.expiresAt <= now) {
      failedAttemptsByIp.set(ipKey, attempts + 1);
      const reason = !matchedRecord
        ? 'INVALID_PAIRING_CODE'
        : matchedRecord.used
          ? 'PAIRING_CODE_ALREADY_USED'
          : 'PAIRING_CODE_EXPIRED';
      return { allowed: false, statusCode: 401, reason, actorRole: decision.actorRole };
    }

    matchedRecord.used = true;
    failedAttemptsByIp.delete(ipKey);

    const rawSessionToken = crypto.randomBytes(32).toString('base64url');
    const sessionHash = sha256Hex(rawSessionToken);
    const sessionId = crypto.randomUUID();
    const expiresAt = now + sessionTtlMs;

    sessions.set(sessionHash, {
      sessionId,
      sessionHash,
      remoteAddress,
      createdAt: now,
      expiresAt,
      revoked: false
    });

    return {
      allowed: true,
      statusCode: 200,
      sessionId,
      expiresAt,
      setCookie: buildCookieHeader(rawSessionToken, { secureCookie, maxAgeSec: sessionTtlMs / 1000 }),
      actorRole: ACTOR_ROLE.PAIRED_DEVICE
    };
  }

  function revokeSession(requestContext, { sessionId, all = false } = {}) {
    const { decision } = evaluateContext(requestContext, CAPABILITY.ROOT_AND_CATALOG_ADMIN);
    if (!decision.allowed) {
      return {
        allowed: false,
        statusCode: denialStatusCode(decision),
        reason: decision.reason,
        actorRole: decision.actorRole
      };
    }

    let revokedCount = 0;
    for (const [hash, record] of sessions.entries()) {
      if (all || (typeof sessionId === 'string' && sessionId.length > 0 && (record.sessionId === sessionId || hash === sessionId))) {
        record.revoked = true;
        revokedSessionIds.add(hash);
        sessions.delete(hash);
        revokedCount++;
      }
    }

    return { allowed: true, statusCode: 200, revokedCount, actorRole: decision.actorRole };
  }

  function authorizeRequest(req, { capability, transport, probeNonce } = {}) {
    const { sessionToken, decision } = evaluateContext(req, capability, { transport, probeNonce });
    const sessionRecord = sessionToken ? sessions.get(sessionToken) : null;

    return {
      allowed: decision.allowed,
      statusCode: decision.allowed ? 200 : denialStatusCode(decision),
      actorRole: decision.actorRole,
      sessionId: sessionRecord ? sessionRecord.sessionId : null,
      reason: decision.reason,
      constraints: decision.constraints,
      diagnostics: decision.diagnostics,
      sanitize(payload) {
        return decision.actorRole === ACTOR_ROLE.PC_LOOPBACK_ADMIN
          ? payload
          : sanitizeForClientExposure(payload);
      }
    };
  }

  return { createPairingCode, exchangePairingCode, revokeSession, authorizeRequest };
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (err) { reject(err); }
    });
    req.on('error', reject);
  });
}

function buildTestReqView(req, enableTestHeaders) {
  if (!enableTestHeaders) {
    return { reqView: req, transport: req.socket?.encrypted ? 'https' : 'https' };
  }
  const simAddr = req.headers['x-test-remote-addr'];
  const simTransport = req.headers['x-test-transport'];
  return {
    reqView: {
      headers: req.headers,
      socket: {
        remoteAddress: typeof simAddr === 'string' && simAddr.length > 0 ? simAddr : req.socket.remoteAddress
      }
    },
    transport: typeof simTransport === 'string' && simTransport.length > 0 ? simTransport.toLowerCase() : 'https'
  };
}

/**
 * Self-contained Node http.createServer factory for isolated testing ONLY.
 */
export function createIsolatedTestServer({
  authService,
  mediaCatalog = [],
  mediaRoot = 'C:\\SyntheticMedia\\VR',
  caCertPem = '-----BEGIN CERTIFICATE-----\nSYNTHETIC_TEST_CA\n-----END CERTIFICATE-----\n',
  onWatchEvent = null,
  onViewerProfileWrite = null,
  enableTestHeaders = true
} = {}) {
  if (!authService) throw new Error('createIsolatedTestServer requires an authService');
  let currentMediaRoot = mediaRoot;

  return http.createServer(async (req, res) => {
    const urlObj = new URL(req.url, 'http://127.0.0.1');
    const pathname = urlObj.pathname;
    const { reqView, transport } = buildTestReqView(req, enableTestHeaders);
    const reqCtx = { remoteAddress: reqView.socket.remoteAddress, transport, headers: reqView.headers };

    try {
      if (pathname === '/ca.crt' && req.method === 'GET') {
        const auth = authService.authorizeRequest(reqView, { capability: CAPABILITY.ONBOARDING_CA, transport });
        if (!auth.allowed) return sendJson(res, auth.statusCode, { error: auth.reason });
        res.writeHead(200, {
          'Content-Type': 'application/x-x509-ca-cert',
          'Content-Disposition': 'attachment; filename="vreconder-ca.crt"'
        });
        return res.end(caCertPem);
      }

      if (pathname === '/api/pairing/create' && req.method === 'POST') {
        const result = authService.createPairingCode(reqCtx);
        return result.allowed
          ? sendJson(res, 200, { code: result.code, expiresAt: result.expiresAt })
          : sendJson(res, result.statusCode, { error: result.reason });
      }

      if (pathname === '/api/pairing/exchange' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = authService.exchangePairingCode(reqCtx, body.code);
        return result.allowed
          ? sendJson(res, 200, { paired: true, sessionId: result.sessionId, expiresAt: result.expiresAt }, { 'Set-Cookie': result.setCookie })
          : sendJson(res, result.statusCode, { error: result.reason });
      }

      if (pathname === '/api/pairing/revoke' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = authService.revokeSession(reqCtx, { sessionId: body.sessionId, all: Boolean(body.all) });
        return result.allowed
          ? sendJson(res, 200, { revoked: true, revokedCount: result.revokedCount })
          : sendJson(res, result.statusCode, { error: result.reason });
      }

      if (pathname === '/api/media-root') {
        const auth = authService.authorizeRequest(reqView, { capability: CAPABILITY.ROOT_AND_CATALOG_ADMIN, transport });
        if (!auth.allowed) return sendJson(res, auth.statusCode, { error: auth.reason });
        if (req.method === 'POST') {
          const body = await readJsonBody(req);
          if (typeof body.root === 'string' && body.root.length > 0) currentMediaRoot = body.root;
        }
        return sendJson(res, 200, { root: currentMediaRoot, videoCount: mediaCatalog.length });
      }

      if (pathname === '/api/videos' && req.method === 'GET') {
        const auth = authService.authorizeRequest(reqView, { capability: CAPABILITY.PLAYBACK_READ_STREAM, transport });
        if (!auth.allowed) return sendJson(res, auth.statusCode, { error: auth.reason });
        return sendJson(res, 200, auth.sanitize({
          mediaRoot: currentMediaRoot,
          count: mediaCatalog.length,
          videos: mediaCatalog.map(({ data, ...meta }) => meta)
        }));
      }

      if (pathname === '/video' && req.method === 'GET') {
        const auth = authService.authorizeRequest(reqView, { capability: CAPABILITY.PLAYBACK_READ_STREAM, transport });
        if (!auth.allowed) return sendJson(res, auth.statusCode, { error: auth.reason });
        const relParam = urlObj.searchParams.get('path');
        const entry = relParam ? mediaCatalog.find((v) => v.relPath === relParam || v.name === relParam) : mediaCatalog[0];
        if (!entry) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
          return res.end('Video not found');
        }
        if (entry.admitted === false) {
          return sendJson(res, 403, { error: 'Playback admission denied', reason: entry.denyReason || 'INCOMPATIBLE' });
        }
        const buf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data || 'SYNTHETIC_VIDEO');
        const rangeHeader = req.headers.range;
        if (typeof rangeHeader === 'string' && rangeHeader.startsWith('bytes=')) {
          const [startStr, endStr] = rangeHeader.replace('bytes=', '').split('-');
          const start = Number.parseInt(startStr, 10) || 0;
          const end = endStr ? Math.min(Number.parseInt(endStr, 10), buf.length - 1) : buf.length - 1;
          if (start >= buf.length || start > end) {
            res.writeHead(416, { 'Content-Range': `bytes */${buf.length}` });
            return res.end();
          }
          const slice = buf.subarray(start, end + 1);
          res.writeHead(206, {
            'Content-Type': 'video/mp4',
            'Content-Range': `bytes ${start}-${end}/${buf.length}`,
            'Accept-Ranges': 'bytes',
            'Content-Length': slice.length
          });
          return res.end(slice);
        }
        res.writeHead(200, { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': buf.length });
        return res.end(buf);
      }

      if (pathname === '/api/profiles/viewer' && req.method === 'POST') {
        const auth = authService.authorizeRequest(reqView, { capability: CAPABILITY.PREFERENCE_WRITE, transport });
        if (!auth.allowed) return sendJson(res, auth.statusCode, { error: auth.reason });
        const saved = { ...(await readJsonBody(req)) };
        if (auth.constraints.mustForceUncalibrated) saved.isCalibrated = false;
        if (typeof onViewerProfileWrite === 'function') await onViewerProfileWrite(saved, auth);
        return sendJson(res, 200, { status: 'ok', profile: auth.sanitize(saved) });
      }

      if (pathname === '/api/watch-events' && req.method === 'POST') {
        const auth = authService.authorizeRequest(reqView, { capability: CAPABILITY.PLAYBACK_EVENT_REPORT, transport });
        if (!auth.allowed) return sendJson(res, auth.statusCode, { error: auth.reason });
        const body = await readJsonBody(req);
        if (typeof onWatchEvent === 'function') await onWatchEvent(body, auth);
        return sendJson(res, 200, { ok: true, recorded: true });
      }

      return sendJson(res, 404, { error: 'Not Found' });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  });
}
