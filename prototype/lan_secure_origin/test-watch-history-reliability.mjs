import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  HISTORY_STATUS,
  WATCH_EVENT_TYPE
} from './src/telemetry/watch-history-ledger.mjs';
import {
  PERSISTENCE_ERROR_CODES,
  WatchHistoryPersistenceError,
  createPersistentWatchHistoryStore
} from './src/telemetry/watch-history-persistence.mjs';

let passed = 0;
let failed = 0;

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vre-wh-rel-'));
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

function makeTick(eventId, seq, activeDeltaMs, assetId = 'asset-1', sessionId = 's1', extra = {}) {
  return {
    eventId,
    sessionId,
    generation: 1,
    assetId,
    type: WATCH_EVENT_TYPE.WATCH_TICK,
    seq,
    timestamp: 1000 + seq * 1000,
    activeDeltaMs,
    ...extra
  };
}

function makePlay(eventId, seq, assetId = 'asset-1', sessionId = 's1') {
  return {
    eventId,
    sessionId,
    generation: 1,
    assetId,
    type: WATCH_EVENT_TYPE.PLAY,
    seq,
    timestamp: 1000 + seq * 1000
  };
}

console.log('=== WATCH HISTORY RELIABILITY & FAULT-INJECTION TEST SUITE ===\n');

runTest('1. Browser Case 1: WAL writeSync EISDIR leaves live memory untouched; retry & restart preserve 1000ms PLAYED', () => {
  withTempDir(dir => {
    let failNextJournalWrite = true;
    const fsOps = {
      ...fs,
      writeSync(fd, data, ...rest) {
        if (failNextJournalWrite && typeof data === 'string' && data.includes('"tick-bc1"')) {
          failNextJournalWrite = false;
          const err = new Error('EISDIR: illegal operation on a directory, write');
          err.code = 'EISDIR';
          throw err;
        }
        return fs.writeSync(fd, data, ...rest);
      }
    };

    const ledgerOptions = { effectiveThresholdMs: 1000, maxTickMs: 10000 };
    const store1 = createPersistentWatchHistoryStore({ storageDir: dir, ledgerOptions, fsOps });
    store1.recordEvent(makePlay('play-bc1', 1));

    const tickEvent = makeTick('tick-bc1', 2, 1000);
    assert.throws(
      () => store1.recordEvent(tickEvent),
      err => err && err.code === 'EISDIR'
    );

    const afterFail = store1.getAssetHistory('asset-1');
    assert.equal(afterFail.totalWatchMs, 0);
    assert.equal(store1.hasProcessedEvent('tick-bc1'), false);

    const retryRes = store1.recordEvent(tickEvent);
    assert.equal(retryRes.accepted, true);
    assert.equal(retryRes.deduplicated, false);
    assert.equal(store1.getAssetHistory('asset-1').totalWatchMs, 1000);
    assert.equal(store1.getAssetHistory('asset-1').historyStatus, HISTORY_STATUS.PLAYED);

    const store2 = createPersistentWatchHistoryStore({ storageDir: dir, ledgerOptions });
    const restarted = store2.getAssetHistory('asset-1');
    assert.equal(restarted.totalWatchMs, 1000);
    assert.equal(restarted.historyStatus, HISTORY_STATUS.PLAYED);
    assert.equal(restarted.effectivePlayCount, 1);
  });
});

runTest('2. Browser Case 2a: 1000ms -> compact -> 1000ms -> compact -> corrupt primary recovers full 2000ms from .bak + .prev.ndjson', () => {
  withTempDir(dir => {
    const ledgerOptions = { effectiveThresholdMs: 1000, maxTickMs: 10000 };
    const store1 = createPersistentWatchHistoryStore({ storageDir: dir, ledgerOptions });

    store1.recordEvents([makePlay('p1', 1), makeTick('t1', 2, 1000)]);
    store1.compact();
    assert.equal(store1.getAssetHistory('asset-1').totalWatchMs, 1000);

    store1.recordEvent(makeTick('t2', 3, 1000));
    store1.compact();
    assert.equal(store1.getAssetHistory('asset-1').totalWatchMs, 2000);

    const paths = store1.getPaths();
    fs.writeFileSync(paths.checkpointPath, '{"corrupt": true', 'utf8');

    const store2 = createPersistentWatchHistoryStore({ storageDir: dir, ledgerOptions });
    const diag = store2.getRecoveryDiagnostics();
    assert.equal(diag.recoveredFromBackup, true);
    assert.equal(diag.recoveredFromBackupWithJournal, true);
    assert.equal(store2.getAssetHistory('asset-1').totalWatchMs, 2000);
    assert.equal(store2.getAssetHistory('asset-1').historyStatus, HISTORY_STATUS.PLAYED);

    const store3 = createPersistentWatchHistoryStore({ storageDir: dir, ledgerOptions });
    assert.equal(store3.getAssetHistory('asset-1').totalWatchMs, 2000);
  });
});

