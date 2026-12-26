import fs from 'node:fs';
import path from 'node:path';
import { CAPABILITY, isStrictLoopbackAddress } from './lan-authority-policy.mjs';
import { createLanAuthService } from './lan-auth-middleware.mjs';
import { normalizeServerVideoProfile } from './profile-router.mjs';
import { getLocalIPs } from './cert-helper.mjs';
import { createPersistentWatchHistoryStore } from '../telemetry/watch-history-persistence.mjs';
import { createPreferenceStore } from '../telemetry/preference-store.mjs';
import { createWatchHistoryServiceAdapter } from '../telemetry/watch-history-service-adapter.mjs';
import { createControlledDirectoryManager, handleControlledDirectoryRoute } from './controlled-directory-router.mjs';

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders });
  res.end(JSON.stringify(payload));
}

function renderPairingHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>VREconder — Pair Device</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { background: #090d16; color: #f8fafc; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; padding: 24px 16px; display: flex; justify-content: center; align-items: center; min-height: 100vh; }
    .card { width: 100%; max-width: 400px; background: #131b2e; border: 1px solid #243048; border-radius: 12px; padding: 20px; }
    h1 { font-size: 1.2rem; margin-bottom: 6px; } p { font-size: 0.85rem; color: #94a3b8; margin-bottom: 16px; }
    input { width: 100%; padding: 12px; background: #0f172a; color: #f8fafc; border: 1px solid #334155; border-radius: 8px; font-size: 1.1rem; font-family: ui-monospace, monospace; letter-spacing: 0.12em; text-align: center; text-transform: uppercase; margin-bottom: 12px; }
    input:focus { outline: none; border-color: #38bdf8; }
    button { width: 100%; padding: 12px; background: #0284c7; color: #fff; border: none; border-radius: 8px; font-size: 1rem; font-weight: 700; cursor: pointer; }
    button:disabled { opacity: 0.5; cursor: not-allowed; }
    .status { margin-top: 12px; font-size: 0.85rem; text-align: center; min-height: 1.2em; } .ok { color: #34d399; } .err { color: #f87171; }
  </style>
</head>
<body>
  <div class="card">
    <h1>🔗 Pair This Device</h1>
    <p>Enter the pairing code shown on your PC Calibration Controller.</p>
    <form id="pairForm">
      <input id="inpCode" type="text" placeholder="PAIRING CODE" autocomplete="one-time-code" autocapitalize="characters" minlength="4" maxlength="32" required>
      <button id="btnPair" type="submit">Confirm Pairing / 确认配对</button>
    </form>
    <div id="txtStatus" class="status"></div>
  </div>
  <script>
    const form = document.getElementById('pairForm');
    const inp = document.getElementById('inpCode');
    const btn = document.getElementById('btnPair');
    const st = document.getElementById('txtStatus');
    const ERR_MSG = {
      PAIRING_CODE_USED: 'This pairing code has already been used. Generate a new code on the PC.',
      PAIRING_CODE_EXPIRED: 'This pairing code has expired. Generate a new code on the PC.',
      PAIRING_CODE_INVALID: 'Invalid pairing code. Check the code and try again.',
      PAIRING_RATE_LIMITED: 'Too many pairing attempts. Please wait before retrying.'
    };
    let inFlight = false;

    async function submitCode(rawCode) {
      const code = (rawCode || '').trim().toUpperCase();
      if (!code || inFlight) return;
      inFlight = true; btn.disabled = true; st.className = 'status'; st.textContent = 'Pairing...';
      try {
        const res = await fetch('/api/pairing/exchange', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.paired) {
          const nextParam = new URLSearchParams(window.location.search).get('next');
          const safeNext = (nextParam && nextParam.startsWith('/') && !nextParam.startsWith('//')) ? nextParam : '/';
          st.className = 'status ok';
          st.textContent = '✅ Paired! Redirecting...';
          window.location.replace(safeNext);
          return;
        }
        st.className = 'status err'; st.textContent = ERR_MSG[data.error] || data.error || ('Pairing failed (' + res.status + ')');
      } catch (err) { st.className = 'status err'; st.textContent = err.message || 'Network error'; }
      inFlight = false; btn.disabled = false;
    }
    form.addEventListener('submit', (e) => { e.preventDefault(); submitCode(inp.value); });
    const urlCode = new URLSearchParams(window.location.search).get('code');
    if (urlCode && urlCode.trim()) inp.value = urlCode.trim().toUpperCase();
  </script>
</body>
</html>`;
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
  if (pathname === '/ca.crt' || pathname === '/download-ca') return CAPABILITY.ONBOARDING_CA;
  if (pathname === '/api/media-root') return CAPABILITY.ROOT_AND_CATALOG_ADMIN;
  if (pathname === '/api/videos' || pathname === '/video' || pathname === '/sample.mp4') return CAPABILITY.PLAYBACK_READ_STREAM;
  if (pathname === '/api/profiles' || pathname === '/api/profiles/videos' || pathname === '/api/profiles/viewer') {
    return method === 'POST' ? CAPABILITY.PREFERENCE_WRITE : CAPABILITY.PLAYBACK_READ_STREAM;
  }
  if (pathname === '/api/profiles/video' || pathname === '/api/calibration/control') return CAPABILITY.PREFERENCE_WRITE;
  if (pathname === '/api/calibration/events') return CAPABILITY.PLAYBACK_READ_STREAM;
  if (pathname === '/api/telemetry') return method === 'POST' ? CAPABILITY.PLAYBACK_EVENT_REPORT : CAPABILITY.PLAYBACK_READ_STREAM;
  if (pathname === '/api/log') return CAPABILITY.PLAYBACK_EVENT_REPORT;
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
  let pilotEnabled = Boolean(options.enabled);
  const enableTestHeaders = Boolean(options.enableTestHeaders);
  const forcedTestTransport = (options.testTransport === 'https' && !enableTestHeaders) ? 'https' : null;

  let authService = null;
  let historyStore = null;
  let preferenceStore = null;
  let adapter = null;
  let controlledDirectoryManager = options.controlledDirectoryManager || null;
  const trackedSessions = new Map();
  let boundPorts = {
    httpPort: options.httpPort,
    httpsPort: options.httpsPort
  };

  function getControlledDirectoryManager() {
    if (!controlledDirectoryManager && Array.isArray(options.authorizedRoots)) {
      const storageDir = options.storageDir || path.join(options.baseDir || process.cwd(), 'pilot_watch_history');
      controlledDirectoryManager = createControlledDirectoryManager({
        storageDir, authorizedRoots: options.authorizedRoots, initialActiveRoot: options.initialActiveRoot || null,
        admissionsByPath: options.admissionsByPath || {}, failedByPath: options.failedByPath || {},
        onActiveRootChanged: options.onActiveRootChanged || null
      });
    }
    return controlledDirectoryManager;
  }

  function setBoundPorts({ httpPort, httpsPort } = {}) {
    if (httpPort !== undefined) boundPorts.httpPort = httpPort;
    if (httpsPort !== undefined) boundPorts.httpsPort = httpsPort;
  }

  function ensurePilotInitialized() {
    if (!authService) {
      authService = options.authService || createLanAuthService({
        secureCookie: options.secureCookie ?? true,
        ...(options.authOptions || {})
      });
    }
    const storageDir = options.storageDir || path.join(options.baseDir || process.cwd(), 'pilot_watch_history');
    if (!historyStore) {
      historyStore = options.historyStore || createPersistentWatchHistoryStore({ storageDir, ledgerOptions: options.ledgerOptions });
    }
    if (!preferenceStore) {
      preferenceStore = options.preferenceStore || createPreferenceStore({ storageDir });
    }
    if (!adapter) {
      const stashSnapshotProvider = options.stashSnapshotProvider || (() => ({ data: { findScenes: { count: 0, scenes: [] } } }));
      adapter = createWatchHistoryServiceAdapter({
        authService,
        historyStore,
        preferenceStore,
        stashSnapshotProvider,
        rootAvailability: options.rootAvailability || {},
        instanceId: options.instanceId || 'vreconder-pilot'
      });
    }
  }

  if (pilotEnabled) {
    ensurePilotInitialized();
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
      const { reqCtx } = buildRequestContext(req, isHttps);
      if (!isStrictLoopbackAddress(reqCtx.remoteAddress)) {
        sendJson(res, 403, { error: 'PILOT_DISABLED_LAN_DENIED' });
        return { handled: true, allowed: false, auth: null };
      }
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

  function buildWatchSummary() {
    const historyMap = historyStore ? historyStore.toVerifiedHistoryMap() : {};
    const items = [];
    let playedCount = 0;
    let confirmedZeroCount = 0;
    let unknownCount = 0;
    let totalWatchSeconds = 0;

    for (const [assetId, entry] of Object.entries(historyMap)) {
      const status = entry.historyStatus || 'UNKNOWN';
      if (status === 'PLAYED') playedCount += 1;
      else if (status === 'CONFIRMED_ZERO') confirmedZeroCount += 1;
      else unknownCount += 1;

      const sec = Number(entry.totalWatchSeconds) || 0;
      totalWatchSeconds += sec;
      items.push({
        assetId,
        historyStatus: status,
        effectivePlayCount: entry.effectivePlayCount || 0,
        totalWatchSeconds: sec,
        lastPlayedAt: entry.lastPlayedAt ?? null
      });
    }

    return {
      totalAssets: items.length,
      playedCount,
      confirmedZeroCount,
      unknownCount,
      totalWatchSeconds: Math.round(totalWatchSeconds * 10) / 10,
      items
    };
  }

  function countActiveSessions() {
    if (typeof authService?.getActiveSessionsCount === 'function') {
      return authService.getActiveSessionsCount();
    }
    const now = Date.now();
    for (const [sid, expiresAt] of trackedSessions.entries()) {
      if (typeof expiresAt === 'number' && expiresAt <= now) {
        trackedSessions.delete(sid);
      }
    }
    return trackedSessions.size;
  }

  function resolveLanEndpoints(req, isHttps) {
    const candidateLanIps = getLocalIPs();
    const primaryIp = candidateLanIps.find((ip) => ip.startsWith('192.168.')) || candidateLanIps[0] || '127.0.0.1';
    const dynamicPorts = typeof options.getPorts === 'function' ? options.getPorts() : null;

    const rawHttpsPort = boundPorts.httpsPort !== undefined
      ? boundPorts.httpsPort
      : (dynamicPorts?.httpsPort !== undefined ? dynamicPorts.httpsPort : options.httpsPort);
    let httpsPort = (typeof rawHttpsPort === 'number' && rawHttpsPort > 0) ? rawHttpsPort : null;
    if (!httpsPort && rawHttpsPort !== null && isHttps && typeof req.headers?.host === 'string') {
      const portMatch = req.headers.host.match(/:(\d+)$/);
      if (portMatch) httpsPort = Number.parseInt(portMatch[1], 10);
    }
    if (!httpsPort && rawHttpsPort !== null) {
      httpsPort = 8443;
    }

    const rawHttpPort = boundPorts.httpPort !== undefined
      ? boundPorts.httpPort
      : (dynamicPorts?.httpPort !== undefined ? dynamicPorts.httpPort : options.httpPort);
    let httpPort = (typeof rawHttpPort === 'number' && rawHttpPort > 0) ? rawHttpPort : null;
    if (!httpPort && rawHttpPort !== null && !isHttps && typeof req.headers?.host === 'string') {
      const portMatch = req.headers.host.match(/:(\d+)$/);
      if (portMatch) httpPort = Number.parseInt(portMatch[1], 10);
    }
    if (!httpPort && rawHttpPort !== null) {
      httpPort = 8080;
    }

    return {
      primaryIp,
      candidateLanIps,
      httpsPort,
      httpPort,
      pairingUrl: httpsPort ? `https://${primaryIp}:${httpsPort}/pair` : null,
      caOnboardingUrl: httpPort ? `http://${primaryIp}:${httpPort}/` : null
    };
  }

  function buildPreferenceSummary() {
    const items = preferenceStore ? preferenceStore.listPreferences() : [];
    const byAssetId = preferenceStore ? preferenceStore.toExternalPreferencesByAssetId() : {};
    let favoritesCount = 0;
    let dislikedCount = 0;
    for (const item of items) {
      if (item.isFavorite) favoritesCount += 1;
      if (item.isDisliked) dislikedCount += 1;
    }
    return { total: items.length, favoritesCount, dislikedCount, items, byAssetId };
  }

  async function handlePilotRoutes(req, res, pathname, urlObj, isHttps, baseDir) {
    if (pathname === '/api/pilot/status' && req.method === 'GET') {
      sendJson(res, 200, { pilotEnabled });
      return true;
    }

    const { reqView, reqCtx, transport } = buildRequestContext(req, isHttps);

    if (pathname.startsWith('/api/controlled-directory/')) {
      const dirManager = getControlledDirectoryManager();
      if (!isStrictLoopbackAddress(reqCtx.remoteAddress) && pilotEnabled && authService) {
        const auth = authService.authorizeRequest(reqView, { capability: CAPABILITY.PLAYBACK_READ_STREAM, transport });
        reqCtx.isPairedHttps = auth.allowed;
        reqCtx.authStatusCode = auth.statusCode;
        reqCtx.authReason = auth.reason;
      }
      return await handleControlledDirectoryRoute(req, res, pathname, urlObj, reqCtx, dirManager, {
        sendJson, readJsonBody, isStrictLoopbackAddress
      });
    }

    if (pathname === '/api/pilot/toggle' && req.method === 'POST') {
      if (!isStrictLoopbackAddress(reqCtx.remoteAddress)) {
        sendJson(res, 403, { error: 'PC_LOOPBACK_ONLY' });
        return true;
      }
      try {
        const body = await readJsonBody(req);
        if (typeof body.enabled !== 'boolean') {
          sendJson(res, 400, { error: 'INVALID_BODY: enabled boolean required' });
          return true;
        }
        if (body.enabled) {
          ensurePilotInitialized();
        }
        pilotEnabled = body.enabled;
        sendJson(res, 200, { pilotEnabled });
      } catch (err) {
        sendJson(res, 400, { error: err.message });
      }
      return true;
    }

    if (pathname === '/api/pilot/summary' && req.method === 'GET') {
      if (!pilotEnabled) {
        sendJson(res, 200, { pilotEnabled: false });
        return true;
      }
      if (!isStrictLoopbackAddress(reqCtx.remoteAddress)) {
        sendJson(res, 403, { error: 'PC_LOOPBACK_ONLY' });
        return true;
      }
      const endpoints = resolveLanEndpoints(req, isHttps);
      sendJson(res, 200, {
        pilotEnabled: true,
        activeSessionsCount: countActiveSessions(),
        watchSummary: buildWatchSummary(),
        preferences: buildPreferenceSummary(),
        pairingUrl: endpoints.pairingUrl,
        caOnboardingUrl: endpoints.caOnboardingUrl,
        candidateLanIps: endpoints.candidateLanIps
      });
      return true;
    }

    if (!pilotEnabled) {
      return false;
    }

    try {
      if (pathname === '/pair' && req.method === 'GET') {
        const auth = authService.authorizeRequest(reqView, {
          capability: CAPABILITY.PAIRING_EXCHANGE,
          transport
        });
        if (!auth.allowed) {
          sendJson(res, auth.statusCode, { error: auth.reason });
          return true;
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(renderPairingHtml());
        return true;
      }

      if (pathname === '/api/pairing/create' && req.method === 'POST') {
        const result = authService.createPairingCode(reqCtx);
        if (result.allowed) {
          const endpoints = resolveLanEndpoints(req, isHttps);
          const pairingUrl = endpoints.pairingUrl
            ? `${endpoints.pairingUrl}?code=${encodeURIComponent(result.code)}`
            : null;
          sendJson(res, 200, {
            code: result.code,
            expiresAt: result.expiresAt,
            ...(pairingUrl ? { pairingUrl } : {})
          });
        } else {
          sendJson(res, result.statusCode, { error: result.reason });
        }
        return true;
      }

      if (pathname === '/api/pairing/exchange' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = authService.exchangePairingCode(reqCtx, body.code);
        if (result.allowed) {
          trackedSessions.set(result.sessionId, result.expiresAt);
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
          if (body.all) trackedSessions.clear();
          else if (body.sessionId) trackedSessions.delete(body.sessionId);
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

      if (pathname === '/api/preferences' && req.method === 'GET') {
        const { statusCode, payload } = adapter.handlePreferencesListRequest(reqView, { transport });
        sendJson(res, statusCode, payload);
        return true;
      }

      if (pathname === '/api/preferences' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const { statusCode, payload } = adapter.handlePreferenceRequest(reqView, body, { transport });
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
    get pilotEnabled() { return pilotEnabled; },
    get authService() { return authService; },
    get historyStore() { return historyStore; },
    get preferenceStore() { return preferenceStore; },
    get adapter() { return adapter; },
    setBoundPorts,
    handlePilotRoutes,
    authorizeLegacyRoute,
    close
  };
}
