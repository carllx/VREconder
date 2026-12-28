import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getMediaFingerprint } from './src/normalization/fingerprint.mjs';
import {
  appendPlayerLoadEvidence,
  resolvePlayerLoadEvidencePath,
  recordPlayerLoadFromTelemetry
} from './src/normalization/player-load-evidence.mjs';
import { runRollingBackupReleasePlan } from './src/normalization/rolling-backup-release-runner.mjs';

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function setupFixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vreconder-rbr-test-'));
  const backupRoot = path.join(tmp, 'backups');
  const mediaRoot = path.join(tmp, 'media');
  const dataDir = path.join(tmp, 'data');
  fs.mkdirSync(backupRoot, { recursive: true });
  fs.mkdirSync(mediaRoot, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const origData = Buffer.from('original-hev1-bytes-fixture-0011223344');
  const repData = Buffer.from('repaired-hvc1-bytes-fixture-0011223344-plus8!');
  const origFp = '1111222233334444';
  const backupPath = path.join(backupRoot, `${origFp}.mp4`);
  const retainedPath = path.join(mediaRoot, 'sample.mp4');
  fs.writeFileSync(backupPath, origData);
  fs.writeFileSync(retainedPath, repData);
  const newFp = getMediaFingerprint(retainedPath).fingerprintId;

  const manifestPath = path.join(backupRoot, 'backup_manifest.json');
  const txJournalPath = path.join(backupRoot, 'tx_journal.json');
  const registryPath = path.join(dataDir, 'media_health_registry.jsonl');
  const deletionLogPath = path.join(tmp, 'audit', 'release.jsonl');
  const nowMs = Date.parse('2026-12-28T10:00:00.000Z');
  const evTime = '2026-12-28T09:00:00.000Z';

  const manifestEntry = {
    origFp,
    newFp,
    origPath: retainedPath,
    backupPath,
    backupBytes: origData.length,
    backupSha256: sha256(origData),
    videoPackets: 120,
    audioPackets: 90,
    durationDeltaSec: 0,
    metadataAndChaptersVerified: true,
    requiresReencoding: false,
    group: '10bit',
    status: 'SWAPPED_OK'
  };
  fs.writeFileSync(manifestPath, JSON.stringify({ entries: [manifestEntry] }));
  fs.writeFileSync(txJournalPath, JSON.stringify({ phase: 'CLEANED_UP', origFp, newFp }));
  fs.writeFileSync(path.join(dataDir, 'ledger.journal.ndjson'), JSON.stringify({ event: 'INIT' }) + '\n');
  fs.writeFileSync(path.join(dataDir, 'prototype_video_profiles.json'), JSON.stringify({ profiles: {} }));
  fs.writeFileSync(registryPath, JSON.stringify({
    fingerprintId: newFp,
    probeVerdict: 'PASS_VIDEO',
    deviceContext: { l1Verdict: 'L1_PASS', l2Verdict: 'L2_PASS', seekRecovered: true },
    timestamp: evTime
  }) + '\n');

  const config = {
    backupRoot, manifestPath, txJournalPath, dataDir, mediaRoot,
    registryPaths: [registryPath], deletionLogPath, dryRun: true, nowMs
  };
  return { tmp, backupRoot, mediaRoot, dataDir, backupPath, retainedPath, manifestPath, txJournalPath, deletionLogPath, origFp, newFp, evTime, manifestEntry, config };
}

const fullDeps = {
  fetchRangeStatus: async () => 206,
  fetchAdmission: async () => ({ allowed: true, classification: 'READY_DIRECT' })
};

