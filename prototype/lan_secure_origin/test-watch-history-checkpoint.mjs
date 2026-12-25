/**
 * Verification & Benchmark Suite for Bounded Watch History Checkpoint Store
 *
 * Tests:
 * 1. Cumulative stats preserved across multiple compactions & restarts
 * 2. Deduplication (bounded seenEventIds & compactedUpToSeq) preserved
 * 3. Incomplete out-of-order streams recover safely across compaction & restart
 * 4. Interrupted checkpoint switchover (pre-rename, post-rename, corrupt primary + bak)
 * 5. Storage size & startup replay time comparison on 2,500 synthetic events:
 *    O(N) replayedEvents (`watch-history-persistence.mjs`) vs bounded checkpoint
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { createPersistentWatchHistoryStore } from './src/telemetry/watch-history-persistence.mjs';
import {
  CHECKPOINT_ERROR_CODES,
  WatchHistoryCheckpointError,
  createBoundedWatchHistoryCheckpointStore
} from './src/telemetry/watch-history-checkpoint.mjs';
import { HISTORY_STATUS, WATCH_EVENT_TYPE } from './src/telemetry/watch-history-ledger.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmTempDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function makeEvent({
  eventId,
  assetId,
  sessionId = 'sess-1',
  generation = 1,
  type = WATCH_EVENT_TYPE.WATCH_TICK,
  seq,
  activeDeltaMs = 0,
  timestamp = 1735000000000
}) {
  return {
    eventId,
    assetId,
    sessionId,
    generation,
    type,
    seq,
    activeDeltaMs,
    timestamp
  };
}

function testCumulativeStatsAcrossMultipleCompactions() {
  const dir = makeTempDir('wh-cp-cumulative-');
  try {
    let store = createBoundedWatchHistoryCheckpointStore({
      storageDir: dir,
      effectiveThresholdMs: 30_000,
      maxTickMs: 15_000,
      maxBoundedSeenIds: 50,
      maxActiveStreams: 50
    });

    // Compaction cycle 1: 20s watch on asset-A (CONFIRMED_ZERO) + CONFIRM_ZERO on asset-B
    store.recordEvents([
      makeEvent({ eventId: 'e1', assetId: 'asset-A', seq: 0, type: WATCH_EVENT_TYPE.PLAY, activeDeltaMs: 10_000, timestamp: 1000 }),
      makeEvent({ eventId: 'e2', assetId: 'asset-A', seq: 1, type: WATCH_EVENT_TYPE.WATCH_TICK, activeDeltaMs: 10_000, timestamp: 2000 }),
      makeEvent({ eventId: 'e3', assetId: 'asset-B', seq: 0, type: WATCH_EVENT_TYPE.CONFIRM_ZERO, timestamp: 2500 })
    ]);
    const c1 = store.compact();
    assert.equal(c1.checkpointSeq, 3);
    assert.equal(store.getAssetHistory('asset-A').historyStatus, HISTORY_STATUS.CONFIRMED_ZERO);
    assert.equal(store.getAssetHistory('asset-A').effectivePlayCount, 0);
    assert.equal(store.getAssetHistory('asset-A').totalWatchMs, 20_000);

    // Restart and cross 30s threshold in same stream, then compact again
    store = createBoundedWatchHistoryCheckpointStore({
      storageDir: dir,
      effectiveThresholdMs: 30_000,
      maxTickMs: 15_000,
      maxBoundedSeenIds: 50,
      maxActiveStreams: 50
    });
    assert.equal(store.getRecoveryDiagnostics().checkpointLoaded, true);
    store.recordEvent(
      makeEvent({ eventId: 'e4', assetId: 'asset-A', seq: 2, type: WATCH_EVENT_TYPE.WATCH_TICK, activeDeltaMs: 12_000, timestamp: 3000 })
    );
    const c2 = store.compact();
    assert.equal(c2.checkpointSeq, 4);

    // Restart and add a second session play on asset-A (uncompacted tail)
    store = createBoundedWatchHistoryCheckpointStore({
      storageDir: dir,
      effectiveThresholdMs: 30_000,
      maxTickMs: 15_000,
      maxBoundedSeenIds: 50,
      maxActiveStreams: 50
    });
    store.recordEvents([
      makeEvent({ eventId: 'e5', assetId: 'asset-A', sessionId: 'sess-2', seq: 0, type: WATCH_EVENT_TYPE.PLAY, activeDeltaMs: 15_000, timestamp: 4000 }),
      makeEvent({ eventId: 'e6', assetId: 'asset-A', sessionId: 'sess-2', seq: 1, type: WATCH_EVENT_TYPE.WATCH_TICK, activeDeltaMs: 15_000, timestamp: 5000 })
    ]);

    // Restart again to verify journal tail replay on top of checkpoint
    store = createBoundedWatchHistoryCheckpointStore({
      storageDir: dir,
      effectiveThresholdMs: 30_000,
      maxTickMs: 15_000,
      maxBoundedSeenIds: 50,
      maxActiveStreams: 50
    });

    const histA = store.getAssetHistory('asset-A');
    assert.equal(histA.historyStatus, HISTORY_STATUS.PLAYED);
    assert.equal(histA.effectivePlayCount, 2);
    assert.equal(histA.totalWatchMs, 62_000);
    assert.equal(histA.lastPlayedAt, 5000);

    const histB = store.getAssetHistory('asset-B');
    assert.equal(histB.historyStatus, HISTORY_STATUS.CONFIRMED_ZERO);
    assert.equal(histB.effectivePlayCount, 0);

    const verified = store.toVerifiedHistoryMap();
    assert.equal(verified['asset-A'].hasVerifiedAssetHistory, true);
    assert.equal(verified['asset-A'].effectivePlayCount, 2);
    console.log('[PASS] testCumulativeStatsAcrossMultipleCompactions');
  } finally {
    rmTempDir(dir);
  }
}

function testDeduplicationPreservedAcrossCompaction() {
  const dir = makeTempDir('wh-cp-dedup-');
  try {
    let store = createBoundedWatchHistoryCheckpointStore({
      storageDir: dir,
      effectiveThresholdMs: 30_000,
      maxTickMs: 15_000,
      maxBoundedSeenIds: 5,
      maxActiveStreams: 10
    });

    // Record 10 contiguous events -> oldest 5 eventIds evicted from seenEventIds
    for (let i = 0; i < 10; i += 1) {
      const res = store.recordEvent(
        makeEvent({ eventId: `ev-${i}`, assetId: 'asset-D', seq: i, activeDeltaMs: 2000, timestamp: 1000 + i })
      );
      assert.equal(res.accepted, true);
    }
    store.compact();

    store = createBoundedWatchHistoryCheckpointStore({
      storageDir: dir,
      effectiveThresholdMs: 30_000,
      maxTickMs: 15_000,
      maxBoundedSeenIds: 5,
      maxActiveStreams: 10
    });

    // 1. Recent eventId still in bounded seenEventIds -> DUPLICATE_EVENT_ID
    const dupRecent = store.recordEvent(
      makeEvent({ eventId: 'ev-9', assetId: 'asset-D', seq: 99, activeDeltaMs: 5000 })
    );
    assert.equal(dupRecent.accepted, false);
    assert.equal(dupRecent.deduplicated, true);
    assert.equal(dupRecent.reason, 'DUPLICATE_EVENT_ID');

    // 2. Old eventId evicted from seenEventIds, but seq <= compactedUpToSeq (9) -> DUPLICATE_SEQ
    assert.equal(store.hasProcessedEvent('ev-0'), false);
    const dupBySeq = store.recordEvent(
      makeEvent({ eventId: 'ev-0-replayed-id', assetId: 'asset-D', seq: 0, activeDeltaMs: 5000 })
    );
    assert.equal(dupBySeq.accepted, false);
    assert.equal(dupBySeq.deduplicated, true);
    assert.equal(dupBySeq.reason, 'DUPLICATE_SEQ');

    assert.equal(store.getAssetHistory('asset-D').totalWatchMs, 20_000);
    console.log('[PASS] testDeduplicationPreservedAcrossCompaction');
  } finally {
    rmTempDir(dir);
  }
}

function testOutOfOrderStreamsAcrossCompactionAndRestart() {
  const dir = makeTempDir('wh-cp-ooo-');
  try {
    let store = createBoundedWatchHistoryCheckpointStore({
      storageDir: dir,
      effectiveThresholdMs: 30_000,
      maxTickMs: 15_000
    });

    // Stream 1: contiguous (seq 0, 1) -> should have 0 pendingOutOfOrderEvents in checkpoint
    store.recordEvents([
      makeEvent({ eventId: 'c0', assetId: 'asset-C', sessionId: 's-contig', seq: 0, type: WATCH_EVENT_TYPE.PLAY, activeDeltaMs: 5000 }),
      makeEvent({ eventId: 'c1', assetId: 'asset-C', sessionId: 's-contig', seq: 1, type: WATCH_EVENT_TYPE.WATCH_TICK, activeDeltaMs: 5000 })
    ]);

    // Stream 2: out-of-order gap at seq 1 (seq 0 and seq 2 arrive before compact)
    store.recordEvents([
      makeEvent({ eventId: 'g0', assetId: 'asset-G', sessionId: 's-gap', seq: 0, type: WATCH_EVENT_TYPE.PLAY, activeDeltaMs: 10_000 }),
      makeEvent({ eventId: 'g2', assetId: 'asset-G', sessionId: 's-gap', seq: 2, type: WATCH_EVENT_TYPE.WATCH_TICK, activeDeltaMs: 15_000 })
    ]);

    assert.equal(store.getAssetHistory('asset-G').totalWatchMs, 25_000);
    store.compact();

    // Verify checkpoint JSON stores pendingOutOfOrderEvents ONLY for s-gap, not s-contig
    const cp = JSON.parse(fs.readFileSync(store.getPaths().checkpointPath, 'utf8'));
    const contigKey = 's-contig\u00001\u0000asset-C';
    const gapKey = 's-gap\u00001\u0000asset-G';
    assert.equal(cp.streams[contigKey].compactedUpToSeq, 1);
    assert.equal(cp.streams[contigKey].pendingOutOfOrderEvents, undefined);
    assert.equal(cp.streams[gapKey].compactedUpToSeq, 0);
    assert.equal(cp.streams[gapKey].pendingOutOfOrderEvents.length, 1);
    assert.equal(cp.streams[gapKey].pendingOutOfOrderEvents[0].seq, 2);

    // Restart and deliver missing seq 1 = PAUSE -> seq 2 must be invalidated (blocked by pause)
    store = createBoundedWatchHistoryCheckpointStore({
      storageDir: dir,
      effectiveThresholdMs: 30_000,
      maxTickMs: 15_000
    });
    assert.equal(store.getAssetHistory('asset-G').totalWatchMs, 25_000);

    const resGapFill = store.recordEvent(
      makeEvent({ eventId: 'g1', assetId: 'asset-G', sessionId: 's-gap', seq: 1, type: WATCH_EVENT_TYPE.PAUSE, activeDeltaMs: 0 })
    );
    assert.equal(resGapFill.accepted, true);
    assert.equal(store.getAssetHistory('asset-G').totalWatchMs, 10_000);
    assert.equal(store.getStreamState('s-gap', 1, 'asset-G').isPaused, true);

    // Next compaction closes the gap and clears pendingOutOfOrderEvents
    store.compact();
    const cpAfter = JSON.parse(fs.readFileSync(store.getPaths().checkpointPath, 'utf8'));
    assert.equal(cpAfter.streams[gapKey].compactedUpToSeq, 2);
    assert.equal(cpAfter.streams[gapKey].pendingOutOfOrderEvents, undefined);
    console.log('[PASS] testOutOfOrderStreamsAcrossCompactionAndRestart');
  } finally {
    rmTempDir(dir);
  }
}

function testInterruptedSwitchoverRecovery() {
  // 4a: Crash before rename (after switchover marker written)
  {
    const dir = makeTempDir('wh-cp-int-prerename-');
    try {
      let store = createBoundedWatchHistoryCheckpointStore({ storageDir: dir });
      store.recordEvent(makeEvent({ eventId: 'a1', assetId: 'asset-1', seq: 0, activeDeltaMs: 5000 }));
      store.compact();

      store.recordEvent(makeEvent({ eventId: 'a2', assetId: 'asset-1', seq: 1, activeDeltaMs: 7000 }));
      assert.throws(() => {
        store.compact({
          afterSwitchoverMarker: () => {
            throw new Error('SIMULATED_CRASH_BEFORE_RENAME');
          }
        });
      }, /SIMULATED_CRASH_BEFORE_RENAME/);

      store = createBoundedWatchHistoryCheckpointStore({ storageDir: dir });
      const diag = store.getRecoveryDiagnostics();
      assert.equal(diag.recoveredInterruptedSwitchover, true);
      assert.equal(store.getAssetHistory('asset-1').totalWatchMs, 12_000);
    } finally {
      rmTempDir(dir);
    }
  }

  // 4b: Crash after rename but before journal truncation
  {
    const dir = makeTempDir('wh-cp-int-postrename-');
    try {
      let store = createBoundedWatchHistoryCheckpointStore({ storageDir: dir });
      store.recordEvents([
        makeEvent({ eventId: 'b1', assetId: 'asset-2', seq: 0, activeDeltaMs: 6000 }),
        makeEvent({ eventId: 'b2', assetId: 'asset-2', seq: 1, activeDeltaMs: 8000 })
      ]);

      assert.throws(() => {
        store.compact({
          afterCheckpointRename: () => {
            throw new Error('SIMULATED_CRASH_BEFORE_TRUNCATE');
          }
        });
      }, /SIMULATED_CRASH_BEFORE_TRUNCATE/);

      store = createBoundedWatchHistoryCheckpointStore({ storageDir: dir });
      const diag = store.getRecoveryDiagnostics();
      assert.equal(diag.recoveredInterruptedSwitchover, true);
      assert.equal(diag.journalPreCheckpointSkipped, 2);
      assert.equal(store.getAssetHistory('asset-2').totalWatchMs, 14_000);
      assert.equal(fs.readFileSync(store.getPaths().journalPath, 'utf8'), '');
      assert.equal(fs.existsSync(store.getPaths().switchoverMarkerPath), false);
    } finally {
      rmTempDir(dir);
    }
  }

  // 4c: Corrupt primary checkpoint with valid .bak + journal.prev.ndjson recovers 100%
  {
    const dir = makeTempDir('wh-cp-int-corrupt-');
    try {
      let store = createBoundedWatchHistoryCheckpointStore({ storageDir: dir });
      store.recordEvent(makeEvent({ eventId: 'c1', assetId: 'asset-3', seq: 0, activeDeltaMs: 5000 }));
      store.compact();

      store.recordEvent(makeEvent({ eventId: 'c2', assetId: 'asset-3', seq: 1, activeDeltaMs: 4000 }));
      store.compact(); // Now .bak has seq=1 (5000ms), .prev.ndjson has c2 (4000ms), .json has seq=2 (9000ms)

      // Corrupt primary checkpoint.json
      fs.writeFileSync(store.getPaths().checkpointPath, '{CORRUPT_JSON', 'utf8');

      store = createBoundedWatchHistoryCheckpointStore({ storageDir: dir });
      const diag = store.getRecoveryDiagnostics();
      assert.equal(diag.recoveredFromBackup, true);
      assert.equal(diag.recoveredFromBackupWithJournal, true);
      assert.equal(store.getAssetHistory('asset-3').totalWatchMs, 9000);
    } finally {
      rmTempDir(dir);
    }
  }

  // 4d: Corrupt primary checkpoint with missing/corrupt journal.prev.ndjson fails explicitly with CORRUPT_CHECKPOINT_DATA_GAP
  {
    const dir = makeTempDir('wh-cp-int-gap-');
    try {
      const store = createBoundedWatchHistoryCheckpointStore({ storageDir: dir });
      store.recordEvent(makeEvent({ eventId: 'd1', assetId: 'asset-4', seq: 0, activeDeltaMs: 1000 }));
      store.compact();

      store.recordEvent(makeEvent({ eventId: 'd2', assetId: 'asset-4', seq: 1, activeDeltaMs: 1000 }));
      store.compact(); // .bak=1000ms, .prev.ndjson=d2 (1000ms), .json=2000ms

      const { checkpointPath, checkpointBakPath, journalPrevPath } = store.getPaths();
      const bakBefore = fs.readFileSync(checkpointBakPath, 'utf8');
      fs.writeFileSync(checkpointPath, '{CORRUPT_JSON', 'utf8');
      fs.unlinkSync(journalPrevPath);

      assert.throws(
        () => createBoundedWatchHistoryCheckpointStore({ storageDir: dir }),
        err => err instanceof WatchHistoryCheckpointError && err.code === CHECKPOINT_ERROR_CODES.CORRUPT_CHECKPOINT_DATA_GAP
      );
      // Must never overwrite .bak during failed recovery
      assert.equal(fs.readFileSync(checkpointBakPath, 'utf8'), bakBefore);
    } finally {
      rmTempDir(dir);
    }
  }

  console.log('[PASS] testInterruptedSwitchoverRecovery');
}

function runStorageAndReplayBenchmark() {
  const dirLegacy = makeTempDir('wh-bench-legacy-');
  const dirBounded = makeTempDir('wh-bench-bounded-');
  const TOTAL_EVENTS = 2500;
  const NUM_ASSETS = 25;
  const NUM_STREAMS = 50;

  try {
    const events = [];
    for (let i = 0; i < TOTAL_EVENTS; i += 1) {
      const streamIdx = i % NUM_STREAMS;
      const assetIdx = streamIdx % NUM_ASSETS;
      const seq = Math.floor(i / NUM_STREAMS);
      events.push(makeEvent({
        eventId: `bench-ev-${i}`,
        assetId: `asset-${String(assetIdx).padStart(3, '0')}`,
        sessionId: `session-${streamIdx}`,
        generation: 1,
        type: seq === 0 ? WATCH_EVENT_TYPE.PLAY : WATCH_EVENT_TYPE.WATCH_TICK,
        seq,
        activeDeltaMs: 4000,
        timestamp: 1735000000000 + i * 1000
      }));
    }

    const unifiedStore = createPersistentWatchHistoryStore({
      storageDir: dirLegacy,
      ledgerOptions: { maxSeenEventIds: 500, maxStreams: 100 }
    });
    unifiedStore.recordEvents(events);
    const rawJournalBytes = fs.statSync(unifiedStore.getPaths().journalPath).size;
    unifiedStore.compact();

    const boundedStore = createBoundedWatchHistoryCheckpointStore({
      storageDir: dirBounded,
      maxBoundedSeenIds: 500,
      maxActiveStreams: 100
    });
    boundedStore.recordEvents(events);
    boundedStore.compact();

    const unifiedBytes = fs.statSync(unifiedStore.getPaths().checkpointPath).size;
    const boundedBytes = fs.statSync(boundedStore.getPaths().checkpointPath).size;

    const t0Unified = performance.now();
    const unifiedReloaded = createPersistentWatchHistoryStore({
      storageDir: dirLegacy,
      ledgerOptions: { maxSeenEventIds: 500, maxStreams: 100 }
    });
    const unifiedStartupMs = performance.now() - t0Unified;

    const t0Bounded = performance.now();
    const boundedReloaded = createBoundedWatchHistoryCheckpointStore({
      storageDir: dirBounded,
      maxBoundedSeenIds: 500,
      maxActiveStreams: 100
    });
    const boundedStartupMs = performance.now() - t0Bounded;

    assert.deepEqual(boundedReloaded.getAllAssetHistories(), unifiedReloaded.getAllAssetHistories());
    assert.deepEqual(boundedReloaded.toVerifiedHistoryMap(), unifiedReloaded.toVerifiedHistoryMap());
    assert.equal(unifiedBytes, boundedBytes);
    assert.ok(boundedBytes < rawJournalBytes * 0.25, `Expected bounded (${boundedBytes}B) << raw journal (${rawJournalBytes}B)`);

    const sizeReductionPct = (((rawJournalBytes - boundedBytes) / rawJournalBytes) * 100).toFixed(1);

    console.log('\n=== Benchmark (2,500 synthetic events, 25 assets, 50 streams) ===');
    console.log(`Raw NDJSON journal size          : ${rawJournalBytes.toLocaleString()} bytes`);
    console.log(`Bounded checkpoint size          : ${boundedBytes.toLocaleString()} bytes (${sizeReductionPct}% smaller)`);
    console.log(`Unified store startup time       : ${unifiedStartupMs.toFixed(2)} ms`);
    console.log(`Bounded checkpoint startup time  : ${boundedStartupMs.toFixed(2)} ms`);
    console.log('[PASS] runStorageAndReplayBenchmark');
  } finally {
    rmTempDir(dirLegacy);
    rmTempDir(dirBounded);
  }
}

testCumulativeStatsAcrossMultipleCompactions();
testDeduplicationPreservedAcrossCompaction();
testOutOfOrderStreamsAcrossCompactionAndRestart();
testInterruptedSwitchoverRecovery();
runStorageAndReplayBenchmark();
console.log('\nAll bounded checkpoint tests passed.');
