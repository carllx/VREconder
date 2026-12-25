import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  mapStashGraphQLResponse,
  buildQueueFromStashSnapshot,
  QUEUE_MODE,
  HISTORY_STATUS,
  QUARANTINE_REASON
} from './src/catalog/stash-graphql-mapper.mjs';
import { transformCatalogRecords } from './src/catalog/catalog-snapshot-provider.mjs';
import { buildPlaybackQueue } from './src/queue/playback-queue-policy.mjs';
import {
  WATCH_EVENT_TYPE,
  createWatchHistoryLedger
} from './src/telemetry/watch-history-ledger.mjs';
import { createPersistentWatchHistoryStore } from './src/telemetry/watch-history-persistence.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = path.join(__dirname, 'fixtures', 'stash-v0.32.1', 'final_findScenes.json');
const INSTANCE_ID = 'stash-int-34';

function loadFinalScenes() {
  return JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8'));
}

function assetIdFor(fileId) {
  return `stash:${INSTANCE_ID}:file:${fileId}`;
}

function makeRoots({ rootA = true, rootB = true } = {}) {
  return {
    root_a: { basePath: '<EXP_ROOT>\\media_root_a', accessible: rootA },
    root_b: { basePath: '<EXP_ROOT>\\media_root_b', accessible: rootB }
  };
}

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vre-int-34-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

let passed = 0;
let failed = 0;

