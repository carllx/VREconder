// ============================================================================
// Pilot Trial Threshold E2E Verification Suite
// Verifies the normal startup path:
//   createPersistentWatchHistoryStore (default options -> trial threshold)
//   -> createWatchHistoryServiceAdapter / HTTP server
//   -> mapStashGraphQLResponse -> buildQueueFromStashSnapshot
//   AND WatchEventCollector -> real fetch()
// ============================================================================

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createLanAuthService } from './src/server/lan-auth-middleware.mjs';
import { createPersistentWatchHistoryStore } from './src/telemetry/watch-history-persistence.mjs';
import {
  createIsolatedWatchHistoryHttpServer
} from './src/telemetry/watch-history-service-adapter.mjs';
import {
  mapStashGraphQLResponse,
  buildQueueFromStashSnapshot,
  HISTORY_STATUS,
  QUEUE_MODE
} from './src/catalog/stash-graphql-mapper.mjs';
import { WatchEventCollector } from './src/media/watch-event-collector.js';
import { computeTrialEffectiveThresholdMs } from './src/telemetry/watch-history-ledger-helpers.mjs';

const INSTANCE_ID = 'pilot-trial-e2e';
const PHONE_ADDR = '192.168.1.77';
const ROOT_AVAILABILITY = {
  root_a: { basePath: '<EXP_ROOT>\\media_root_a', accessible: true }
};

function makeScene(id, fileId, relPath, durationSeconds) {
  return {
    id,
    title: `Scene ${id}`,
    code: '',
    date: null,
    production_date: null,
    rating100: null,
    organized: false,
    o_counter: 0,
    created_at: '2026-12-25T18:29:59+08:00',
    updated_at: '2026-12-25T18:29:59+08:00',
    last_played_at: null,
    resume_time: 0,
    play_duration: 0,
    play_count: 0,
    play_history: [],
    custom_fields: {},
    tags: [],
    groups: [],
    files: [
      {
        id: fileId,
        path: `<EXP_ROOT>\\media_root_a\\${relPath}`,
        basename: path.basename(relPath),
        size: 10000 + Number(fileId),
        duration: durationSeconds,
        width: 1920,
        height: 1080,
        format: 'mp4',
        video_codec: 'h264',
        audio_codec: 'aac',
        frame_rate: 30,
        bit_rate: 5000000,
        mod_time: '2026-12-25T18:28:53+08:00',
        created_at: '2026-12-25T18:29:59+08:00',
        updated_at: '2026-12-25T18:29:59+08:00',
        fingerprints: [{ type: 'oshash', value: `0000000000000${fileId}` }],
        parent_folder: { id: '1', path: '<EXP_ROOT>\\media_root_a' }
      }
    ]
  };
}

function buildSnapshot() {
  return {
    findScenes: {
      count: 5,
      scenes: [
        makeScene('s-short', '101', 'clips\\short_4s.mp4', 4),
        makeScene('s-med', '102', 'clips\\medium_40s.mp4', 40),
        makeScene('s-long', '103', 'clips\\long_300s.mp4', 300),
        makeScene('s-unk', '104', 'clips\\unknown_dur.mp4', null),
        makeScene('s-plain', '105', 'clips\\plain_bind.mp4', 40)
      ]
    }
  };
}

async function pairPhone(baseUrl) {
  const createRes = await fetch(`${baseUrl}/api/pairing/create`, { method: 'POST' });
  assert.equal(createRes.status, 200);
  const { code } = await createRes.json();
  const exchangeRes = await fetch(`${baseUrl}/api/pairing/exchange`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-test-remote-addr': PHONE_ADDR },
    body: JSON.stringify({ code })
  });
  assert.equal(exchangeRes.status, 200);
  const setCookie = exchangeRes.headers.get('set-cookie');
  assert.ok(setCookie && setCookie.includes('vre_session='));
  return setCookie.split(';')[0];
}

function makeAuthedFetch(cookie) {
  return (url, init = {}) => {
    const headers = {
      ...(init.headers || {}),
      Cookie: cookie,
      'x-test-remote-addr': PHONE_ADDR
    };
    return fetch(url, { ...init, headers });
  };
}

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

console.log('=== RUNNING PILOT TRIAL THRESHOLD E2E TEST SUITE ===\n');

