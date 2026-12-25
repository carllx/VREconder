// ============================================================
// Watch History Service Adapter & Isolated HTTP Server
// Wires LAN auth middleware, persistent watch history store,
// Stash GraphQL mapper, and playback queue policy.
// ============================================================

import http from 'node:http';
import { CAPABILITY } from '../server/lan-authority-policy.mjs';
import {
  mapStashGraphQLResponse,
  buildQueueFromStashSnapshot
} from '../catalog/stash-graphql-mapper.mjs';
import { validateEventShape } from './watch-history-ledger-helpers.mjs';

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8', ...extraHeaders });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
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

function buildTestReqView(req, enableTestHeaders) {
  if (!enableTestHeaders) {
    return { reqView: req, transport: 'https' };
  }
  const simAddr = req.headers['x-test-remote-addr'];
  const simTransport = req.headers['x-test-transport'];
  const transport = typeof simTransport === 'string' && simTransport.length > 0
    ? simTransport.toLowerCase()
    : 'https';

  return {
    reqView: {
      headers: req.headers,
      transport,
      socket: {
        remoteAddress: typeof simAddr === 'string' && simAddr.length > 0
          ? simAddr
          : req.socket?.remoteAddress
      }
    },
    transport
  };
}

function buildValidatedEvent(body, validated) {
  const event = {
    eventId: validated.eventId,
    assetId: validated.assetId,
    sessionId: validated.sessionId,
    generation: validated.generation,
    type: validated.type
  };
  if (validated.hasSeq) event.seq = validated.seq;
  if (body.activeDeltaMs !== undefined) event.activeDeltaMs = body.activeDeltaMs;
  if (body.timestamp !== undefined) event.timestamp = body.timestamp;
  if (body.durationSeconds !== undefined) event.durationSeconds = body.durationSeconds;
  return event;
}

function buildQueueWithFavoriteModes(mapped, queueOptions = {}) {
  const requestedMode = queueOptions?.mode;
  if (requestedMode === 'FAVORITES_ONLY') {
    const q = buildQueueFromStashSnapshot(mapped, { ...queueOptions, mode: 'FAVORITES' });
    return Object.freeze({ ...q, mode: 'FAVORITES_ONLY' });
  }
  if (requestedMode === 'FAVORITES_FIRST') {
    const { maxItems, ...restOpts } = queueOptions;
    const q = buildQueueFromStashSnapshot(mapped, { ...restOpts, mode: 'UNWATCHED_FIRST' });
    const favs = q.frozenItems.filter((item) => item.isDisliked !== true && item.isFavorite === true);
    const others = q.frozenItems.filter((item) => item.isDisliked !== true && item.isFavorite !== true);
    let ordered = [...favs, ...others];
    if (typeof maxItems === 'number' && maxItems >= 0) {
      ordered = ordered.slice(0, maxItems);
    }
    return Object.freeze({
      ...q,
      mode: 'FAVORITES_FIRST',
      frozenItems: Object.freeze(ordered),
      currentIndex: ordered.length > 0 ? 0 : -1
    });
  }
  return buildQueueFromStashSnapshot(mapped, queueOptions);
}

/**
 * Creates the service adapter connecting LAN auth, watch history persistence,
 * Stash GraphQL mapping, and playback queue construction.
 */