runTest('3. Browser Case 2b: corrupt primary + missing or corrupt .prev.ndjson throws CORRUPT_CHECKPOINT_DATA_GAP without overwriting .bak or journals', () => {
  for (const mode of ['missing', 'corrupt']) {
    withTempDir(dir => {
      const ledgerOptions = { effectiveThresholdMs: 1000, maxTickMs: 10000 };
      const store1 = createPersistentWatchHistoryStore({ storageDir: dir, ledgerOptions });
      store1.recordEvents([makePlay('p1', 1), makeTick('t1', 2, 1000)]);
      store1.compact();
      store1.recordEvent(makeTick('t2', 3, 1000));
      store1.compact();

      const paths = store1.getPaths();
      const bakBefore = fs.readFileSync(paths.checkpointBakPath, 'utf8');
      const journalBefore = fs.readFileSync(paths.journalPath, 'utf8');

      fs.writeFileSync(paths.checkpointPath, 'NOT_JSON', 'utf8');
      let prevBefore = null;
      if (mode === 'missing') {
        fs.unlinkSync(paths.journalPrevPath);
      } else {
        prevBefore = '{bad-ndjson-line\n';
        fs.writeFileSync(paths.journalPrevPath, prevBefore, 'utf8');
      }

      assert.throws(
        () => createPersistentWatchHistoryStore({ storageDir: dir, ledgerOptions }),
        err => err instanceof WatchHistoryPersistenceError &&
          err.code === PERSISTENCE_ERROR_CODES.CORRUPT_CHECKPOINT_DATA_GAP
      );

      assert.equal(fs.readFileSync(paths.checkpointBakPath, 'utf8'), bakBefore);
      assert.equal(fs.readFileSync(paths.journalPath, 'utf8'), journalBefore);
      if (mode === 'missing') {
        assert.equal(fs.existsSync(paths.journalPrevPath), false);
      } else {
        assert.equal(fs.readFileSync(paths.journalPrevPath, 'utf8'), prevBefore);
      }
    });
  }
});

runTest('4. Fault Scenario: fsyncSync EIO failure leaves live memory untouched and retry succeeds', () => {
  withTempDir(dir => {
    let failFsync = false;
    const fsOps = {
      ...fs,
      fsyncSync(fd) {
        if (failFsync) {
          failFsync = false;
          const err = new Error('EIO: i/o error, fsync');
          err.code = 'EIO';
          throw err;
        }
        return fs.fsyncSync(fd);
      }
    };

    const ledgerOptions = { effectiveThresholdMs: 1000, maxTickMs: 10000 };
    const store1 = createPersistentWatchHistoryStore({ storageDir: dir, ledgerOptions, fsOps });
    store1.recordEvent(makePlay('p-eio', 1));

    failFsync = true;
    const tick = makeTick('t-eio', 2, 1500);
    assert.throws(() => store1.recordEvent(tick), err => err && err.code === 'EIO');

    assert.equal(store1.getAssetHistory('asset-1').totalWatchMs, 0);
    assert.equal(store1.hasProcessedEvent('t-eio'), false);

    const retry = store1.recordEvent(tick);
    assert.equal(retry.accepted, true);
    assert.equal(retry.deduplicated, false);
    assert.equal(store1.getAssetHistory('asset-1').totalWatchMs, 1500);

    const store2 = createPersistentWatchHistoryStore({ storageDir: dir, ledgerOptions });
    assert.equal(store2.getAssetHistory('asset-1').totalWatchMs, 1500);
  });
});

