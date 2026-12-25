import fs from 'node:fs';
import path from 'node:path';
import { CAPABILITY } from './lan-authority-policy.mjs';
import { createLanAuthService } from './lan-auth-middleware.mjs';
import { normalizeServerVideoProfile } from './profile-router.mjs';
import { createPersistentWatchHistoryStore } from '../telemetry/watch-history-persistence.mjs';
import { createWatchHistoryServiceAdapter } from '../telemetry/watch-history-service-adapter.mjs';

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
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function parseQueueOptions(urlObj, body = {}) {
  const queueOptions = {};
  const mode = urlObj.searchParams.get('mode') ?? body.mode;
  if (typeof mode === 'string' && mode.length > 0) queueOptions.mode = mode;

  const seedRaw = urlObj.searchParams.get('seed') ?? body.seed;
  if (seedRaw !== null && seedRaw !== undefined && seedRaw !== '') {
    const parsedSeed = Number.parseInt(seedRaw, 10);
    if (Number.isFinite(parsedSeed)) queueOptions.seed = parsedSeed;
  }

  const maxRaw = urlObj.searchParams.get('maxItems') ?? body.maxItems;
  if (maxRaw !== null && maxRaw !== undefined && maxRaw !== '') {
    const parsedMax = Number.parseInt(maxRaw, 10);
    if (Number.isFinite(parsedMax) && parsedMax >= 0) queueOptions.maxItems = parsedMax;
  }

  return queueOptions;
}

function resolveRouteCapability(pathname, method) {
  if (pathname === '/ca.crt' || pathname === '/download-ca') {
    return CAPABILITY.ONBOARDING_CA;
  }
  if (pathname === '/api/media-root') {
    return CAPABILITY.ROOT_AND_CATALOG_ADMIN;
  }
  if (pathname === '/api/videos' || pathname === '/video' || pathname === '/sample.mp4') {
    return CAPABILITY.PLAYBACK_READ_STREAM;
  }
  if (pathname === '/api/profiles' || pathname === '/api/profiles/videos' || pathname === '/api/profiles/viewer') {
    return method === 'POST' ? CAPABILITY.PREFERENCE_WRITE : CAPABILITY.PLAYBACK_READ_STREAM;
  }
  if (pathname === '/api/profiles/video') {
    return CAPABILITY.PREFERENCE_WRITE;
  }
  if (pathname === '/api/calibration/events') {
    return CAPABILITY.PLAYBACK_READ_STREAM;
  }
  if (pathname === '/api/calibration/control') {
    return CAPABILITY.PREFERENCE_WRITE;
  }
  if (pathname === '/api/telemetry') {
    return method === 'POST' ? CAPABILITY.PLAYBACK_EVENT_REPORT : CAPABILITY.PLAYBACK_READ_STREAM;
  }
  if (pathname === '/api/log') {
    return CAPABILITY.PLAYBACK_EVENT_REPORT;
  }
  return null;
}

/**
 * Creates the Issue #29 + #34 Pilot router and authorization gate.
 * When `enabled` is false (default), only `GET /api/pilot/status` is handled
 * and all legacy routes pass through without enforcement.
 *
 * @param {object} [options]
 * @returns {object}
 */
