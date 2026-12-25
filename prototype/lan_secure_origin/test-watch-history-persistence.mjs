import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  HISTORY_STATUS,
  WATCH_EVENT_TYPE,
  createWatchHistoryLedger,
  toVerifiedHistoryMap as ledgerToVerifiedHistoryMap
} from './src/telemetry/watch-history-ledger.mjs';
import {
  PERSISTENCE_ERROR_CODES,
  PERSISTENCE_FORMAT_VERSION,
  WatchHistoryPersistenceError,
  createPersistentWatchHistoryStore
} from './src/telemetry/watch-history-persistence.mjs';

let passed = 0;
let failed = 0;

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vre-ledger-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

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

console.log('=== RUNNING TICKET 34.4 WATCH HISTORY PERSISTENCE TEST SUITE ===\n');

runTest('1. Requires non-empty storageDir and throws INVALID_STORAGE_DIR when missing', () => {
  assert.throws(
    () => createPersistentWatchHistoryStore({}),
    err => err instanceof WatchHistoryPersistenceError && err.code === PERSISTENCE_ERROR_CODES.INVALID_STORAGE_DIR
  );
  assert.throws(
    () => createPersistentWatchHistoryStore({ storageDir: '   ' }),
    err => err instanceof WatchHistoryPersistenceError && err.code === PERSISTENCE_ERROR_CODES.INVALID_STORAGE_DIR
  );
});

runTest('2. Append-only WAL + restart recovery preserves exact asset histories and verified map', () => {
  withTempDir(dir => {
    const ledgerOptions = { effectiveThresholdMs: 5000, maxTickMs: 10000 };
    const store1 = createPersistentWatchHistoryStore({ storageDir: dir, ledgerOptions });

    store1.recordEvents([
      {
        eventId: 'ev-1', sessionId: 's1', generation: 1, assetId: 'asset-a',
        type: WATCH_EVENT_TYPE.OPEN, seq: 1, timestamp: 1000
      },
      {
        eventId: 'ev-2', sessionId: 's1', generation: 1, assetId: 'asset-a',
        type: WATCH_EVENT_TYPE.PLAY, seq: 2, timestamp: 2000
      },
      {
        eventId: 'ev-3', sessionId: 's1', generation: 1, assetId: 'asset-a',
        type: WATCH_EVENT_TYPE.WATCH_TICK, seq: 3, timestamp: 7000, activeDeltaMs: 5000
      },
      {
        eventId: 'ev-4', sessionId: 's2', generation: 1, assetId: 'asset-b',
        type: WATCH_EVENT_TYPE.CONFIRM_ZERO, seq: 1, timestamp: 8000
      }
    ]);

    const preHistories = store1.getAllAssetHistories();
    const preVerified = store1.toVerifiedHistoryMap();
    assert.equal(preHistories['asset-a'].historyStatus, HISTORY_STATUS.PLAYED);
    assert.equal(preHistories['asset-a'].effectivePlayCount, 1);
    assert.equal(preHistories['asset-a'].totalWatchMs, 5000);
    assert.equal(preHistories['asset-b'].historyStatus, HISTORY_STATUS.CONFIRMED_ZERO);

    const store2 = createPersistentWatchHistoryStore({ storageDir: dir, ledgerOptions });
    const diag = store2.getRecoveryDiagnostics();
    assert.equal(diag.snapshotLoaded, false);
    assert.equal(diag.journalLinesRead, 4);
    assert.equal(diag.journalEventsReplayed, 4);
    assert.equal(diag.recoveredTruncatedTail, false);

    assert.deepEqual(store2.getAllAssetHistories(), preHistories);
    assert.deepEqual(store2.toVerifiedHistoryMap(), preVerified);
    assert.deepEqual(ledgerToVerifiedHistoryMap(store2), preVerified);
  });
});