runTest('5. Fault Scenario: snapshot switchover interruption (pre-rename .tmp + marker, and post-rename un-truncated journal)', () => {
  withTempDir(dir => {
    const ledgerOptions = { effectiveThresholdMs: 1000, maxTickMs: 10000 };
    const store1 = createPersistentWatchHistoryStore({ storageDir: dir, ledgerOptions });
    store1.recordEvents([makePlay('p1', 1), makeTick('t1', 2, 1000)]);
    store1.compact();

    store1.recordEvent(makeTick('t2', 3, 1200));
    assert.throws(
      () => store1.compact({
        afterSwitchoverMarker: () => {
          throw new Error('SIMULATED_CRASH_PRE_RENAME');
        }
      }),
      /SIMULATED_CRASH_PRE_RENAME/
    );

    const paths = store1.getPaths();
    assert.equal(fs.existsSync(paths.switchoverMarkerPath), true);
    assert.equal(fs.existsSync(paths.checkpointTmpPath), true);

    const recoveredPre = createPersistentWatchHistoryStore({ storageDir: dir, ledgerOptions });
    assert.equal(recoveredPre.getRecoveryDiagnostics().recoveredInterruptedSwitchover, true);
    assert.equal(recoveredPre.getAssetHistory('asset-1').totalWatchMs, 2200);
    assert.equal(fs.existsSync(paths.switchoverMarkerPath), false);
    assert.equal(fs.existsSync(paths.checkpointTmpPath), false);

    recoveredPre.recordEvent(makeTick('t3', 4, 800));
    assert.throws(
      () => recoveredPre.compact({
        afterCheckpointRename: () => {
          throw new Error('SIMULATED_CRASH_POST_RENAME');
        }
      }),
      /SIMULATED_CRASH_POST_RENAME/
    );

    assert.equal(fs.existsSync(paths.switchoverMarkerPath), true);
    assert.ok(fs.readFileSync(paths.journalPath, 'utf8').length > 0);

    const recoveredPost = createPersistentWatchHistoryStore({ storageDir: dir, ledgerOptions });
    const diagPost = recoveredPost.getRecoveryDiagnostics();
    assert.equal(diagPost.recoveredInterruptedSwitchover, true);
    assert.ok(diagPost.journalPreCheckpointSkipped >= 1);
    assert.equal(recoveredPost.getAssetHistory('asset-1').totalWatchMs, 3000);
    assert.equal(fs.existsSync(paths.switchoverMarkerPath), false);
    assert.equal(fs.readFileSync(paths.journalPath, 'utf8'), '');
  });
});

runTest('6. Fault Scenario: corrupt primary checkpoint with post-compact WAL events recovers 100%', () => {
  withTempDir(dir => {
    const ledgerOptions = { effectiveThresholdMs: 1000, maxTickMs: 10000 };
    const store1 = createPersistentWatchHistoryStore({ storageDir: dir, ledgerOptions });
    store1.recordEvents([makePlay('p1', 1), makeTick('t1', 2, 1000)]);
    store1.compact();
    store1.recordEvent(makeTick('t2', 3, 500));
    store1.compact();
    store1.recordEvent(makeTick('t3', 4, 700));

    const paths = store1.getPaths();
    fs.writeFileSync(paths.checkpointPath, '{"version": 999, "broken": true}', 'utf8');

    const store2 = createPersistentWatchHistoryStore({ storageDir: dir, ledgerOptions });
    const diag = store2.getRecoveryDiagnostics();
    assert.equal(diag.recoveredFromBackupWithJournal, true);
    assert.equal(diag.journalEventsReplayed, 1);
    assert.equal(store2.getAssetHistory('asset-1').totalWatchMs, 2200);
  });
});

runTest('7. Fault Scenario: corrupt .bak while primary valid succeeds; both corrupt throws CORRUPT_CHECKPOINT_DATA_GAP', () => {
  withTempDir(dir => {
    const ledgerOptions = { effectiveThresholdMs: 1000, maxTickMs: 10000 };
    const store1 = createPersistentWatchHistoryStore({ storageDir: dir, ledgerOptions });
    store1.recordEvents([makePlay('p1', 1), makeTick('t1', 2, 1000)]);
    store1.compact();
    store1.recordEvent(makeTick('t2', 3, 500));
    store1.compact();

    const paths = store1.getPaths();
    fs.writeFileSync(paths.checkpointBakPath, '{corrupt-backup', 'utf8');

    const store2 = createPersistentWatchHistoryStore({ storageDir: dir, ledgerOptions });
    assert.equal(store2.getRecoveryDiagnostics().recoveredFromBackup, false);
    assert.equal(store2.getAssetHistory('asset-1').totalWatchMs, 1500);

    fs.writeFileSync(paths.checkpointPath, '{corrupt-primary', 'utf8');
    assert.throws(
      () => createPersistentWatchHistoryStore({ storageDir: dir, ledgerOptions }),
      err => err instanceof WatchHistoryPersistenceError &&
        err.code === PERSISTENCE_ERROR_CODES.CORRUPT_CHECKPOINT_DATA_GAP
    );
  });
});