export function createPilotRouter(options = {}) {
  const pilotEnabled = Boolean(options.enabled);
  const enableTestHeaders = Boolean(options.enableTestHeaders);
  const forcedTestTransport = (options.testTransport === 'https' && !enableTestHeaders) ? 'https' : null;

  let authService = null;
  let historyStore = null;
  let adapter = null;

  if (pilotEnabled) {
    authService = options.authService || createLanAuthService({
      secureCookie: options.secureCookie ?? true,
      ...(options.authOptions || {})
    });

    const storageDir = options.storageDir || path.join(options.baseDir || process.cwd(), 'pilot_watch_history');
    historyStore = options.historyStore || createPersistentWatchHistoryStore({
      storageDir,
      ledgerOptions: options.ledgerOptions
    });

    const stashSnapshotProvider = options.stashSnapshotProvider
      || (() => ({ data: { findScenes: { count: 0, scenes: [] } } }));

    adapter = createWatchHistoryServiceAdapter({
      authService,
      historyStore,
      stashSnapshotProvider,
      rootAvailability: options.rootAvailability || {},
      instanceId: options.instanceId || 'vreconder-pilot'
    });
  }

  function buildRequestContext(req, isHttps) {
    const defaultTransport = forcedTestTransport || (isHttps ? 'https' : 'http');
    if (!enableTestHeaders) {
      return {
        reqView: { headers: req.headers, transport: defaultTransport, socket: req.socket },
        reqCtx: { remoteAddress: req.socket?.remoteAddress, transport: defaultTransport, headers: req.headers },
        transport: defaultTransport
      };
    }

    const simAddr = req.headers['x-test-remote-addr'];
    const simTransport = req.headers['x-test-transport'];
    const remoteAddress = typeof simAddr === 'string' && simAddr.length > 0
      ? simAddr
      : req.socket?.remoteAddress;
    const transport = typeof simTransport === 'string' && simTransport.length > 0
      ? simTransport.toLowerCase()
      : defaultTransport;

    return {
      reqView: { headers: req.headers, transport, socket: { remoteAddress } },
      reqCtx: { remoteAddress, transport, headers: req.headers },
      transport
    };
  }

  function authorizeLegacyRoute(req, res, pathname, isHttps) {
    if (!pilotEnabled) {
      return { handled: false, allowed: true, auth: null };
    }

    const capability = resolveRouteCapability(pathname, req.method);
    if (!capability) {
      return { handled: false, allowed: true, auth: null };
    }

    const { reqView, transport } = buildRequestContext(req, isHttps);
    const auth = authService.authorizeRequest(reqView, { capability, transport });
    if (!auth.allowed) {
      sendJson(res, auth.statusCode, { error: auth.reason });
      return { handled: true, allowed: false, auth };
    }

    return { handled: false, allowed: true, auth };
  }

  async function handleForcedUncalibratedProfileWrite(req, res, pathname, baseDir, auth) {
    try {
      const body = await readJsonBody(req);
      if (pathname === '/api/profiles/viewer') {
        const viewerFile = path.join(baseDir, 'prototype_viewer_profile.json');
        const profile = { ...body, isCalibrated: false };
        if (profile.confidence === 'working-user-tuned' || profile.viewerProfileId === 'viewer:my_profile') {
          profile.confidence = 'working-user-tuned';
          profile.source = 'User-tuned Working Profile (Unvalidated)';
        }
        fs.writeFileSync(viewerFile, JSON.stringify(profile, null, 2), 'utf8');
        sendJson(res, 200, { status: 'ok', saved: true, profile: auth.sanitize(profile) });
        return true;
      }

      const videoFile = path.join(baseDir, 'prototype_video_profiles.json');
      let existing = {};
      if (fs.existsSync(videoFile)) {
        try {
          const rawMap = JSON.parse(fs.readFileSync(videoFile, 'utf8'));
          for (const [k, v] of Object.entries(rawMap)) {
            existing[k] = normalizeServerVideoProfile(v, k);
          }
        } catch (_) {}
      }
      const canonical = normalizeServerVideoProfile(body, body?.mediaId || '');
      if (canonical && canonical.mediaId) {
        canonical.isCalibrated = false;
        existing[canonical.mediaId] = canonical;
        fs.writeFileSync(videoFile, JSON.stringify(existing, null, 2), 'utf8');
      }
      sendJson(res, 200, { status: 'ok', saved: true, profile: auth.sanitize(canonical) });
      return true;
    } catch (err) {
      sendJson(res, 400, { error: err.message });
      return true;
    }
  }

  async function handlePilotRoutes(req, res, pathname, urlObj, isHttps, baseDir) {
    if (pathname === '/api/pilot/status' && req.method === 'GET') {
      sendJson(res, 200, { pilotEnabled });
      return true;
    }

    if (!pilotEnabled) {
      return false;
    }

    const { reqView, reqCtx, transport } = buildRequestContext(req, isHttps);

    try {
      if (pathname === '/api/pairing/create' && req.method === 'POST') {
        const result = authService.createPairingCode(reqCtx);
        if (result.allowed) {
          sendJson(res, 200, { code: result.code, expiresAt: result.expiresAt });
        } else {
          sendJson(res, result.statusCode, { error: result.reason });
        }
        return true;
      }

      if (pathname === '/api/pairing/exchange' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = authService.exchangePairingCode(reqCtx, body.code);
        if (result.allowed) {
          sendJson(
            res,
            200,
            { paired: true, sessionId: result.sessionId, expiresAt: result.expiresAt },
            { 'Set-Cookie': result.setCookie }
          );
        } else {
          sendJson(res, result.statusCode, { error: result.reason });
        }
        return true;
      }

      if (pathname === '/api/pairing/revoke' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = authService.revokeSession(reqCtx, {
          sessionId: body.sessionId,
          all: Boolean(body.all)
        });
        if (result.allowed) {
          sendJson(res, 200, { revoked: true, revokedCount: result.revokedCount });
        } else {
          sendJson(res, result.statusCode, { error: result.reason });
        }
        return true;
      }

      if (pathname === '/api/watch-events' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const { statusCode, payload } = adapter.handleWatchEventRequest(reqView, body, { transport });
        sendJson(res, statusCode, payload);
        return true;
      }

      if (pathname === '/api/queue' && req.method === 'GET') {
        const queueOptions = parseQueueOptions(urlObj);
        const { statusCode, payload } = await adapter.handleQueueRequest(reqView, queueOptions, { transport });
        sendJson(res, statusCode, payload);
        return true;
      }

      if (pathname === '/api/queue/refresh' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const queueOptions = parseQueueOptions(urlObj, body);
        const { statusCode, payload } = await adapter.handleQueueRequest(reqView, queueOptions, { transport });
        sendJson(res, statusCode, statusCode === 200 ? { refreshed: true, ...payload } : payload);
        return true;
      }

      if (
        (pathname === '/api/profiles/viewer' || pathname === '/api/profiles/video' || pathname === '/api/profiles/videos')
        && req.method === 'POST'
      ) {
        const auth = authService.authorizeRequest(reqView, { capability: CAPABILITY.PREFERENCE_WRITE, transport });
        if (!auth.allowed) {
          sendJson(res, auth.statusCode, { error: auth.reason });
          return true;
        }
        if (auth.constraints.mustForceUncalibrated) {
          return await handleForcedUncalibratedProfileWrite(req, res, pathname, baseDir, auth);
        }
      }
    } catch (err) {
      sendJson(res, 400, { error: err.message });
      return true;
    }

    return false;
  }

  function close() {
    if (historyStore && typeof historyStore.close === 'function') {
      historyStore.close();
    }
  }

  return {
    pilotEnabled,
    authService,
    historyStore,
    adapter,
    handlePilotRoutes,
    authorizeLegacyRoute,
    close
  };
}
