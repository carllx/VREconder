// ============================================================
// Watch History Service Adapter E2E HTTP Integration Tests
// Tests real 127.0.0.1:0 HTTP pipeline:
// LAN Auth -> Watch Event Ingestion -> Persistent WAL/Checkpoint ->
// Stash GraphQL Mapper -> Playback Queue Ordering -> Restart Recovery
// ============================================================

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createLanAuthService } from './src/server/lan-auth-middleware.mjs';
import { createPersistentWatchHistoryStore } from './src/telemetry/watch-history-persistence.mjs';
import {
  createWatchHistoryServiceAdapter,
  createIsolatedWatchHistoryHttpServer
} from './src/telemetry/watch-history-service-adapter.mjs';
import { HISTORY_STATUS, QUEUE_MODE } from './src/catalog/stash-graphql-mapper.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = path.join(__dirname, 'fixtures', 'stash-v0.32.1', 'final_findScenes.json');
const INSTANCE_ID = 'stash-v0.32.1-e2e';
const PHONE_ADDR = '192.168.1.55';

const ROOT_AVAILABILITY = {
  root_a: { basePath: '<EXP_ROOT>\\media_root_a', accessible: true },
  root_b: { basePath: '<EXP_ROOT>\\media_root_b', accessible: true }
};

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  [PASS] ${name}`);
    passed++;
  } catch (err) {
    console.error(`  [FAIL] ${name}: ${err.stack || err.message}`);
    failed++;
  }
}

function httpRequest(port, { method = 'GET', path: reqPath = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const reqHeaders = { ...headers };
    if (payload !== null && !reqHeaders['Content-Type']) {
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers: reqHeaders
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          if ((res.headers['content-type'] || '').includes('application/json')) {
            try {
              json = JSON.parse(text);
            } catch {
              json = null;
            }
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function extractSessionCookie(setCookieHeader) {
  const first = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
  assert.ok(typeof first === 'string' && first.includes('vre_session='), 'Expected vre_session Set-Cookie');
  return first.split(';')[0];
}

async function withServer(serverOptions, fn) {
  const server = createIsolatedWatchHistoryHttpServer(serverOptions);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    await fn(port);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function pairPhone(port) {
  const createRes = await httpRequest(port, { method: 'POST', path: '/api/pairing/create' });
  assert.equal(createRes.status, 200);
  assert.ok(createRes.json?.code);

  const exchangeRes = await httpRequest(port, {
    method: 'POST',
    path: '/api/pairing/exchange',
    headers: { 'x-test-remote-addr': PHONE_ADDR },
    body: { code: createRes.json.code }
  });
  assert.equal(exchangeRes.status, 200);
  assert.equal(exchangeRes.json.paired, true);
  return {
    cookie: extractSessionCookie(exchangeRes.headers['set-cookie']),
    sessionId: exchangeRes.json.sessionId
  };
}

console.log('=== RUNNING WATCH HISTORY SERVICE ADAPTER E2E TESTS ===\n');

const finalScenes = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8'));
const targetAssetId = `stash:${INSTANCE_ID}:file:1`;

await test('1. Full E2E HTTP pipeline: unpaired reject, pairing, watch events, UNWATCHED_FIRST reorder, and restart persistence', async () => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vre-wh-e2e-'));
  try {
    const authService1 = createLanAuthService({ secureCookie: false });
    const historyStore1 = createPersistentWatchHistoryStore({ storageDir });
    const serverOpts1 = {
      authService: authService1,
      historyStore: historyStore1,
      stashSnapshotProvider: () => finalScenes,
      rootAvailability: ROOT_AVAILABILITY,
      instanceId: INSTANCE_ID
    };

    let initialQueueIds = [];
    let reorderedQueueIds = [];

    await withServer(serverOpts1, async (port) => {
      // 1. Unpaired phone requests rejected with 401
      const unauthEvent = await httpRequest(port, {
        method: 'POST',
        path: '/api/watch-events',
        headers: { 'x-test-remote-addr': PHONE_ADDR },
        body: {
          eventId: 'evt-unauth-1',
          assetId: targetAssetId,
          sessionId: 'sess-1',
          generation: 1,
          type: 'OPEN'
        }
      });
      assert.equal(unauthEvent.status, 401);

      const unauthQueue = await httpRequest(port, {
        method: 'GET',
        path: `/api/queue?mode=${QUEUE_MODE.UNWATCHED_FIRST}`,
        headers: { 'x-test-remote-addr': PHONE_ADDR }
      });
      assert.equal(unauthQueue.status, 401);

      // 2. PC creates pairing code -> phone exchanges for session cookie
      const { cookie, sessionId: authSessionId } = await pairPhone(port);
      const phoneHeaders = { 'x-test-remote-addr': PHONE_ADDR, Cookie: cookie };

      // Verify initial queue has targetAssetId at index 0 as UNKNOWN
      const initialQueueRes = await httpRequest(port, {
        method: 'GET',
        path: `/api/queue?mode=${QUEUE_MODE.UNWATCHED_FIRST}`,
        headers: phoneHeaders
      });
      assert.equal(initialQueueRes.status, 200);
      assert.equal(initialQueueRes.json.ok, true);
      initialQueueIds = initialQueueRes.json.queue.frozenItems.map((i) => i.assetId);
      assert.equal(initialQueueIds[0], targetAssetId, 'Target asset should initially be first in UNWATCHED_FIRST');
      assert.equal(initialQueueRes.json.queue.frozenItems[0].historyStatus, HISTORY_STATUS.UNKNOWN);

      // 3. Phone reports OPEN + PLAY + WATCH_TICK events over HTTP -> effective play accumulated
      const events = [
        { eventId: 'e2e-ev-0', assetId: targetAssetId, sessionId: 'play-sess-1', generation: 1, seq: 0, type: 'OPEN', timestamp: 1700000000000 },
        { eventId: 'e2e-ev-1', assetId: targetAssetId, sessionId: 'play-sess-1', generation: 1, seq: 1, type: 'PLAY', timestamp: 1700000001000 },
        { eventId: 'e2e-ev-2', assetId: targetAssetId, sessionId: 'play-sess-1', generation: 1, seq: 2, type: 'WATCH_TICK', activeDeltaMs: 12000, timestamp: 1700000013000 },
        { eventId: 'e2e-ev-3', assetId: targetAssetId, sessionId: 'play-sess-1', generation: 1, seq: 3, type: 'WATCH_TICK', activeDeltaMs: 12000, timestamp: 1700000025000 },
        { eventId: 'e2e-ev-4', assetId: targetAssetId, sessionId: 'play-sess-1', generation: 1, seq: 4, type: 'WATCH_TICK', activeDeltaMs: 12000, timestamp: 1700000037000 }
      ];

      let lastEventRes = null;
      for (const ev of events) {
        lastEventRes = await httpRequest(port, {
          method: 'POST',
          path: '/api/watch-events',
          headers: phoneHeaders,
          body: ev
        });
        assert.equal(lastEventRes.status, 200);
        assert.equal(lastEventRes.json.ok, true);
        assert.equal(lastEventRes.json.accepted, true);
        assert.equal(lastEventRes.json.deduplicated, false);
      }

      assert.equal(lastEventRes.json.history.assetId, targetAssetId);
      assert.equal(lastEventRes.json.history.historyStatus, HISTORY_STATUS.PLAYED);
      assert.equal(lastEventRes.json.history.effectivePlayCount, 1);
      assert.equal(lastEventRes.json.history.totalWatchMs, 36000);

      // Duplicate eventId is deduplicated cleanly
      const dupRes = await httpRequest(port, {
        method: 'POST',
        path: '/api/watch-events',
        headers: phoneHeaders,
        body: events[4]
      });
      assert.equal(dupRes.status, 200);
      assert.equal(dupRes.json.accepted, false);
      assert.equal(dupRes.json.deduplicated, true);
      assert.equal(dupRes.json.history.effectivePlayCount, 1);

      // 4. Queue re-ordered (UNWATCHED_FIRST: played asset moves behind UNKNOWN assets)
      const reorderedRes = await httpRequest(port, {
        method: 'GET',
        path: `/api/queue?mode=${QUEUE_MODE.UNWATCHED_FIRST}`,
        headers: phoneHeaders
      });
      assert.equal(reorderedRes.status, 200);
      const itemsAfter = reorderedRes.json.queue.frozenItems;
      reorderedQueueIds = itemsAfter.map((i) => i.assetId);
      assert.notEqual(reorderedQueueIds[0], targetAssetId, 'Played asset must move behind UNKNOWN assets');
      assert.equal(reorderedQueueIds[reorderedQueueIds.length - 1], targetAssetId, 'Played asset should be last after UNKNOWN assets');
      const playedEntry = itemsAfter[itemsAfter.length - 1];
      assert.equal(playedEntry.historyStatus, HISTORY_STATUS.PLAYED);
      assert.equal(playedEntry.effectivePlayCount, 1);

      // Revoking session blocks further phone requests
      const revokeRes = await httpRequest(port, {
        method: 'POST',
        path: '/api/pairing/revoke',
        body: { sessionId: authSessionId }
      });
      assert.equal(revokeRes.status, 200);
      const postRevokeQueue = await httpRequest(port, {
        method: 'GET',
        path: `/api/queue?mode=${QUEUE_MODE.UNWATCHED_FIRST}`,
        headers: phoneHeaders
      });
      assert.equal(postRevokeQueue.status, 401);
    });

    // 5. Simulated server restart (new historyStore + new http server on same temp storageDir)
    const authService2 = createLanAuthService({ secureCookie: false });
    const historyStore2 = createPersistentWatchHistoryStore({ storageDir });
    const serverOpts2 = {
      authService: authService2,
      historyStore: historyStore2,
      stashSnapshotProvider: () => finalScenes,
      rootAvailability: ROOT_AVAILABILITY,
      instanceId: INSTANCE_ID
    };

    await withServer(serverOpts2, async (port) => {
      const { cookie } = await pairPhone(port);
      const phoneHeaders = { 'x-test-remote-addr': PHONE_ADDR, Cookie: cookie };

      const restartQueueRes = await httpRequest(port, {
        method: 'GET',
        path: `/api/queue?mode=${QUEUE_MODE.UNWATCHED_FIRST}`,
        headers: phoneHeaders
      });
      assert.equal(restartQueueRes.status, 200);
      const restartItems = restartQueueRes.json.queue.frozenItems;
      const restartIds = restartItems.map((i) => i.assetId);

      assert.deepEqual(restartIds, reorderedQueueIds, 'Queue order must be preserved across server restart');
      const preservedEntry = restartItems[restartItems.length - 1];
      assert.equal(preservedEntry.assetId, targetAssetId);
      assert.equal(preservedEntry.historyStatus, HISTORY_STATUS.PLAYED);
      assert.equal(preservedEntry.effectivePlayCount, 1);
      assert.equal(preservedEntry.totalWatchSeconds, 36);
    });
  } finally {
    fs.rmSync(storageDir, { recursive: true, force: true });
  }
});

await test('2. Validation & failure modes: 400 on invalid event, 403 on HTTP transport, 500 on persistence failure', async () => {
  const authService = createLanAuthService({ secureCookie: false });
  const failingStore = {
    recordEvent() {
      const err = new Error('Simulated disk full on C:\\SecretHostPath\\ledger.journal.ndjson');
      err.code = 'ENOSPC';
      throw err;
    },
    toVerifiedHistoryMap() {
      return {};
    }
  };

  await withServer(
    {
      authService,
      historyStore: failingStore,
      stashSnapshotProvider: finalScenes,
      rootAvailability: ROOT_AVAILABILITY,
      instanceId: INSTANCE_ID
    },
    async (port) => {
      const { cookie } = await pairPhone(port);

      // HTTP non-onboarding transport rejected with 403
      const httpTransportRes = await httpRequest(port, {
        method: 'GET',
        path: `/api/queue?mode=${QUEUE_MODE.UNWATCHED_FIRST}`,
        headers: { 'x-test-remote-addr': PHONE_ADDR, 'x-test-transport': 'http', Cookie: cookie }
      });
      assert.equal(httpTransportRes.status, 403);

      // Invalid event payload rejected with 400
      const invalidEvRes = await httpRequest(port, {
        method: 'POST',
        path: '/api/watch-events',
        headers: { 'x-test-remote-addr': PHONE_ADDR, Cookie: cookie },
        body: { eventId: 'bad-1', assetId: targetAssetId }
      });
      assert.equal(invalidEvRes.status, 400);
      assert.equal(invalidEvRes.json.ok, false);

      // Persistence failure returns 500 without false success and sanitizes host path
      const failRes = await httpRequest(port, {
        method: 'POST',
        path: '/api/watch-events',
        headers: { 'x-test-remote-addr': PHONE_ADDR, Cookie: cookie },
        body: {
          eventId: 'fail-ev-1',
          assetId: targetAssetId,
          sessionId: 'sess-fail',
          generation: 1,
          type: 'OPEN'
        }
      });
      assert.equal(failRes.status, 500);
      assert.equal(failRes.json.ok, false);
      assert.equal(failRes.json.error, 'ENOSPC');
      assert.ok(!failRes.text.includes('C:\\SecretHostPath'), 'Host path must be sanitized from error response');
    }
  );
});

await test('3. Direct adapter API sanity check (createWatchHistoryServiceAdapter)', async () => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vre-wh-adapter-'));
  try {
    const authService = createLanAuthService();
    const historyStore = createPersistentWatchHistoryStore({ storageDir });
    const adapter = createWatchHistoryServiceAdapter({
      authService,
      historyStore,
      stashSnapshotProvider: finalScenes,
      rootAvailability: ROOT_AVAILABILITY,
      instanceId: INSTANCE_ID
    });

    const unauth = adapter.handleWatchEventRequest(
      { headers: {}, socket: { remoteAddress: PHONE_ADDR }, transport: 'https' },
      { eventId: 'x', assetId: targetAssetId, sessionId: 's', generation: 1, type: 'OPEN' }
    );
    assert.equal(unauth.statusCode, 401);

    const queueLoopback = await adapter.handleQueueRequest(
      { headers: {}, socket: { remoteAddress: '127.0.0.1' }, transport: 'https' },
      { mode: QUEUE_MODE.UNWATCHED_FIRST }
    );
    assert.equal(queueLoopback.statusCode, 200);
    assert.equal(queueLoopback.payload.ok, true);
    assert.ok(queueLoopback.payload.queue.frozenItems.length > 0);
  } finally {
    fs.rmSync(storageDir, { recursive: true, force: true });
  }
});

console.log(`\n=== SUMMARY: ${passed} passed, ${failed} failed ===`);
if (failed > 0) process.exitCode = 1;