runTest('3. Duplicate event replay protection across restart (API + journal-level duplicates)', () => {
  withTempDir(dir => {
    const ledgerOptions = { effectiveThresholdMs: 3000, maxTickMs: 10000 };
    const store1 = createPersistentWatchHistoryStore({ storageDir: dir, ledgerOptions });

    const playEv = {
      eventId: 'dup-ev-1', sessionId: 's1', generation: 1, assetId: 'asset-dup',
      type: WATCH_EVENT_TYPE.PLAY, seq: 1, timestamp: 1000
    };
    const tickEv = {
      eventId: 'dup-ev-2', sessionId: 's1', generation: 1, assetId: 'asset-dup',
      type: WATCH_EVENT_TYPE.WATCH_TICK, seq: 2, timestamp: 4000, activeDeltaMs: 3500
    };
    store1.recordEvents([playEv, tickEv]);

    const journalPath = store1.getPaths().journalPath;
    const sizeBeforeDup = fs.statSync(journalPath).size;

    // Duplicate eventId and duplicate seq should not be appended to WAL
    const rDupId = store1.recordEvent(tickEv);
    assert.equal(rDupId.accepted, false);
    assert.equal(rDupId.deduplicated, true);

    const rDupSeq = store1.recordEvent({
      ...tickEv,
      eventId: 'dup-ev-2-new-id'
    });
    assert.equal(rDupSeq.accepted, false);
    assert.equal(rDupSeq.deduplicated, true);
    assert.equal(fs.statSync(journalPath).size, sizeBeforeDup);

    // Simulate a duplicate line present in the WAL on disk before restart
    fs.appendFileSync(journalPath, `${JSON.stringify({ journalSeq: 3, event: tickEv })}\n`, 'utf8');

    const store2 = createPersistentWatchHistoryStore({ storageDir: dir, ledgerOptions });
    const diag = store2.getRecoveryDiagnostics();
    assert.equal(diag.journalEventsReplayed, 2);
    assert.equal(diag.journalDuplicatesSkipped, 1);

    // Replaying again after restart is also idempotent
    const rPostRestartDup = store2.recordEvent(tickEv);
    assert.equal(rPostRestartDup.accepted, false);
    assert.equal(rPostRestartDup.deduplicated, true);

    const hist = store2.getAssetHistory('asset-dup');
    assert.equal(hist.effectivePlayCount, 1);
    assert.equal(hist.totalWatchMs, 3500);
  });
});

runTest('4. Truncated tail line recovery ignores/truncates incomplete tail and preserves prior events', () => {
  withTempDir(dir => {
    const ledgerOptions = { effectiveThresholdMs: 2000, maxTickMs: 10000 };
    const store1 = createPersistentWatchHistoryStore({ storageDir: dir, ledgerOptions });

    store1.recordEvents([
      {
        eventId: 'tail-1', sessionId: 's1', generation: 1, assetId: 'asset-tail',
        type: WATCH_EVENT_TYPE.PLAY, seq: 1, timestamp: 1000
      },
      {
        eventId: 'tail-2', sessionId: 's1', generation: 1, assetId: 'asset-tail',
        type: WATCH_EVENT_TYPE.WATCH_TICK, seq: 2, timestamp: 3000, activeDeltaMs: 2500
      }
    ]);

    const preHistories = store1.getAllAssetHistories();
    const { journalPath } = store1.getPaths();

    // Simulate crash mid-write on final line (incomplete JSON without trailing newline)
    fs.appendFileSync(journalPath, '{"journalSeq":3,"event":{"eventId":"tail-3","type":"WATCH_', 'utf8');

    const store2 = createPersistentWatchHistoryStore({ storageDir: dir, ledgerOptions });
    const diag = store2.getRecoveryDiagnostics();
    assert.equal(diag.recoveredTruncatedTail, true);
    assert.equal(diag.truncatedTailLineNumber, 3);
    assert.equal(diag.journalEventsReplayed, 2);
    assert.deepEqual(store2.getAllAssetHistories(), preHistories);

    // Subsequent append works cleanly after tail truncation
    store2.recordEvent({
      eventId: 'tail-3-clean', sessionId: 's1', generation: 1, assetId: 'asset-tail',
      type: WATCH_EVENT_TYPE.WATCH_TICK, seq: 3, timestamp: 4000, activeDeltaMs: 1000
    });

    const store3 = createPersistentWatchHistoryStore({ storageDir: dir, ledgerOptions });
    assert.equal(store3.getRecoveryDiagnostics().recoveredTruncatedTail, false);
    assert.equal(store3.getAssetHistory('asset-tail').totalWatchMs, 3500);
  });
});