async function run() {
  // 1. appendPlayerLoadEvidence rejects proxy sources
  {
    const fx = setupFixture();
    for (const badSrc of ['HTTP_206_ONLY', 'HTTP_RANGE_206', 'ADMISSION_ONLY', 'ADMISSION_CHECK', 'EXPECTED_FP_COPY']) {
      assert.throws(() => appendPlayerLoadEvidence(fx.dataDir, {
        fingerprintId: fx.newFp, relPath: 'sample.mp4', event: 'PLAYER_VIDEO_LOADED', source: badSrc, timestamp: fx.evTime
      }), /PLAYER_LOAD_FORBIDDEN_SOURCE/);
    }
    assert.throws(() => appendPlayerLoadEvidence(fx.dataDir, {
      fingerprintId: fx.newFp, relPath: 'sample.mp4', event: 'HTTP_RANGE_206', source: 'iphone-safari', timestamp: fx.evTime
    }), /PLAYER_LOAD_INVALID_EVENT/);
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }

  // 2. HTTP 206 only (no READY_DIRECT, no player load) -> REJECTED
  {
    const fx = setupFixture();
    const res = await runRollingBackupReleasePlan(fx.config, {
      fetchRangeStatus: async () => 206,
      fetchAdmission: async () => ({ allowed: false, classification: 'NEEDS_DEVICE_PROBE' })
    });
    assert.equal(res.eligibleCount, 0);
    assert.ok(res.retainReasonCounts.ADMISSION_READY_DIRECT_NOT_VERIFIED >= 1);
    assert.ok(res.retainReasonCounts.PLAYER_LOAD_EVIDENCE_MISSING_OR_INVALID >= 1);
    assert.ok(res.retainReasonCounts.PLAYER_NOT_LOADED_REPAIRED_FP >= 1);
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }

  // 3. READY_DIRECT only (no player load evidence) -> REJECTED
  {
    const fx = setupFixture();
    const res = await runRollingBackupReleasePlan(fx.config, fullDeps);
    assert.equal(res.eligibleCount, 0);
    assert.ok(res.retainReasonCounts.PLAYER_LOAD_EVIDENCE_MISSING_OR_INVALID >= 1);
    assert.ok(res.retainReasonCounts.PLAYER_NOT_LOADED_REPAIRED_FP >= 1);
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }

  // 4. Wrong fingerprint in player_load_evidence -> REJECTED
  {
    const fx = setupFixture();
    appendPlayerLoadEvidence(fx.dataDir, {
      fingerprintId: 'deadbeefdeadbeef', relPath: 'sample.mp4', event: 'PLAYER_VIDEO_LOADED', source: 'iphone-vr-player', timestamp: fx.evTime
    });
    const res = await runRollingBackupReleasePlan(fx.config, fullDeps);
    assert.equal(res.eligibleCount, 0);
    assert.ok(res.retainReasonCounts.PLAYER_LOAD_EVIDENCE_MISSING_OR_INVALID >= 1);
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }

  // 5. Missing manifest lossless fields (durationDeltaSec & metadataAndChaptersVerified) -> REJECTED
  {
    const fx = setupFixture();
    appendPlayerLoadEvidence(fx.dataDir, {
      fingerprintId: fx.newFp, relPath: 'sample.mp4', event: 'PLAYER_VIDEO_LOADED', source: 'iphone-vr-player', timestamp: fx.evTime
    });
    const stripped = { ...fx.manifestEntry };
    delete stripped.durationDeltaSec;
    delete stripped.metadataAndChaptersVerified;
    fs.writeFileSync(fx.manifestPath, JSON.stringify({ entries: [stripped] }));
    const res = await runRollingBackupReleasePlan(fx.config, fullDeps);
    assert.equal(res.eligibleCount, 0);
    assert.ok(res.retainReasonCounts.LOSSLESS_EQUIVALENCE_NOT_VERIFIED >= 1);
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }

  // 6. Unfinished tx_journal -> REJECTED
  {
    const fx = setupFixture();
    appendPlayerLoadEvidence(fx.dataDir, {
      fingerprintId: fx.newFp, relPath: 'sample.mp4', event: 'PLAYER_VIDEO_LOADED', source: 'iphone-vr-player', timestamp: fx.evTime
    });
    fs.writeFileSync(fx.txJournalPath, JSON.stringify({ phase: 'SWAPPED_OK', origFp: fx.origFp }));
    const res = await runRollingBackupReleasePlan(fx.config, fullDeps);
    assert.equal(res.eligibleCount, 0);
    assert.ok(res.retainReasonCounts.OPEN_TRANSACTION_OR_ANOMALY >= 1);
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }

  // 7. Crash-interrupted DELETE_INTENT without DELETE_COMMITTED -> REJECTED
  {
    const fx = setupFixture();
    appendPlayerLoadEvidence(fx.dataDir, {
      fingerprintId: fx.newFp, relPath: 'sample.mp4', event: 'PLAYER_VIDEO_LOADED', source: 'iphone-vr-player', timestamp: fx.evTime
    });
    fs.mkdirSync(path.dirname(fx.deletionLogPath), { recursive: true });
    fs.writeFileSync(fx.deletionLogPath, JSON.stringify({
      phase: 'DELETE_INTENT',
      backupPath: fx.backupPath,
      backupSha256: fx.manifestEntry.backupSha256,
      origFp: fx.origFp,
      newFp: fx.newFp
    }) + '\n');
    const res = await runRollingBackupReleasePlan(fx.config, fullDeps);
    assert.equal(res.eligibleCount, 0);
    assert.ok(res.retainReasonCounts.OPEN_TRANSACTION_OR_ANOMALY >= 1);
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }

  // 8. Corrupt ledger.journal.ndjson -> REJECTED
  {
    const fx = setupFixture();
    appendPlayerLoadEvidence(fx.dataDir, {
      fingerprintId: fx.newFp, relPath: 'sample.mp4', event: 'PLAYER_VIDEO_LOADED', source: 'iphone-vr-player', timestamp: fx.evTime
    });
    fs.writeFileSync(path.join(fx.dataDir, 'ledger.journal.ndjson'), '{bad-json\n');
    const res = await runRollingBackupReleasePlan(fx.config, fullDeps);
    assert.equal(res.eligibleCount, 0);
    assert.ok(res.retainReasonCounts.HISTORY_OR_PREFS_NOT_VERIFIED >= 1);
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }

  // 9. Full real-evidence dry-run -> ELIGIBLE, deletedCount=0, freedGiB=0
  // 10. Real isolated execute -> deletedCount=1, backup removed, audit committed
  {
    const fx = setupFixture();
    appendPlayerLoadEvidence(fx.dataDir, {
      fingerprintId: fx.newFp, relPath: 'sample.mp4', event: 'PLAYER_FRAME_RENDERED', source: 'iphone-vr-player', timestamp: fx.evTime
    });
    assert.equal(fs.existsSync(resolvePlayerLoadEvidencePath(fx.dataDir)), true);

    const dry = await runRollingBackupReleasePlan({ ...fx.config, dryRun: true }, fullDeps);
    assert.equal(dry.eligibleCount, 1);
    assert.equal(dry.deletedCount, 0);
    assert.equal(dry.freedGiB, 0);
    assert.equal(fs.existsSync(fx.backupPath), true);

    const execRes = await runRollingBackupReleasePlan({ ...fx.config, dryRun: false }, fullDeps);
    assert.equal(execRes.eligibleCount, 1);
    assert.equal(execRes.deletedCount, 1);
    assert.equal(fs.existsSync(fx.backupPath), false);
    assert.equal(fs.existsSync(fx.retainedPath), true);
    const logLines = fs.readFileSync(fx.deletionLogPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.ok(logLines.some(l => l.phase === 'DELETE_INTENT'));
    assert.ok(logLines.some(l => l.phase === 'DELETE_COMMITTED'));
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }

  // 11. recordPlayerLoadFromTelemetry records only on real frame cadence and blocks path traversal
  {
    const fx = setupFixture();
    const zeroFrame = recordPlayerLoadFromTelemetry({
      dataDir: fx.dataDir,
      mediaRoot: fx.mediaRoot,
      payload: { type: 'telemetry_sync', mediaPath: 'sample.mp4', perf: { cadence: { rvfcPerSec: 0, videoUploadsPerSec: 0 } } }
    });
    assert.equal(zeroFrame, null);
    const traversal = recordPlayerLoadFromTelemetry({
      dataDir: fx.dataDir,
      mediaRoot: fx.mediaRoot,
      payload: { type: 'telemetry_sync', mediaPath: '../backups/1111222233334444.mp4', perf: { cadence: { rvfcPerSec: 30 } } }
    });
    assert.equal(traversal, null);
    const real = recordPlayerLoadFromTelemetry({
      dataDir: fx.dataDir,
      mediaRoot: fx.mediaRoot,
      payload: { type: 'telemetry_sync', mediaPath: 'sample.mp4', perf: { cadence: { rvfcPerSec: 30, videoUploadsPerSec: 29 } }, serverTimestamp: fx.evTime }
    });
    assert.ok(real);
    assert.equal(real.fingerprintId, fx.newFp);
    assert.equal(real.event, 'PLAYER_FRAME_RENDERED');
    assert.equal(real.source, 'vr-player-telemetry-sync');
    fs.rmSync(fx.tmp, { recursive: true, force: true });
  }

  console.log('ALL 11/11 ROLLING-BACKUP-RELEASE-RUNNER TESTS PASSED.');
}

run().catch(err => {
  console.error('TEST_FAILED:', err);
  process.exit(1);
});
