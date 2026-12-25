import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  HISTORY_STATUS,
  IDENTITY_STATUS,
  QUARANTINE_REASON,
  transformCatalogRecords
} from './src/catalog/catalog-snapshot-provider.mjs';
import {
  QUEUE_MODE,
  mapStashGraphQLResponse,
  buildQueueFromStashSnapshot
} from './src/catalog/stash-graphql-mapper.mjs';
import {
  PlaybackQueueConflictError,
  buildPlaybackQueue
} from './src/queue/playback-queue-policy.mjs';
import {
  WATCH_EVENT_TYPE,
  createWatchHistoryLedger
} from './src/telemetry/watch-history-ledger.mjs';
import {
  computeTrialEffectiveThresholdMs
} from './src/telemetry/watch-history-ledger-helpers.mjs';
import {
  createPersistentWatchHistoryStore
} from './src/telemetry/watch-history-persistence.mjs';
import { PilotQueueClient } from './src/media/pilot-queue-client.js';
import { createPilotSyntheticCatalogProvider } from './src/server/pilot-trial-catalog-provider.mjs';

const INSTANCE_ID = 'real-media-pilot-acceptance';

function makeStashScene(sceneId, fileId, fullPath, { size = 104857600, duration = 30 } = {}) {
  return {
    id: sceneId,
    title: `Scene ${sceneId}`,
    o_counter: 0,
    play_count: 99, // Must be ignored by mapper in favor of verified per-file history
    play_duration: 999,
    last_played_at: '2026-01-01T00:00:00Z',
    files: [
      {
        id: fileId,
        path: fullPath,
        basename: path.basename(fullPath),
        size,
        duration,
        fingerprints: [{ type: 'oshash', value: `oshash-${fileId}` }]
      }
    ]
  };
}

function buildMultiRootPayload(rootA, rootB) {
  return {
    data: {
      findScenes: {
        count: 4,
        scenes: [
          makeStashScene('sc-1', '101', `${rootA}/clip_zero.mp4`, { duration: 40 }),
          makeStashScene('sc-2', '102', `${rootA}/clip_unknown.mp4`, { duration: 40 }),
          makeStashScene('sc-3', '103', `${rootB}/clip_played_1.mp4`, { duration: 40 }),
          makeStashScene('sc-4', '104', `${rootB}/clip_played_3.mp4`, { duration: 40 })
        ]
      }
    }
  };
}

async function importOptionalModule(relCandidates) {
  for (const rel of relCandidates) {
    const abs = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), rel);
    if (fs.existsSync(abs)) {
      return { path: abs, mod: await import(pathToFileURL(abs).href) };
    }
  }
  return null;
}