export function createWatchHistoryServiceAdapter({
  authService,
  historyStore,
  preferenceStore = null,
  stashSnapshotProvider,
  rootAvailability = {},
  instanceId
} = {}) {
  if (!authService || typeof authService.authorizeRequest !== 'function') {
    throw new TypeError('createWatchHistoryServiceAdapter requires an authService with authorizeRequest()');
  }
  if (
    !historyStore ||
    typeof historyStore.recordEvent !== 'function' ||
    typeof historyStore.toVerifiedHistoryMap !== 'function'
  ) {
    throw new TypeError('createWatchHistoryServiceAdapter requires a historyStore with recordEvent() and toVerifiedHistoryMap()');
  }
  if (stashSnapshotProvider === undefined || stashSnapshotProvider === null) {
    throw new TypeError('createWatchHistoryServiceAdapter requires a stashSnapshotProvider');
  }

  async function resolveSnapshotPayload() {
    if (typeof stashSnapshotProvider === 'function') {
      return await stashSnapshotProvider();
    }
    return stashSnapshotProvider;
  }

  function handleWatchEventRequest(req, body, options = {}) {
    const transport = options?.transport ?? req?.transport;
    const auth = authService.authorizeRequest(req, { capability: CAPABILITY.PLAYBACK_EVENT_REPORT, transport });
    if (!auth.allowed) return { statusCode: auth.statusCode, payload: { error: auth.reason } };

    const validated = validateEventShape(body);
    if (!validated.ok) return { statusCode: 400, payload: auth.sanitize({ ok: false, error: validated.reason }) };

    const event = buildValidatedEvent(body, validated);
    let result;
    try {
      result = historyStore.recordEvent(event);
    } catch (err) {
      return { statusCode: 500, payload: auth.sanitize({ ok: false, error: err?.code || 'WATCH_HISTORY_PERSISTENCE_ERROR', message: err?.message || 'Failed to persist watch event' }) };
    }

    if (!result || (!result.accepted && !result.deduplicated)) {
      return { statusCode: 400, payload: auth.sanitize({ ok: false, accepted: false, deduplicated: false, error: result?.reason || 'WATCH_EVENT_REJECTED' }) };
    }

    return {
      statusCode: 200,
      payload: auth.sanitize({
        ok: true,
        accepted: result.accepted,
        deduplicated: result.deduplicated,
        history: {
          assetId: result.assetId,
          historyStatus: result.historyStatus,
          effectivePlayCount: result.effectivePlayCount,
          totalWatchMs: result.totalWatchMs,
          totalWatchSeconds: result.totalWatchSeconds,
          lastPlayedAt: result.lastPlayedAt
        }
      })
    };
  }

  async function handleQueueRequest(req, queueOptions = {}, options = {}) {
    const transport = options?.transport ?? req?.transport;
    const auth = authService.authorizeRequest(req, {
      capability: CAPABILITY.PLAYBACK_READ_STREAM,
      transport
    });
    if (!auth.allowed) {
      return {
        statusCode: auth.statusCode,
        payload: { error: auth.reason }
      };
    }

    try {
      const gqlPayload = await resolveSnapshotPayload();
      const verifiedHistoryByAssetId = historyStore.toVerifiedHistoryMap();
      const externalPreferencesByAssetId = preferenceStore
        ? preferenceStore.toExternalPreferencesByAssetId()
        : {};
      const mapped = mapStashGraphQLResponse(gqlPayload, {
        instanceId,
        rootAvailability,
        verifiedHistoryByAssetId,
        verifiedPrefsByAssetId: externalPreferencesByAssetId,
        externalPreferencesByAssetId
      });
      const queue = buildQueueWithFavoriteModes(mapped, queueOptions);
      return {
        statusCode: 200,
        payload: auth.sanitize({
          ok: true,
          counts: mapped.counts,
          queue
        })
      };
    } catch (err) {
      return {
        statusCode: 500,
        payload: auth.sanitize({
          ok: false,
          error: err?.code || 'QUEUE_BUILD_FAILED',
          message: err?.message || 'Failed to build playback queue'
        })
      };
    }
  }

  function handlePreferenceRequest(req, body, options = {}) {
    const transport = options?.transport ?? req?.transport;
    const auth = authService.authorizeRequest(req, { capability: CAPABILITY.PREFERENCE_WRITE, transport });
    if (!auth.allowed) return { statusCode: auth.statusCode, payload: { error: auth.reason } };
    if (!preferenceStore) return { statusCode: 503, payload: auth.sanitize({ ok: false, error: 'PREFERENCE_STORE_UNAVAILABLE' }) };

    const assetId = typeof body?.assetId === 'string' ? body.assetId.trim() : '';
    if (!assetId) return { statusCode: 400, payload: auth.sanitize({ ok: false, error: 'INVALID_ASSET_ID' }) };

    const favVal = body?.isFavorite !== undefined ? body.isFavorite : body?.favorite;
    const disVal = body?.isDisliked !== undefined ? body.isDisliked : body?.disliked;
    if (favVal === undefined && disVal === undefined) {
      return { statusCode: 400, payload: auth.sanitize({ ok: false, error: 'MISSING_PREFERENCE_FIELD' }) };
    }
    if ((favVal !== undefined && typeof favVal !== 'boolean') || (disVal !== undefined && typeof disVal !== 'boolean')) {
      return { statusCode: 400, payload: auth.sanitize({ ok: false, error: 'INVALID_PREFERENCE_TYPE' }) };
    }
    if (favVal !== undefined) preferenceStore.setFavorite(assetId, favVal);
    if (disVal !== undefined) preferenceStore.setDisliked(assetId, disVal);
    return { statusCode: 200, payload: auth.sanitize({ ok: true, preference: preferenceStore.getPreference(assetId) }) };
  }

  function handlePreferencesListRequest(req, options = {}) {
    const transport = options?.transport ?? req?.transport;
    const auth = authService.authorizeRequest(req, { capability: CAPABILITY.PLAYBACK_READ_STREAM, transport });
    if (!auth.allowed) return { statusCode: auth.statusCode, payload: { error: auth.reason } };
    const preferences = preferenceStore ? preferenceStore.listPreferences() : [];
    const conflictsCount = preferences.filter((p) => p.hasConflict).length;
    return {
      statusCode: 200,
      payload: auth.sanitize({
        ok: true,
        conflictsCount,
        preferences,
        byAssetId: preferenceStore ? preferenceStore.toExternalPreferencesByAssetId() : {}
      })
    };
  }

  return {
    handleWatchEventRequest,
    handleQueueRequest,
    handlePreferenceRequest,
    handlePreferencesListRequest
  };
}