runTest('5. Corrupt middle record throws explicit CORRUPT_JOURNAL_MID_RECORD with line number', () => {
  withTempDir(dir => {
    const store1 = createPersistentWatchHistoryStore({ storageDir: dir });
    store1.recordEvent({
      eventId: 'mid-1', sessionId: 's1', generation: 1, assetId: 'asset-mid',
      type: WATCH_EVENT_TYPE.PLAY, seq: 1, timestamp: 1000
    });

    const { journalPath } = store1.getPaths();
    const validLine3 = JSON.stringify({
      journalSeq: 3,
      event: {
        eventId: 'mid-3', sessionId: 's1', generation: 1, assetId: 'asset-mid',
        type: WATCH_EVENT_TYPE.WATCH_TICK, seq: 2, timestamp: 2000, activeDeltaMs: 1000
      }
    });
    fs.appendFileSync(journalPath, `{"journalSeq":2,CORRUPT_MIDDLE\n${validLine3}\n`, 'utf8');

    assert.throws(
      () => createPersistentWatchHistoryStore({ storageDir: dir }),
      err => (
        err instanceof WatchHistoryPersistenceError &&
        err.code === PERSISTENCE_ERROR_CODES.CORRUPT_JOURNAL_MID_RECORD &&
        err.lineNumber === 2
      )
    );
  });
});

runTest('6. Corrupt checkpoint without valid backup/prev journal throws explicit CORRUPT_CHECKPOINT_DATA_GAP error', () => {
  withTempDir(dir => {
    const checkpointPath = path.join(dir, 'ledger.checkpoint.json');
    fs.writeFileSync(checkpointPath, '{"version":2,"checkpointSeq":', 'utf8');

    assert.throws(
      () => createPersistentWatchHistoryStore({ storageDir: dir }),
      err => (
        err instanceof WatchHistoryPersistenceError &&
        err.code === PERSISTENCE_ERROR_CODES.CORRUPT_CHECKPOINT_DATA_GAP
      )
    );

    fs.writeFileSync(checkpointPath, JSON.stringify({ version: 999, checkpointSeq: 0 }), 'utf8');
    assert.throws(
      () => createPersistentWatchHistoryStore({ storageDir: dir }),
      err => (
        err instanceof WatchHistoryPersistenceError &&
        err.code === PERSISTENCE_ERROR_CODES.CORRUPT_CHECKPOINT_DATA_GAP
      )
    );
  });
});

runTest('7. Snapshot compaction + subsequent WAL appends + restart consistency', () => {
  withTempDir(dir => {
    const ledgerOptions = { effectiveThresholdMs: 4000, maxTickMs: 10000 };
    const store1 = createPersistentWatchHistoryStore({
      storageDir: dir,
      ledgerOptions,
      ledgerFactory: createWatchHistoryLedger
    });

    store1.recordEvents([
      {
        eventId: 'cmp-1', sessionId: 's1', generation: 1, assetId: 'asset-c1',
        type: WATCH_EVENT_TYPE.PLAY, seq: 1, timestamp: 1000
      },
      {
        eventId: 'cmp-2', sessionId: 's1', generation: 1, assetId: 'asset-c1',
        type: WATCH_EVENT_TYPE.WATCH_TICK, seq: 2, timestamp: 3000, activeDeltaMs: 2000
      }
    ]);

    const compactRes = store1.compact();
    assert.equal(compactRes.snapshotSeq, 2);
    assert.equal(compactRes.committedEventsCount, 2);

    const { snapshotPath, snapshotTmpPath, journalPath } = store1.getPaths();
    assert.equal(fs.existsSync(snapshotPath), true);
    assert.equal(fs.existsSync(snapshotTmpPath), false);
    assert.equal(fs.statSync(journalPath).size, 0);

    const checkpointJson = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
    assert.equal(checkpointJson.version, PERSISTENCE_FORMAT_VERSION);
    assert.equal(checkpointJson.checkpointSeq, 2);
    assert.equal(checkpointJson.committedEventsCount, 2);
    assert.equal(checkpointJson.assetsById['asset-c1'].totalWatchMs, 2000);

    // Append more events to WAL after compaction
    store1.recordEvents([
      {
        eventId: 'cmp-3', sessionId: 's1', generation: 1, assetId: 'asset-c1',
        type: WATCH_EVENT_TYPE.WATCH_TICK, seq: 3, timestamp: 6000, activeDeltaMs: 2500
      },
      {
        eventId: 'cmp-4', sessionId: 's2', generation: 1, assetId: 'asset-c2',
        type: WATCH_EVENT_TYPE.CONFIRM_ZERO, seq: 1, timestamp: 7000
      }
    ]);

    const preHistories = store1.getAllAssetHistories();
    const preVerified = store1.toVerifiedHistoryMap();
    assert.equal(preHistories['asset-c1'].historyStatus, HISTORY_STATUS.PLAYED);
    assert.equal(preHistories['asset-c1'].effectivePlayCount, 1);
    assert.equal(preHistories['asset-c1'].totalWatchMs, 4500);

    const store2 = createPersistentWatchHistoryStore({ storageDir: dir, ledgerOptions });
    const diag = store2.getRecoveryDiagnostics();
    assert.equal(diag.snapshotLoaded, true);
    assert.equal(diag.snapshotSeq, 2);
    assert.equal(diag.snapshotEventsReplayed, 2);
    assert.equal(diag.journalLinesRead, 2);
    assert.equal(diag.journalEventsReplayed, 2);

    assert.deepEqual(store2.getAllAssetHistories(), preHistories);
    assert.deepEqual(store2.toVerifiedHistoryMap(), preVerified);
  });
});