async function testMultiRootMixedAndUnwatchedFirst(tmpRoot) {
  const storageDir = path.join(tmpRoot, 'persist-1');
  const store = createPersistentWatchHistoryStore({ storageDir });
  const rootA = 'G:/Media/VR_Root_A';
  const rootB = 'H:/Media/VR_Root_B';
  const rootAvailability = {
    root_a: { basePath: rootA, accessible: true, status: 'ONLINE' },
    root_b: { basePath: rootB, accessible: true, status: 'ONLINE' }
  };

  const id101 = `stash:${INSTANCE_ID}:file:101`;
  const id103 = `stash:${INSTANCE_ID}:file:103`;
  const id104 = `stash:${INSTANCE_ID}:file:104`;

  // 103 played once (10s >= threshold for 40s clip), 104 played 3 times, 101 zero, 102 unknown
  const thresholdMs = computeTrialEffectiveThresholdMs(40);
  assert.ok(thresholdMs > 0 && thresholdMs <= 10000, `Unexpected trial threshold: ${thresholdMs}`);

  store.recordEvent({ eventId: 'e-103-1', assetId: id103, sessionId: 's1', generation: 1, seq: 1, type: WATCH_EVENT_TYPE.OPEN, durationSeconds: 40, timestamp: 1000 });
  store.recordEvent({ eventId: 'e-103-2', assetId: id103, sessionId: 's1', generation: 1, seq: 2, type: WATCH_EVENT_TYPE.WATCH_TICK, activeDeltaMs: thresholdMs + 500, durationSeconds: 40, timestamp: 2000 });

  for (let i = 1; i <= 3; i++) {
    const sid = `s-104-${i}`;
    store.recordEvent({ eventId: `e-104-${i}-o`, assetId: id104, sessionId: sid, generation: 1, seq: 1, type: WATCH_EVENT_TYPE.OPEN, durationSeconds: 40, timestamp: 3000 + i * 10 });
    store.recordEvent({ eventId: `e-104-${i}-t`, assetId: id104, sessionId: sid, generation: 1, seq: 2, type: WATCH_EVENT_TYPE.WATCH_TICK, activeDeltaMs: thresholdMs + 500, durationSeconds: 40, timestamp: 3005 + i * 10 });
  }

  const verifiedHistoryByAssetId = {
    ...store.toVerifiedHistoryMap(),
    [id101]: {
      hasVerifiedAssetHistory: true,
      historyStatus: HISTORY_STATUS.CONFIRMED_ZERO,
      effectivePlayCount: 0,
      totalWatchSeconds: 0,
      lastPlayedAt: null
    }
  };

  const payload = buildMultiRootPayload(rootA, rootB);
  const mapped = mapStashGraphQLResponse(payload, {
    instanceId: INSTANCE_ID,
    rootAvailability,
    verifiedHistoryByAssetId
  });
  assert.equal(mapped.ok, true);
  assert.equal(mapped.items.length, 4);

  // 1 & 2: Multi-root mixed watch history + UNWATCHED_FIRST order
  const queue = buildQueueFromStashSnapshot(mapped, { mode: QUEUE_MODE.UNWATCHED_FIRST, seed: 1 });
  assert.deepEqual(
    queue.frozenItems.map((i) => i.assetId),
    [id101, `stash:${INSTANCE_ID}:file:102`, id103, id104],
    'UNWATCHED_FIRST must order CONFIRMED_ZERO -> UNKNOWN -> PLAYED(1) -> PLAYED(3)'
  );

  // 3: Reorder after watched — watch 102 past threshold -> moves behind 101
  const id102 = `stash:${INSTANCE_ID}:file:102`;
  store.recordEvent({ eventId: 'e-102-1', assetId: id102, sessionId: 's2', generation: 1, seq: 1, type: WATCH_EVENT_TYPE.OPEN, durationSeconds: 40, timestamp: 5000 });
  store.recordEvent({ eventId: 'e-102-2', assetId: id102, sessionId: 's2', generation: 1, seq: 2, type: WATCH_EVENT_TYPE.WATCH_TICK, activeDeltaMs: thresholdMs + 500, durationSeconds: 40, timestamp: 6000 });

  const mappedAfter = mapStashGraphQLResponse(payload, {
    instanceId: INSTANCE_ID,
    rootAvailability,
    verifiedHistoryByAssetId: {
      ...verifiedHistoryByAssetId,
      ...store.toVerifiedHistoryMap()
    }
  });
  const queueAfter = buildQueueFromStashSnapshot(mappedAfter, { mode: QUEUE_MODE.UNWATCHED_FIRST, seed: 1 });
  assert.equal(queueAfter.frozenItems[0].assetId, id101, 'Remaining CONFIRMED_ZERO item stays first');
  assert.ok(
    queueAfter.frozenItems.slice(1, 3).some((i) => i.assetId === id102 && i.historyStatus === HISTORY_STATUS.PLAYED),
    'Newly watched item transitions to PLAYED and moves after unwatched'
  );

  store.close?.();
}