function runTest(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  [FAIL] ${name}`);
    console.error(err);
  }
}

console.log('=== ISSUE #34 OFFLINE CORE v0.1 CROSS-MODULE INTEGRATION TESTS ===\n');

runTest('1. CONFIRMED_ZERO vs UNKNOWN distinction in UNWATCHED_FIRST and FAVORITES queue ordering', () => {
  const finalScenes = loadFinalScenes();
  const roots = makeRoots({ rootA: true, rootB: true });
  const ledger = createWatchHistoryLedger({ effectiveThresholdMs: 20_000, maxTickMs: 15_000 });

  const zeroId = assetIdFor(7);
  const playedId = assetIdFor(2);
  const unknownFavId = assetIdFor(1);

  ledger.recordEvents([
    {
      eventId: 's1-zero-1',
      assetId: zeroId,
      sessionId: 'sess-s1',
      generation: 1,
      seq: 0,
      type: WATCH_EVENT_TYPE.CONFIRM_ZERO,
      timestamp: 1_700_000_000_000
    },
    {
      eventId: 's1-play-1',
      assetId: playedId,
      sessionId: 'sess-s1',
      generation: 1,
      seq: 0,
      type: WATCH_EVENT_TYPE.PLAY,
      activeDeltaMs: 10_000,
      timestamp: 1_700_000_010_000
    },
    {
      eventId: 's1-play-2',
      assetId: playedId,
      sessionId: 'sess-s1',
      generation: 1,
      seq: 1,
      type: WATCH_EVENT_TYPE.WATCH_TICK,
      activeDeltaMs: 10_000,
      timestamp: 1_700_000_020_000
    }
  ]);

  withTempDir(dir => {
    const store = createPersistentWatchHistoryStore({
      storageDir: dir,
      ledgerOptions: { effectiveThresholdMs: 20_000, maxTickMs: 15_000 }
    });
    for (const ev of [
      {
        eventId: 's1-zero-1',
        assetId: zeroId,
        sessionId: 'sess-s1',
        generation: 1,
        seq: 0,
        type: WATCH_EVENT_TYPE.CONFIRM_ZERO,
        timestamp: 1_700_000_000_000
      },
      {
        eventId: 's1-play-1',
        assetId: playedId,
        sessionId: 'sess-s1',
        generation: 1,
        seq: 0,
        type: WATCH_EVENT_TYPE.PLAY,
        activeDeltaMs: 10_000,
        timestamp: 1_700_000_010_000
      },
      {
        eventId: 's1-play-2',
        assetId: playedId,
        sessionId: 'sess-s1',
        generation: 1,
        seq: 1,
        type: WATCH_EVENT_TYPE.WATCH_TICK,
        activeDeltaMs: 10_000,
        timestamp: 1_700_000_020_000
      }
    ]) {
      store.recordEvent(ev);
    }

    const verifiedHistoryByAssetId = store.toVerifiedHistoryMap();
    const mapped = mapStashGraphQLResponse(finalScenes, {
      instanceId: INSTANCE_ID,
      rootAvailability: roots,
      verifiedHistoryByAssetId,
      verifiedPrefsByAssetId: {
        [zeroId]: { isFavorite: true },
        [playedId]: { isFavorite: true },
        [unknownFavId]: { isFavorite: true }
      }
    });

    assert.equal(mapped.ok, true);
    assert.equal(mapped.isCompleteSnapshot, true);
    assert.equal(mapped.counts.emittedItems, 7);

    const unwatchedQueue = buildQueueFromStashSnapshot(mapped, {
      mode: QUEUE_MODE.UNWATCHED_FIRST
    });
    const unwatchedIds = unwatchedQueue.frozenItems.map(i => i.assetId);
    assert.equal(unwatchedIds[0], zeroId, 'CONFIRMED_ZERO must precede UNKNOWN');
    assert.equal(unwatchedIds[unwatchedIds.length - 1], playedId, 'PLAYED must trail UNKNOWN');

    const favQueue = buildQueueFromStashSnapshot(mapped, {
      mode: QUEUE_MODE.FAVORITES
    });
    assert.deepEqual(
      favQueue.frozenItems.map(i => i.assetId),
      [zeroId, playedId, unknownFavId],
      'FAVORITES must order CONFIRMED_ZERO -> PLAYED -> UNKNOWN'
    );
  });
});

runTest('2. PLAYED watch history survives persistence restart and updates re-injected queue', () => {
  const finalScenes = loadFinalScenes();
  const roots = makeRoots({ rootA: true, rootB: true });
  const targetId = assetIdFor(3);
  const ledgerOptions = { effectiveThresholdMs: 25_000, maxTickMs: 15_000 };

  withTempDir(dir => {
    const store1 = createPersistentWatchHistoryStore({ storageDir: dir, ledgerOptions });
    store1.recordEvents([
      {
        eventId: 's2-open',
        assetId: targetId,
        sessionId: 'sess-s2',
        generation: 1,
        seq: 0,
        type: WATCH_EVENT_TYPE.OPEN,
        timestamp: 1_700_001_000_000
      },
      {
        eventId: 's2-play',
        assetId: targetId,
        sessionId: 'sess-s2',
        generation: 1,
        seq: 1,
        type: WATCH_EVENT_TYPE.PLAY,
        activeDeltaMs: 15_000,
        timestamp: 1_700_001_015_000
      },
      {
        eventId: 's2-tick',
        assetId: targetId,
        sessionId: 'sess-s2',
        generation: 1,
        seq: 2,
        type: WATCH_EVENT_TYPE.WATCH_TICK,
        activeDeltaMs: 10_000,
        timestamp: 1_700_001_025_000
      }
    ]);
    store1.compact();

    // Simulate process restart with fresh store instance on same storageDir
    const store2 = createPersistentWatchHistoryStore({ storageDir: dir, ledgerOptions });
    const diag = store2.getRecoveryDiagnostics();
    assert.equal(diag.snapshotLoaded, true);
    assert.equal(diag.snapshotEventsReplayed, 3);

    const recovered = store2.getAssetHistory(targetId);
    assert.equal(recovered.historyStatus, HISTORY_STATUS.PLAYED);
    assert.equal(recovered.effectivePlayCount, 1);
    assert.equal(recovered.totalWatchSeconds, 25);
    assert.equal(recovered.lastPlayedAt, 1_700_001_025_000);

    const verifiedHistoryByAssetId = store2.toVerifiedHistoryMap();
    const mappedBefore = mapStashGraphQLResponse(finalScenes, {
      instanceId: INSTANCE_ID,
      rootAvailability: roots
    });
    const mappedAfter = mapStashGraphQLResponse(finalScenes, {
      instanceId: INSTANCE_ID,
      rootAvailability: roots,
      verifiedHistoryByAssetId
    });

    const itemBefore = mappedBefore.items.find(i => i.assetId === targetId);
    const itemAfter = mappedAfter.items.find(i => i.assetId === targetId);
    assert.equal(itemBefore.historyStatus, HISTORY_STATUS.UNKNOWN);
    assert.equal(itemAfter.historyStatus, HISTORY_STATUS.PLAYED);
    assert.equal(itemAfter.effectivePlayCount, 1);

    const queueAfter = buildQueueFromStashSnapshot(mappedAfter, {
      mode: QUEUE_MODE.UNWATCHED_FIRST
    });
    assert.equal(
      queueAfter.frozenItems[queueAfter.frozenItems.length - 1].assetId,
      targetId,
      'Re-injected PLAYED item must move after UNKNOWN items in UNWATCHED_FIRST'
    );
  });
});

runTest('3. Out-of-order, duplicate eventId, PAUSE, SEEK, and STALL events produce exact watch time & play count', () => {
  const targetId = assetIdFor(4);
  const ledgerOptions = { effectiveThresholdMs: 20_000, maxTickMs: 15_000 };

  withTempDir(dir => {
    const store = createPersistentWatchHistoryStore({ storageDir: dir, ledgerOptions });

    const eventsInArrivalOrder = [
      { eventId: 's3-0', assetId: targetId, sessionId: 'sess-s3', generation: 1, seq: 0, type: WATCH_EVENT_TYPE.OPEN, timestamp: 1_700_002_000_000 },
      { eventId: 's3-1', assetId: targetId, sessionId: 'sess-s3', generation: 1, seq: 1, type: WATCH_EVENT_TYPE.PLAY, activeDeltaMs: 0, timestamp: 1_700_002_001_000 },
      { eventId: 's3-2', assetId: targetId, sessionId: 'sess-s3', generation: 1, seq: 2, type: WATCH_EVENT_TYPE.WATCH_TICK, activeDeltaMs: 12_000, timestamp: 1_700_002_013_000 },
      // Out-of-order: seq 4 arrives before seq 3 (PAUSE)
      { eventId: 's3-4', assetId: targetId, sessionId: 'sess-s3', generation: 1, seq: 4, type: WATCH_EVENT_TYPE.WATCH_TICK, activeDeltaMs: 10_000, timestamp: 1_700_002_023_000 },
      { eventId: 's3-3', assetId: targetId, sessionId: 'sess-s3', generation: 1, seq: 3, type: WATCH_EVENT_TYPE.PAUSE, timestamp: 1_700_002_014_000 },
      { eventId: 's3-5', assetId: targetId, sessionId: 'sess-s3', generation: 1, seq: 5, type: WATCH_EVENT_TYPE.PLAY, activeDeltaMs: 0, timestamp: 1_700_002_025_000 },
      { eventId: 's3-6', assetId: targetId, sessionId: 'sess-s3', generation: 1, seq: 6, type: WATCH_EVENT_TYPE.SEEK_START, timestamp: 1_700_002_026_000 },
      { eventId: 's3-7', assetId: targetId, sessionId: 'sess-s3', generation: 1, seq: 7, type: WATCH_EVENT_TYPE.WATCH_TICK, activeDeltaMs: 9_000, timestamp: 1_700_002_035_000 },
      { eventId: 's3-8', assetId: targetId, sessionId: 'sess-s3', generation: 1, seq: 8, type: WATCH_EVENT_TYPE.SEEK_END, timestamp: 1_700_002_036_000 },
      { eventId: 's3-9', assetId: targetId, sessionId: 'sess-s3', generation: 1, seq: 9, type: WATCH_EVENT_TYPE.STALL_START, timestamp: 1_700_002_037_000 },
      { eventId: 's3-10', assetId: targetId, sessionId: 'sess-s3', generation: 1, seq: 10, type: WATCH_EVENT_TYPE.WATCH_TICK, activeDeltaMs: 9_000, timestamp: 1_700_002_046_000 },
      { eventId: 's3-11', assetId: targetId, sessionId: 'sess-s3', generation: 1, seq: 11, type: WATCH_EVENT_TYPE.STALL_END, timestamp: 1_700_002_047_000 },
      { eventId: 's3-12', assetId: targetId, sessionId: 'sess-s3', generation: 1, seq: 12, type: WATCH_EVENT_TYPE.WATCH_TICK, activeDeltaMs: 8_000, timestamp: 1_700_002_055_000 },
      // Duplicate eventId
      { eventId: 's3-12', assetId: targetId, sessionId: 'sess-s3', generation: 1, seq: 12, type: WATCH_EVENT_TYPE.WATCH_TICK, activeDeltaMs: 8_000, timestamp: 1_700_002_055_000 }
    ];

    const results = store.recordEvents(eventsInArrivalOrder);
    const dupResult = results[results.length - 1];
    assert.equal(dupResult.accepted, false);
    assert.equal(dupResult.deduplicated, true);
    assert.equal(dupResult.reason, 'DUPLICATE_EVENT_ID');

    const hist = store.getAssetHistory(targetId);
    assert.equal(hist.totalWatchMs, 20_000);
    assert.equal(hist.totalWatchSeconds, 20);
    assert.equal(hist.effectivePlayCount, 1);
    assert.equal(hist.historyStatus, HISTORY_STATUS.PLAYED);

    // Restart recovery must preserve exact same values
    const storeRestarted = createPersistentWatchHistoryStore({ storageDir: dir, ledgerOptions });
    assert.deepEqual(storeRestarted.getAssetHistory(targetId), hist);
  });
});

runTest('4. Multi-root offline (accessible: false) and recovery (accessible: true) preserves records and queue eligibility', () => {
  const finalScenes = loadFinalScenes();
  const rootBAssetId = assetIdFor(6);

  // Step A: root_b offline
  const mappedOffline = mapStashGraphQLResponse(finalScenes, {
    instanceId: INSTANCE_ID,
    rootAvailability: makeRoots({ rootA: true, rootB: false })
  });
  assert.equal(mappedOffline.counts.emittedItems, 7);
  const offlineItem = mappedOffline.items.find(i => i.assetId === rootBAssetId);
  assert.equal(offlineItem.accessible, false, 'Offline root item must be preserved with accessible: false');

  const queueOffline = buildQueueFromStashSnapshot(mappedOffline, { mode: QUEUE_MODE.BALANCED });
  assert.equal(queueOffline.frozenItems.length, 6);
  assert.equal(queueOffline.frozenItems.some(i => i.assetId === rootBAssetId), false);

  // Step B: root_b recovers
  const mappedRecovered = mapStashGraphQLResponse(finalScenes, {
    instanceId: INSTANCE_ID,
    rootAvailability: makeRoots({ rootA: true, rootB: true })
  });
  const recoveredItem = mappedRecovered.items.find(i => i.assetId === rootBAssetId);
  assert.equal(recoveredItem.accessible, true);

  const queueRecovered = buildQueueFromStashSnapshot(mappedRecovered, { mode: QUEUE_MODE.BALANCED });
  assert.equal(queueRecovered.frozenItems.length, 7);
  assert.equal(queueRecovered.frozenItems.some(i => i.assetId === rootBAssetId), true);

  // Step C: Direct transformCatalogRecords multi-root observation (one offline, one online)
  const multiRootSnap = transformCatalogRecords(
    [
      {
        assetId: 'multi-root-asset',
        rootId: 'root_b',
        filePath: 't3_same_name_size.mp4',
        fileSize: 3061,
        durationSeconds: 2
      },
      {
        assetId: 'multi-root-asset',
        rootId: 'root_a',
        filePath: 't3_same_name_size.mp4',
        fileSize: 3061,
        durationSeconds: 2
      }
    ],
    makeRoots({ rootA: true, rootB: false })
  );
  assert.equal(multiRootSnap.items.length, 2);
  assert.equal(multiRootSnap.metrics.offlineCount, 1);
  const multiRootQueue = buildPlaybackQueue(multiRootSnap.items, { mode: QUEUE_MODE.BALANCED });
  assert.equal(multiRootQueue.frozenItems.length, 1);
  assert.equal(multiRootQueue.frozenItems[0].accessible, true);
});

runTest('5. File identity conflict (METADATA_CONFLICT) quarantined cleanly without polluting queue', () => {
  const finalScenes = loadFinalScenes();
  const baseMapped = mapStashGraphQLResponse(finalScenes, {
    instanceId: INSTANCE_ID,
    rootAvailability: makeRoots({ rootA: true, rootB: true })
  });

  const conflictAssetId = 'stash:stash-int-34:file:conflict-99';
  const conflictSnap = transformCatalogRecords(
    [
      {
        assetId: conflictAssetId,
        rootId: 'root_a',
        filePath: 'conflict.mp4',
        fileSize: 5000,
        durationSeconds: 10
      },
      {
        assetId: conflictAssetId,
        rootId: 'root_b',
        filePath: 'conflict.mp4',
        fileSize: 9999,
        durationSeconds: 10
      }
    ],
    makeRoots({ rootA: true, rootB: true })
  );

  assert.equal(conflictSnap.items.length, 0);
  assert.equal(conflictSnap.quarantinedItems.length, 1);
  assert.equal(conflictSnap.quarantinedItems[0].assetId, conflictAssetId);
  assert.equal(conflictSnap.quarantinedItems[0].reason, QUARANTINE_REASON.METADATA_CONFLICT);

  const combinedQueue = buildPlaybackQueue(
    [...baseMapped.items, ...conflictSnap.items],
    { mode: QUEUE_MODE.BALANCED }
  );
  assert.equal(combinedQueue.frozenItems.length, 7);
  assert.equal(combinedQueue.frozenItems.some(i => i.assetId === conflictAssetId), false);
});

runTest('6. Incomplete GraphQL snapshot (count mismatch or errors) rejected by buildQueueFromStashSnapshot', () => {
  const finalScenes = loadFinalScenes();
  const roots = makeRoots({ rootA: true, rootB: true });

  const countMismatchPayload = structuredClone(finalScenes);
  countMismatchPayload.findScenes.count = 99;
  const mappedMismatch = mapStashGraphQLResponse(countMismatchPayload, {
    instanceId: INSTANCE_ID,
    rootAvailability: roots
  });
  assert.equal(mappedMismatch.isCompleteSnapshot, false);
  assert.equal(mappedMismatch.snapshotCompletenessReason, 'INCOMPLETE_SCENE_PAGE');
  assert.throws(
    () => buildQueueFromStashSnapshot(mappedMismatch),
    /INCOMPLETE_STASH_SNAPSHOT/
  );

  const errorPayload = {
    errors: [{ message: 'Stash database locked' }],
    data: structuredClone(finalScenes)
  };
  const mappedErrors = mapStashGraphQLResponse(errorPayload, {
    instanceId: INSTANCE_ID,
    rootAvailability: roots
  });
  assert.equal(mappedErrors.ok, false);
  assert.equal(mappedErrors.isCompleteSnapshot, false);
  assert.equal(mappedErrors.snapshotCompletenessReason, 'GRAPHQL_ERRORS');
  assert.throws(
    () => buildQueueFromStashSnapshot(mappedErrors),
    /INCOMPLETE_STASH_SNAPSHOT/
  );
});

runTest('7. Watch history recorded on one assetId NEVER bleeds into another assetId (even same-name/same-size)', () => {
  const finalScenes = loadFinalScenes();
  const roots = makeRoots({ rootA: true, rootB: true });
  // Both file:5 (root_a) and file:6 (root_b) are t3_same_name_size.mp4 (size 3061, duration 2)
  const file5Id = assetIdFor(5);
  const file6Id = assetIdFor(6);
  const ledgerOptions = { effectiveThresholdMs: 10_000, maxTickMs: 15_000 };

  withTempDir(dir => {
    const store1 = createPersistentWatchHistoryStore({ storageDir: dir, ledgerOptions });
    store1.recordEvents([
      {
        eventId: 's7-play',
        assetId: file5Id,
        sessionId: 'sess-s7',
        generation: 1,
        seq: 0,
        type: WATCH_EVENT_TYPE.PLAY,
        activeDeltaMs: 10_000,
        timestamp: 1_700_003_000_000
      }
    ]);

    const store2 = createPersistentWatchHistoryStore({ storageDir: dir, ledgerOptions });
    assert.equal(store2.getAssetHistory(file5Id).historyStatus, HISTORY_STATUS.PLAYED);
    assert.equal(store2.getAssetHistory(file6Id).historyStatus, HISTORY_STATUS.UNKNOWN);
    assert.equal(store2.getAssetHistory(file6Id).effectivePlayCount, 0);
    assert.equal(store2.getAssetHistory(file6Id).totalWatchMs, 0);
    assert.equal(store2.getAssetHistory(file6Id).lastPlayedAt, null);

    const verifiedHistoryByAssetId = store2.toVerifiedHistoryMap();
    const mapped = mapStashGraphQLResponse(finalScenes, {
      instanceId: INSTANCE_ID,
      rootAvailability: roots,
      verifiedHistoryByAssetId
    });

    const item5 = mapped.items.find(i => i.assetId === file5Id);
    const item6 = mapped.items.find(i => i.assetId === file6Id);
    assert.equal(item5.fileSize, item6.fileSize);
    assert.equal(item5.historyStatus, HISTORY_STATUS.PLAYED);
    assert.equal(item5.effectivePlayCount, 1);
    assert.equal(item6.historyStatus, HISTORY_STATUS.UNKNOWN);
    assert.equal(item6.effectivePlayCount, 0);
    assert.equal(item6.totalWatchSeconds, 0);
    assert.equal(item6.lastPlayedAt, null);
  });
});

console.log(`\nSummary: ${passed} passed, ${failed} failed (total ${passed + failed})`);
if (failed > 0) {
  process.exit(1);
}