await test('1. Normal startup path: short (4s->3200ms), medium (40s->10000ms), long (300s->30000ms), unknown (->30000ms)', async () => {
  assert.equal(computeTrialEffectiveThresholdMs(4), 3200);
  assert.equal(computeTrialEffectiveThresholdMs(40), 10000);
  assert.equal(computeTrialEffectiveThresholdMs(300), 30000);
  assert.equal(computeTrialEffectiveThresholdMs(null), 30000);

  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vre-trial-e2e-'));
  const snapshot = buildSnapshot();
  const authService = createLanAuthService({ secureCookie: false });
  // Normal startup path: default options (NO explicit ledgerOptions / thresholdResolver)
  const historyStore = createPersistentWatchHistoryStore({ storageDir });

  const server = createIsolatedWatchHistoryHttpServer({
    authService,
    historyStore,
    stashSnapshotProvider: () => snapshot,
    rootAvailability: ROOT_AVAILABILITY,
    instanceId: INSTANCE_ID
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const cookie = await pairPhone(baseUrl);
    const authedFetch = makeAuthedFetch(cookie);
    let now = 1_700_000_000_000;

    const collector = new WatchEventCollector({
      enabled: true,
      endpoint: `${baseUrl}/api/watch-events`,
      sessionId: 'sess-trial-1',
      tickIntervalMs: 500,
      nowFn: () => now,
      fetchFn: authedFetch,
      windowObj: null
    });

    const shortId = `stash:${INSTANCE_ID}:file:101`;
    const medId = `stash:${INSTANCE_ID}:file:102`;
    const longId = `stash:${INSTANCE_ID}:file:103`;
    const unkId = `stash:${INSTANCE_ID}:file:104`;

    // --- Short clip (4s -> threshold 3200ms) ---
    collector.open(shortId, 1, { durationSeconds: 4 });
    collector.onPlay();
    now += 3000;
    collector.onTimeUpdate(3);
    await collector.flush();
    assert.equal(collector.getQueueLength(), 0);

    let snap = historyStore.getAssetHistory(shortId);
    assert.equal(snap.historyStatus, HISTORY_STATUS.CONFIRMED_ZERO);
    assert.equal(snap.effectivePlayCount, 0);
    assert.equal(snap.totalWatchMs, 3000);

    now += 200;
    collector.onPause(); // flushes 200ms tick -> total 3200ms
    await collector.flush();
    snap = historyStore.getAssetHistory(shortId);
    assert.equal(snap.historyStatus, HISTORY_STATUS.PLAYED);
    assert.equal(snap.effectivePlayCount, 1);
    assert.equal(snap.totalWatchMs, 3200);

    // --- Medium clip (40s -> threshold 10000ms) ---
    collector.open(medId, 2, { durationSeconds: 40 });
    collector.onPlay();
    now += 9000;
    collector.onTimeUpdate(9);
    await collector.flush();
    snap = historyStore.getAssetHistory(medId);
    assert.equal(snap.historyStatus, HISTORY_STATUS.CONFIRMED_ZERO);
    assert.equal(snap.effectivePlayCount, 0);

    now += 1000;
    collector.onTimeUpdate(10);
    await collector.flush();
    snap = historyStore.getAssetHistory(medId);
    assert.equal(snap.historyStatus, HISTORY_STATUS.PLAYED);
    assert.equal(snap.effectivePlayCount, 1);

    // --- Long clip (300s -> capped at 30000ms) ---
    collector.open(longId, 3, { durationSeconds: 300 });
    collector.onPlay();
    now += 14500;
    collector.onTimeUpdate(14.5);
    now += 14500;
    collector.onTimeUpdate(29);
    await collector.flush();
    snap = historyStore.getAssetHistory(longId);
    assert.equal(snap.historyStatus, HISTORY_STATUS.CONFIRMED_ZERO);
    assert.equal(snap.effectivePlayCount, 0);
    assert.equal(snap.totalWatchMs, 29000);

    now += 1000;
    collector.onTimeUpdate(30);
    await collector.flush();
    snap = historyStore.getAssetHistory(longId);
    assert.equal(snap.historyStatus, HISTORY_STATUS.PLAYED);
    assert.equal(snap.effectivePlayCount, 1);

    // --- Unknown duration (null -> 30000ms) ---
    collector.open(unkId, 4);
    collector.onPlay();
    now += 14500;
    collector.onTimeUpdate(14.5);
    now += 14500;
    collector.onTimeUpdate(29);
    await collector.flush();
    snap = historyStore.getAssetHistory(unkId);
    assert.equal(snap.historyStatus, HISTORY_STATUS.CONFIRMED_ZERO);
    assert.equal(snap.effectivePlayCount, 0);

    now += 1000;
    collector.onTimeUpdate(30);
    await collector.flush();
    snap = historyStore.getAssetHistory(unkId);
    assert.equal(snap.historyStatus, HISTORY_STATUS.PLAYED);
    assert.equal(snap.effectivePlayCount, 1);

    // Verify mapped queue reflects all 4 PLAYED and 1 UNKNOWN (s-plain)
    const queueRes = await authedFetch(`${baseUrl}/api/queue?mode=${QUEUE_MODE.UNWATCHED_FIRST}`);
    assert.equal(queueRes.status, 200);
    const queueJson = await queueRes.json();
    assert.equal(queueJson.ok, true);
    assert.equal(queueJson.queue.frozenItems[0].assetId, `stash:${INSTANCE_ID}:file:105`);
    assert.equal(queueJson.queue.frozenItems[0].historyStatus, HISTORY_STATUS.UNKNOWN);

    // Direct mapper + queue builder check with historyStore.toVerifiedHistoryMap()
    const mapped = mapStashGraphQLResponse(snapshot, {
      instanceId: INSTANCE_ID,
      rootAvailability: ROOT_AVAILABILITY,
      verifiedHistoryByAssetId: historyStore.toVerifiedHistoryMap()
    });
    const builtQueue = buildQueueFromStashSnapshot(mapped, { mode: QUEUE_MODE.UNWATCHED_FIRST });
    assert.equal(builtQueue.frozenItems[0].assetId, `stash:${INSTANCE_ID}:file:105`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(storageDir, { recursive: true, force: true });
  }
});

await test('2. Pause, seek jump, fast generation switching, replay (gen 2), stream.durationSeconds propagation, and assetId binding', async () => {
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vre-trial-e2e-2-'));
  const snapshot = buildSnapshot();
  const authService = createLanAuthService({ secureCookie: false });
  const historyStore = createPersistentWatchHistoryStore({ storageDir });

  const server = createIsolatedWatchHistoryHttpServer({
    authService,
    historyStore,
    stashSnapshotProvider: () => snapshot,
    rootAvailability: ROOT_AVAILABILITY,
    instanceId: INSTANCE_ID
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const cookie = await pairPhone(baseUrl);
    const authedFetch = makeAuthedFetch(cookie);
    let now = 1_700_000_100_000;

    const collector = new WatchEventCollector({
      enabled: true,
      endpoint: `${baseUrl}/api/watch-events`,
      sessionId: 'sess-trial-2',
      tickIntervalMs: 500,
      nowFn: () => now,
      fetchFn: authedFetch,
      windowObj: null
    });

    const shortId = `stash:${INSTANCE_ID}:file:101`;
    const plainPath = 'clips/plain_bind.mp4';
    const boundStashId = `stash:${INSTANCE_ID}:file:105`;

    // Gen 1: pause + seek jump must NOT count toward 3200ms threshold
    collector.open(shortId, 1, { durationSeconds: 4 });
    collector.onPlay();
    now += 1500;
    collector.onPause();
    now += 20000; // spent paused -> ignored
    collector.onPlay();
    collector.onSeeking();
    now += 15000; // spent seeking -> ignored
    collector.onSeeked();
    now += 1700;
    collector.onTimeUpdate(3.2); // 1500 + 1700 = 3200ms -> PLAYED:1
    await collector.flush();
    assert.equal(historyStore.getAssetHistory(shortId).effectivePlayCount, 1);
    assert.equal(historyStore.getAssetHistory(shortId).totalWatchMs, 3200);

    // Fast switch to plainPath (gen 2) then back to shortId (gen 3) for replay
    collector.open(plainPath, 2, { durationSeconds: 40 });
    collector.onPlay();
    now += 10000;
    collector.onTimeUpdate(10); // plainPath -> PLAYED:1

    // Replay shortId on generation 3 -> earns 2nd play
    collector.open(shortId, 3, { durationSeconds: 4 });
    collector.onPlay();
    now += 3200;
    collector.onTimeUpdate(3.2);
    collector.close();
    await collector.flush();

    const shortSnap = historyStore.getAssetHistory(shortId);
    assert.equal(shortSnap.effectivePlayCount, 2);
    assert.equal(shortSnap.totalWatchMs, 6400);

    // Verify plainPath stats never bleed into boundStashId (stash:pilot-trial-e2e:file:105)
    assert.equal(historyStore.getAssetHistory(plainPath).effectivePlayCount, 1);
    assert.equal(historyStore.getAssetHistory(boundStashId).historyStatus, HISTORY_STATUS.UNKNOWN);
    assert.equal(historyStore.getAssetHistory(boundStashId).effectivePlayCount, 0);

    // Verify stream.durationSeconds stored from OPEN resolves subsequent WATCH_TICK without durationSeconds
    const openRes = await authedFetch(`${baseUrl}/api/watch-events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        eventId: 'raw-open-1',
        assetId: boundStashId,
        sessionId: 'sess-raw',
        generation: 1,
        seq: 0,
        type: 'OPEN',
        durationSeconds: 4,
        timestamp: now
      })
    });
    assert.equal(openRes.status, 200);
    const tickRes = await authedFetch(`${baseUrl}/api/watch-events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        eventId: 'raw-tick-1',
        assetId: boundStashId,
        sessionId: 'sess-raw',
        generation: 1,
        seq: 1,
        type: 'WATCH_TICK',
        activeDeltaMs: 3200,
        timestamp: now + 3200
      })
    });
    assert.equal(tickRes.status, 200);
    const tickJson = await tickRes.json();
    assert.equal(tickJson.history.historyStatus, HISTORY_STATUS.PLAYED);
    assert.equal(tickJson.history.effectivePlayCount, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(storageDir, { recursive: true, force: true });
  }
});

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