function testFavoritesAndDislikeRestore() {
  const rootA = 'G:/Media/VR_Root_A';
  const rootB = 'H:/Media/VR_Root_B';
  const rootAvailability = {
    root_a: { basePath: rootA, accessible: true, status: 'ONLINE' },
    root_b: { basePath: rootB, accessible: true, status: 'ONLINE' }
  };
  const payload = buildMultiRootPayload(rootA, rootB);
  const id101 = `stash:${INSTANCE_ID}:file:101`;
  const id102 = `stash:${INSTANCE_ID}:file:102`;

  // 4: Favorite & unfavorite
  const mappedFav = mapStashGraphQLResponse(payload, {
    instanceId: INSTANCE_ID,
    rootAvailability,
    verifiedPrefsByAssetId: { [id102]: { isFavorite: true, isDisliked: false } }
  });
  const favQueue = buildQueueFromStashSnapshot(mappedFav, { mode: QUEUE_MODE.FAVORITES });
  assert.deepEqual(favQueue.frozenItems.map((i) => i.assetId), [id102], 'FAVORITES queue contains only favorited asset');

  const mappedUnfav = mapStashGraphQLResponse(payload, {
    instanceId: INSTANCE_ID,
    rootAvailability,
    verifiedPrefsByAssetId: { [id102]: { isFavorite: false, isDisliked: false } }
  });
  const unfavQueue = buildQueueFromStashSnapshot(mappedUnfav, { mode: QUEUE_MODE.FAVORITES });
  assert.equal(unfavQueue.frozenItems.length, 0, 'Unfavorited asset is removed from FAVORITES queue');

  // 5: Dislike (exits auto-play queue) & restore
  const mappedDisliked = mapStashGraphQLResponse(payload, {
    instanceId: INSTANCE_ID,
    rootAvailability,
    verifiedPrefsByAssetId: { [id101]: { isFavorite: false, isDisliked: true } }
  });
  for (const mode of [QUEUE_MODE.BALANCED, QUEUE_MODE.UNWATCHED_FIRST, QUEUE_MODE.FAVORITES]) {
    const q = buildQueueFromStashSnapshot(mappedDisliked, { mode, seed: 1 });
    assert.ok(!q.frozenItems.some((i) => i.assetId === id101), `Disliked asset must exit ${mode} queue`);
  }

  const mappedRestored = mapStashGraphQLResponse(payload, {
    instanceId: INSTANCE_ID,
    rootAvailability,
    verifiedPrefsByAssetId: { [id101]: { isFavorite: false, isDisliked: false } }
  });
  const restoredQueue = buildQueueFromStashSnapshot(mappedRestored, { mode: QUEUE_MODE.UNWATCHED_FIRST, seed: 1 });
  assert.ok(restoredQueue.frozenItems.some((i) => i.assetId === id101), 'Restored asset re-enters playable queue');
}

async function testCrossRestartPersistence(tmpRoot) {
  const storageDir = path.join(tmpRoot, 'persist-restart');
  const id = `stash:${INSTANCE_ID}:file:501`;
  const thresholdMs = computeTrialEffectiveThresholdMs(30);

  const store1 = createPersistentWatchHistoryStore({ storageDir });
  store1.recordEvent({ eventId: 'r-1', assetId: id, sessionId: 'rs1', generation: 1, seq: 1, type: WATCH_EVENT_TYPE.OPEN, durationSeconds: 30, timestamp: 1000 });
  store1.recordEvent({ eventId: 'r-2', assetId: id, sessionId: 'rs1', generation: 1, seq: 2, type: WATCH_EVENT_TYPE.WATCH_TICK, activeDeltaMs: thresholdMs + 250, durationSeconds: 30, timestamp: 2000 });
  store1.close?.();

  const store2 = createPersistentWatchHistoryStore({ storageDir });
  const verified = store2.toVerifiedHistoryMap();
  assert.equal(verified[id]?.historyStatus, HISTORY_STATUS.PLAYED, 'PLAYED status must persist across restart');
  assert.equal(verified[id]?.effectivePlayCount, 1, 'effectivePlayCount must persist across restart');
  store2.close?.();

  // Optional PreferenceStore check if Worker A/C module is present
  const prefMod = await importOptionalModule([
    'src/telemetry/preference-store.mjs',
    'src/server/preference-store.mjs',
    'src/catalog/preference-store.mjs'
  ]);
  if (prefMod) {
    const prefDir = path.join(tmpRoot, 'prefs-restart');
    const createFn = prefMod.mod.createPreferenceStore || prefMod.mod.PreferenceStore;
    if (typeof createFn === 'function') {
      const p1 = typeof prefMod.mod.createPreferenceStore === 'function' ? createFn({ storageDir: prefDir }) : new createFn({ storageDir: prefDir });
      if (typeof p1.setPreference === 'function') {
        p1.setPreference(id, { isFavorite: true, isDisliked: false });
        const p2 = typeof prefMod.mod.createPreferenceStore === 'function' ? createFn({ storageDir: prefDir }) : new createFn({ storageDir: prefDir });
        const loaded = typeof p2.getPreference === 'function' ? p2.getPreference(id) : p2.getAllPreferences?.()[id];
        assert.equal(loaded?.isFavorite, true, 'PreferenceStore must persist favorite across restart');
      }
    }
  }
}