runTest('8. WAL write failure leaves live memory untouched; retry with same eventId succeeds and survives restart', () => {
  withTempDir(dir => {
    let failWrites = true;
    const faultFsOps = {
      ...fs,
      writeSync(fd, ...args) {
        if (failWrites) {
          const err = new Error('Simulated disk write failure');
          err.code = 'EIO';
          throw err;
        }
        return fs.writeSync(fd, ...args);
      }
    };

    const store1 = createPersistentWatchHistoryStore({
      storageDir: dir,
      ledgerOptions: { effectiveThresholdMs: 500, maxTickMs: 10000 },
      fsOps: faultFsOps
    });

    const evt = {
      eventId: 'wal-fail-1',
      assetId: 'asset-wal-fail',
      sessionId: 's1',
      generation: 1,
      seq: 1,
      type: WATCH_EVENT_TYPE.WATCH_TICK,
      activeDeltaMs: 1000,
      timestamp: 1000
    };

    assert.throws(() => store1.recordEvent(evt), err => err.code === 'EIO');
    assert.equal(store1.hasProcessedEvent('wal-fail-1'), false);
    assert.equal(store1.getAssetHistory('asset-wal-fail').totalWatchMs, 0);
    assert.equal(store1.getStats().committedEventsCount, 0);
    assert.equal(store1.getStats().processedEvents, 0);

    // Restore write capability and retry the exact same eventId
    failWrites = false;
    const retryRes = store1.recordEvent(evt);
    assert.equal(retryRes.accepted, true);
    assert.equal(retryRes.deduplicated, false);
    assert.equal(store1.getAssetHistory('asset-wal-fail').totalWatchMs, 1000);
    assert.equal(store1.getStats().committedEventsCount, 1);

    const store2 = createPersistentWatchHistoryStore({
      storageDir: dir,
      ledgerOptions: { effectiveThresholdMs: 500, maxTickMs: 10000 }
    });
    assert.equal(store2.getAssetHistory('asset-wal-fail').totalWatchMs, 1000);
    assert.equal(store2.getAssetHistory('asset-wal-fail').effectivePlayCount, 1);
    assert.deepEqual(store2.getAllAssetHistories(), store1.getAllAssetHistories());
  });
});