function parseQueueOptionsFromUrl(urlObj) {
  const queueOptions = {};
  const mode = urlObj.searchParams.get('mode');
  if (mode) queueOptions.mode = mode;

  const seedParam = urlObj.searchParams.get('seed');
  if (seedParam !== null && seedParam !== '') {
    const parsedSeed = Number.parseInt(seedParam, 10);
    if (Number.isFinite(parsedSeed)) queueOptions.seed = parsedSeed;
  }

  const maxItemsParam = urlObj.searchParams.get('maxItems');
  if (maxItemsParam !== null && maxItemsParam !== '') {
    const parsedMax = Number.parseInt(maxItemsParam, 10);
    if (Number.isFinite(parsedMax) && parsedMax >= 0) queueOptions.maxItems = parsedMax;
  }

  return queueOptions;
}

/**
 * Isolated Node http.createServer factory for 127.0.0.1:0 E2E testing.
 */
export function createIsolatedWatchHistoryHttpServer({
  authService,
  historyStore,
  preferenceStore = null,
  stashSnapshotProvider,
  rootAvailability = {},
  instanceId,
  enableTestHeaders = true
} = {}) {
  const adapter = createWatchHistoryServiceAdapter({
    authService,
    historyStore,
    preferenceStore,
    stashSnapshotProvider,
    rootAvailability,
    instanceId
  });

  return http.createServer(async (req, res) => {
    const urlObj = new URL(req.url, 'http://127.0.0.1');
    const pathname = urlObj.pathname;
    const { reqView, transport } = buildTestReqView(req, enableTestHeaders);
    const reqCtx = {
      remoteAddress: reqView.socket.remoteAddress,
      transport,
      headers: reqView.headers
    };

    try {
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
          ? sendJson(
              res,
              200,
              { paired: true, sessionId: result.sessionId, expiresAt: result.expiresAt },
              { 'Set-Cookie': result.setCookie }
            )
          : sendJson(res, result.statusCode, { error: result.reason });
      }

      if (pathname === '/api/pairing/revoke' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const result = authService.revokeSession(reqCtx, {
          sessionId: body.sessionId,
          all: Boolean(body.all)
        });
        return result.allowed
          ? sendJson(res, 200, { revoked: true, revokedCount: result.revokedCount })
          : sendJson(res, result.statusCode, { error: result.reason });
      }

      if (pathname === '/api/watch-events' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const { statusCode, payload } = adapter.handleWatchEventRequest(reqView, body, { transport });
        return sendJson(res, statusCode, payload);
      }

      if (pathname === '/api/queue' && req.method === 'GET') {
        const queueOptions = parseQueueOptionsFromUrl(urlObj);
        const { statusCode, payload } = await adapter.handleQueueRequest(reqView, queueOptions, { transport });
        return sendJson(res, statusCode, payload);
      }

      if (pathname === '/api/preferences' && req.method === 'GET') {
        const { statusCode, payload } = adapter.handlePreferencesListRequest(reqView, { transport });
        return sendJson(res, statusCode, payload);
      }

      if (pathname === '/api/preferences' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const { statusCode, payload } = adapter.handlePreferenceRequest(reqView, body, { transport });
        return sendJson(res, statusCode, payload);
      }

      return sendJson(res, 404, { error: 'Not Found' });
    } catch (err) {
      return sendJson(res, 400, { error: err.message });
    }
  });
}