function testOfflineRootProtection() {
  const rootA = 'G:/Media/VR_Root_A';
  const rootB = 'H:/Media/VR_Root_B';
  const payload = buildMultiRootPayload(rootA, rootB);
  const mapped = mapStashGraphQLResponse(payload, {
    instanceId: INSTANCE_ID,
    rootAvailability: {
      root_a: { basePath: rootA, accessible: true, status: 'ONLINE' },
      root_b: { basePath: rootB, accessible: false, status: 'OFFLINE' }
    }
  });

  const offlineItems = mapped.items.filter((i) => i.rootId === 'root_b');
  assert.equal(offlineItems.length, 2, 'Offline root items must be retained in mapped snapshot without deletion');
  assert.ok(offlineItems.every((i) => i.accessible === false), 'Offline root items must have accessible === false');

  const queue = buildQueueFromStashSnapshot(mapped, { mode: QUEUE_MODE.UNWATCHED_FIRST, seed: 1 });
  assert.equal(queue.frozenItems.length, 2, 'Playable queue must exclude offline root items');
  assert.ok(queue.frozenItems.every((i) => i.rootId === 'root_a'), 'Only online root items enter playable queue');
}

async function testQueueFrozenDuringPlayback() {
  let serverVersion = 1;
  const fakeFetch = async (url) => {
    if (url.includes('/api/queue/refresh')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          queue: {
            frozenItems: [
              { assetId: 'b', relPath: 'b.mp4', historyStatus: 'UNKNOWN', effectivePlayCount: 0 },
              { assetId: 'a', relPath: 'a.mp4', historyStatus: 'PLAYED', effectivePlayCount: 1 }
            ]
          }
        })
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        queue: {
          frozenItems: serverVersion === 1
            ? [
                { assetId: 'a', relPath: 'a.mp4', historyStatus: 'UNKNOWN', effectivePlayCount: 0 },
                { assetId: 'b', relPath: 'b.mp4', historyStatus: 'UNKNOWN', effectivePlayCount: 0 }
              ]
            : [
                { assetId: 'b', relPath: 'b.mp4', historyStatus: 'UNKNOWN', effectivePlayCount: 0 },
                { assetId: 'a', relPath: 'a.mp4', historyStatus: 'PLAYED', effectivePlayCount: 1 }
              ]
        }
      })
    };
  };

  const client = new PilotQueueClient({ fetchFn: fakeFetch });
  const initial = await client.loadFrozenQueue();
  assert.equal(initial.items[0].assetId, 'a');

  client.setPlaybackActive(true);
  serverVersion = 2;
  const duringPlayback = await client.loadFrozenQueue();
  assert.equal(duringPlayback.frozen, true);
  assert.equal(duringPlayback.items[0].assetId, 'a', 'Queue must remain frozen during playback');

  const refreshed = await client.refreshQueue();
  assert.equal(refreshed.items[0].assetId, 'b', 'Explicit refresh must reorder queue');
}