runTest('9. External mutation of event & nested fields after recordEvent does not corrupt compact() or restart', () => {
  withTempDir(dir => {
    const store1 = createPersistentWatchHistoryStore({
      storageDir: dir,
      ledgerOptions: { effectiveThresholdMs: 500, maxTickMs: 10000 }
    });

    const evt = {
      eventId: 'mut-1',
      assetId: 'asset-mut',
      sessionId: 's1',
      generation: 1,
      seq: 1,
      type: WATCH_EVENT_TYPE.WATCH_TICK,
      activeDeltaMs: 1000,
      timestamp: 2000,
      meta: { source: 'browser', tags: ['initial'] }
    };

    const res = store1.recordEvent(evt);
    assert.equal(res.accepted, true);

    // Mutate top-level and nested fields immediately after commit
    evt.activeDeltaMs = 0;
    evt.meta.source = 'mutated';
    evt.meta.tags.push('mutated');

    assert.equal(store1.getAssetHistory('asset-mut').totalWatchMs, 1000);
    store1.compact();

    const checkpointJson = JSON.parse(fs.readFileSync(store1.getPaths().checkpointPath, 'utf8'));
    assert.equal(checkpointJson.assetsById['asset-mut'].totalWatchMs, 1000);

    const store2 = createPersistentWatchHistoryStore({
      storageDir: dir,
      ledgerOptions: { effectiveThresholdMs: 500, maxTickMs: 10000 }
    });
    assert.equal(store2.getAssetHistory('asset-mut').totalWatchMs, 1000);
    assert.equal(store2.getAssetHistory('asset-mut').effectivePlayCount, 1);
  });
});

runTest('10. Batch recordEvents protects against external mutation and partial WAL write failure', () => {
  withTempDir(dir => {
    let writeCount = 0;
    let failOnWriteNumber = 2;
    const faultFsOps = {
      ...fs,
      writeSync(fd, ...args) {
        writeCount += 1;
        if (failOnWriteNumber !== null && writeCount === failOnWriteNumber) {
          const err = new Error('Simulated partial batch failure');
          err.code = 'ENOSPC';
          throw err;
        }
        return fs.writeSync(fd, ...args);
      }
    };

    const store1 = createPersistentWatchHistoryStore({
      storageDir: dir,
      ledgerOptions: { effectiveThresholdMs: 1500, maxTickMs: 10000 },
      fsOps: faultFsOps
    });

    const batch = [
      {
        eventId: 'batch-1', assetId: 'asset-batch', sessionId: 's1', generation: 1, seq: 1,
        type: WATCH_EVENT_TYPE.WATCH_TICK, activeDeltaMs: 1000, timestamp: 1000,
        meta: { nested: 'ok' }
      },
      {
        eventId: 'batch-2', assetId: 'asset-batch', sessionId: 's1', generation: 1, seq: 2,
        type: WATCH_EVENT_TYPE.WATCH_TICK, activeDeltaMs: 1000, timestamp: 2000
      },
      {
        eventId: 'batch-3', assetId: 'asset-batch', sessionId: 's1', generation: 1, seq: 3,
        type: WATCH_EVENT_TYPE.WATCH_TICK, activeDeltaMs: 500, timestamp: 3000
      }
    ];

    assert.throws(() => store1.recordEvents(batch), err => err.code === 'ENOSPC');

    // Mutate batch objects after partial failure
    batch[0].activeDeltaMs = 0;
    batch[0].meta.nested = 'corrupted';

    // Only batch-1 was written to WAL and committed to memory
    assert.equal(store1.hasProcessedEvent('batch-1'), true);
    assert.equal(store1.hasProcessedEvent('batch-2'), false);
    assert.equal(store1.hasProcessedEvent('batch-3'), false);
    assert.equal(store1.getAssetHistory('asset-batch').totalWatchMs, 1000);
    assert.equal(store1.getStats().committedEventsCount, 1);

    // Retry remaining events after clearing fault
    failOnWriteNumber = null;
    const retryRes = store1.recordEvents(batch.slice(1));
    assert.equal(retryRes[0].accepted, true);
    assert.equal(retryRes[1].accepted, true);
    assert.equal(store1.getAssetHistory('asset-batch').totalWatchMs, 2500);

    store1.compact();
    const store2 = createPersistentWatchHistoryStore({
      storageDir: dir,
      ledgerOptions: { effectiveThresholdMs: 1500, maxTickMs: 10000 }
    });
    assert.equal(store2.getAssetHistory('asset-batch').totalWatchMs, 2500);
    assert.equal(store2.getAssetHistory('asset-batch').effectivePlayCount, 1);
  });
});

console.log('\n' + '-'.repeat(60));
console.log(`WATCH HISTORY PERSISTENCE TEST SUITE: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  process.exitCode = 1;
}