runTest('8. Fault Scenario: continuous multi-round compactions (5 rounds) preserve exact cumulative state', () => {
  withTempDir(dir => {
    const ledgerOptions = { effectiveThresholdMs: 1000, maxTickMs: 10000 };
    const store1 = createPersistentWatchHistoryStore({ storageDir: dir, ledgerOptions });

    store1.recordEvent(makePlay('p-a', 1, 'asset-a', 's-a'));
    store1.recordEvent(makePlay('p-b', 1, 'asset-b', 's-b'));

    let seq = 2;
    for (let round = 1; round <= 5; round += 1) {
      store1.recordEvents([
        makeTick(`a-r${round}`, seq, 400, 'asset-a', 's-a'),
        makeTick(`b-r${round}`, seq, 600, 'asset-b', 's-b')
      ]);
      seq += 1;
      const comp = store1.compact();
      assert.equal(comp.assetsCount, 2);
    }

    const store2 = createPersistentWatchHistoryStore({ storageDir: dir, ledgerOptions });
    assert.equal(store2.getAssetHistory('asset-a').totalWatchMs, 2000);
    assert.equal(store2.getAssetHistory('asset-a').historyStatus, HISTORY_STATUS.PLAYED);
    assert.equal(store2.getAssetHistory('asset-b').totalWatchMs, 3000);
    assert.equal(store2.getAssetHistory('asset-b').historyStatus, HISTORY_STATUS.PLAYED);
    assert.equal(store2.getStats().checkpointSeq, 12);
    assert.deepEqual(store2.toVerifiedHistoryMap(), store1.toVerifiedHistoryMap());
  });
});

runTest('9. Fault Scenario: cross-restart duplicate eventId replay (WAL + post-compact + journal-level duplicate)', () => {
  withTempDir(dir => {
    const ledgerOptions = { effectiveThresholdMs: 1000, maxTickMs: 10000 };
    const store1 = createPersistentWatchHistoryStore({ storageDir: dir, ledgerOptions });
    const p1 = makePlay('dup-p1', 1);
    const t1 = makeTick('dup-t1', 2, 1000);
    store1.recordEvents([p1, t1]);

    const paths = store1.getPaths();
    // Append a duplicate journal record directly to simulate crash/replay duplication
    fs.appendFileSync(paths.journalPath, `${JSON.stringify({ journalSeq: 3, event: t1 })}\n`, 'utf8');

    const store2 = createPersistentWatchHistoryStore({ storageDir: dir, ledgerOptions });
    assert.equal(store2.getRecoveryDiagnostics().journalDuplicatesSkipped, 1);
    assert.equal(store2.getAssetHistory('asset-1').totalWatchMs, 1000);

    const journalSizeBefore = fs.statSync(paths.journalPath).size;
    const replayPreCompact = store2.recordEvent(t1);
    assert.equal(replayPreCompact.accepted, false);
    assert.equal(replayPreCompact.deduplicated, true);
    assert.equal(fs.statSync(paths.journalPath).size, journalSizeBefore);

    store2.compact();
    const store3 = createPersistentWatchHistoryStore({ storageDir: dir, ledgerOptions });
    const replayPostCompact = store3.recordEvent(t1);
    assert.equal(replayPostCompact.accepted, false);
    assert.equal(replayPostCompact.deduplicated, true);
    assert.equal(store3.getAssetHistory('asset-1').totalWatchMs, 1000);
  });
});

runTest('10. Fault Scenario: event object & nested object reference pollution after recordEvent -> compact -> restart', () => {
  withTempDir(dir => {
    const ledgerOptions = { effectiveThresholdMs: 1000, maxTickMs: 10000 };
    const store1 = createPersistentWatchHistoryStore({ storageDir: dir, ledgerOptions });
    store1.recordEvent(makePlay('p-mut', 1));

    const mutableEvent = makeTick('t-mut', 2, 1200, 'asset-1', 's1', {
      meta: { source: 'player', nested: { count: 1 } }
    });
    store1.recordEvent(mutableEvent);

    // Mutate caller's event and nested objects after recording
    mutableEvent.activeDeltaMs = 999999;
    mutableEvent.type = WATCH_EVENT_TYPE.CONFIRM_ZERO;
    mutableEvent.meta.source = 'corrupted';
    mutableEvent.meta.nested.count = 999;

    store1.compact();
    const store2 = createPersistentWatchHistoryStore({ storageDir: dir, ledgerOptions });
    const hist = store2.getAssetHistory('asset-1');
    assert.equal(hist.totalWatchMs, 1200);
    assert.equal(hist.historyStatus, HISTORY_STATUS.PLAYED);

    const cp = JSON.parse(fs.readFileSync(store2.getPaths().checkpointPath, 'utf8'));
    assert.equal(cp.assetsById['asset-1'].totalWatchMs, 1200);
  });
});