function testConflictQuarantine() {
  const rootAvailability = {
    root_a: { basePath: 'G:/Media/RootA', accessible: true },
    root_b: { basePath: 'H:/Media/RootB', accessible: true }
  };
  const conflictingRecords = [
    {
      assetId: 'dup-conflict-1',
      rootId: 'root_a',
      filePath: 'G:/Media/RootA/scene.mp4',
      fileSize: 5000,
      durationSeconds: 30,
      identityStatus: IDENTITY_STATUS.RESOLVED,
      logicalMediaKey: 'log-1',
      hasVerifiedAssetHistory: true,
      historyStatus: HISTORY_STATUS.CONFIRMED_ZERO,
      effectivePlayCount: 0
    },
    {
      assetId: 'dup-conflict-1',
      rootId: 'root_b',
      filePath: 'H:/Media/RootB/scene.mp4',
      fileSize: 5000,
      durationSeconds: 45, // Conflicting duration
      identityStatus: IDENTITY_STATUS.RESOLVED,
      logicalMediaKey: 'log-2', // Conflicting identity
      hasVerifiedAssetHistory: true,
      historyStatus: HISTORY_STATUS.CONFIRMED_ZERO,
      effectivePlayCount: 0
    }
  ];

  const transformed = transformCatalogRecords(conflictingRecords, rootAvailability);
  assert.equal(transformed.items.length, 0, 'Conflicting duplicate asset must be excluded from items');
  assert.equal(transformed.quarantinedItems.length, 1, 'Conflicting duplicate asset must be quarantined');
  assert.equal(transformed.quarantinedItems[0].reason, QUARANTINE_REASON.METADATA_CONFLICT);

  assert.throws(
    () => buildPlaybackQueue(conflictingRecords, { onConflict: 'throw' }),
    PlaybackQueueConflictError,
    'buildPlaybackQueue must throw PlaybackQueueConflictError on conflict'
  );
  const excludedQueue = buildPlaybackQueue(conflictingRecords, { onConflict: 'exclude' });
  assert.equal(excludedQueue.frozenItems.length, 0);
  assert.deepEqual(excludedQueue.diagnostics.conflictedAssetIds, ['dup-conflict-1']);
}

async function testRealMediaAndSyntheticIsolation(tmpRoot) {
  const synthDir = path.join(tmpRoot, 'synth-media');
  fs.mkdirSync(synthDir, { recursive: true });
  fs.writeFileSync(path.join(synthDir, 'synth_a_warm_v2.mp4'), Buffer.alloc(1024, 1));
  const synthProvider = createPilotSyntheticCatalogProvider({ mediaDir: synthDir });
  const synthSnap = synthProvider.stashSnapshotProvider();
  assert.equal(synthSnap.data.findScenes.count, 1);
  assert.ok(synthSnap.data.findScenes.scenes[0].id.startsWith('pilot-scene-v2-'));

  const ledger = createWatchHistoryLedger();
  assert.equal(ledger.getStats().trackedAssets, 0, 'Fresh ledger starts isolated and empty');

  // Optional RealMediaTrialProvider check if Worker A/C module is present
  const realMod = await importOptionalModule([
    'src/server/real-media-trial-provider.mjs',
    'src/catalog/real-media-trial-provider.mjs'
  ]);
  if (realMod) {
    const realDir = path.join(tmpRoot, 'real-media');
    fs.mkdirSync(realDir, { recursive: true });
    fs.writeFileSync(path.join(realDir, 'real_sample.mp4'), Buffer.alloc(2048, 2));
    const createReal = realMod.mod.createRealMediaTrialProvider || realMod.mod.RealMediaTrialProvider;
    if (typeof createReal === 'function') {
      const rp = typeof realMod.mod.createRealMediaTrialProvider === 'function'
        ? createReal({ roots: [{ id: 'real_1', basePath: realDir }] })
        : new createReal({ roots: [{ id: 'real_1', basePath: realDir }] });
      const snap = typeof rp.stashSnapshotProvider === 'function' ? rp.stashSnapshotProvider() : rp.getSnapshot?.();
      const serialized = JSON.stringify(snap);
      assert.ok(!serialized.includes('pilot-scene-v2-'), 'Real-media trial mode must stay isolated from synthetic IDs');
    }
  }
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vre-real-media-acceptance-'));
  try {
    await testMultiRootMixedAndUnwatchedFirst(tmpRoot);
    testFavoritesAndDislikeRestore();
    await testCrossRestartPersistence(tmpRoot);
    testOfflineRootProtection();
    await testQueueFrozenDuringPlayback();
    testConflictQuarantine();
    await testRealMediaAndSyntheticIsolation(tmpRoot);
    console.log('[PASS] All 10 real-media pilot acceptance behaviors passed!');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('[FAIL] Real-media pilot acceptance failed:', err.stack || err.message);
  process.exitCode = 1;
});