runTest('11. Fault Scenario: exceeding bounded cache window (maxBoundedSeenIds: 20, 100 events) preserves 100% accurate totals', () => {
  withTempDir(dir => {
    const store1 = createPersistentWatchHistoryStore({
      storageDir: dir,
      effectiveThresholdMs: 1000,
      maxTickMs: 5000,
      maxBoundedSeenIds: 20
    });

    store1.recordEvent(makePlay('play-bound-1', 1, 'asset-bound', 's-bound'));
    for (let i = 1; i <= 100; i += 1) {
      const res = store1.recordEvent(
        makeTick(`tick-bound-${i}`, i + 1, 100, 'asset-bound', 's-bound')
      );
      assert.equal(res.accepted, true);
      if (i % 25 === 0) store1.compact();
    }

    const cp = JSON.parse(fs.readFileSync(store1.getPaths().checkpointPath, 'utf8'));
    assert.ok(cp.seenEventIds.length <= 20, `expected <= 20 seenEventIds, got ${cp.seenEventIds.length}`);

    const store2 = createPersistentWatchHistoryStore({
      storageDir: dir,
      effectiveThresholdMs: 1000,
      maxTickMs: 5000,
      maxBoundedSeenIds: 20
    });
    const hist = store2.getAssetHistory('asset-bound');
    assert.equal(hist.totalWatchMs, 10000);
    assert.equal(hist.effectivePlayCount, 1);
    assert.equal(hist.historyStatus, HISTORY_STATUS.PLAYED);
  });
});

runTest('12. Browser Backup Journal Integrity (3x1000ms): full prev recovers 3000ms; empty or truncated-last-record throws CORRUPT_CHECKPOINT_DATA_GAP', () => {
  for (const mode of ['full', 'empty', 'delete-last-record']) {
    withTempDir(dir => {
      const ledgerOptions = { effectiveThresholdMs: 1000, maxTickMs: 10000 };
      const store1 = createPersistentWatchHistoryStore({ storageDir: dir, ledgerOptions });

      store1.recordEvents([makePlay('p-3k', 1), makeTick('t1-3k', 2, 1000)]);
      store1.compact();
      assert.equal(store1.getAssetHistory('asset-1').totalWatchMs, 1000);

      store1.recordEvents([makeTick('t2-3k', 3, 1000), makeTick('t3-3k', 4, 1000)]);
      store1.compact();
      assert.equal(store1.getAssetHistory('asset-1').totalWatchMs, 3000);

      const paths = store1.getPaths();
      const bakBefore = fs.readFileSync(paths.checkpointBakPath, 'utf8');
      const journalBefore = fs.readFileSync(paths.journalPath, 'utf8');
      const metaBefore = fs.readFileSync(paths.checkpointMetaPath, 'utf8');

      fs.writeFileSync(paths.checkpointPath, '{CORRUPT_PRIMARY', 'utf8');

      if (mode === 'full') {
        const store2 = createPersistentWatchHistoryStore({ storageDir: dir, ledgerOptions });
        const diag = store2.getRecoveryDiagnostics();
        assert.equal(diag.recoveredFromBackup, true);
        assert.equal(diag.recoveredFromBackupWithJournal, true);
        assert.equal(store2.getAssetHistory('asset-1').totalWatchMs, 3000);
        assert.equal(store2.getAssetHistory('asset-1').historyStatus, HISTORY_STATUS.PLAYED);
      } else {
        let prevAfterTamper = '';
        if (mode === 'delete-last-record') {
          const lines = fs.readFileSync(paths.journalPrevPath, 'utf8').trimEnd().split('\n');
          assert.equal(lines.length, 2);
          prevAfterTamper = `${lines[0]}\n`;
        }
        fs.writeFileSync(paths.journalPrevPath, prevAfterTamper, 'utf8');

        assert.throws(
          () => createPersistentWatchHistoryStore({ storageDir: dir, ledgerOptions }),
          err => err instanceof WatchHistoryPersistenceError &&
            err.code === PERSISTENCE_ERROR_CODES.CORRUPT_CHECKPOINT_DATA_GAP
        );

        assert.equal(fs.readFileSync(paths.checkpointBakPath, 'utf8'), bakBefore);
        assert.equal(fs.readFileSync(paths.journalPath, 'utf8'), journalBefore);
        assert.equal(fs.readFileSync(paths.checkpointMetaPath, 'utf8'), metaBefore);
        assert.equal(fs.readFileSync(paths.journalPrevPath, 'utf8'), prevAfterTamper);
      }
    });
  }
});

console.log(`\nReliability Results: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
