import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluateRollingBackupRelease, releaseRollingBackup } from './src/normalization/rolling-backup-gate.mjs';
import { getMediaFingerprint } from './src/normalization/fingerprint.mjs';

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vreconder-rbg-hardened-'));
const backupRoot = path.join(tmp, 'backups');
const prodRoot = path.join(tmp, 'prod_media');
fs.mkdirSync(backupRoot, { recursive: true });
fs.mkdirSync(prodRoot, { recursive: true });

const origData = Buffer.from('original-hev1-synthetic-content-12345');
const repData = Buffer.from('repaired-hvc1-synthetic-content-12345-8bytes!!');
const backupPath = path.join(backupRoot, 'aaaabbbbccccdddd.mp4');
const retainedPath = path.join(prodRoot, 'movie.mp4');
const manifestPath = path.join(backupRoot, 'backup_manifest.json');
const logPath = path.join(tmp, 'audit', 'rolling_delete.jsonl');

fs.writeFileSync(backupPath, origData);
fs.writeFileSync(retainedPath, repData);
const realRetainedFp = getMediaFingerprint(retainedPath).fingerprintId;
fs.writeFileSync(manifestPath, JSON.stringify({
  entries: [{
    origFp: 'aaaabbbbccccdddd',
    newFp: realRetainedFp,
    backupPath,
    backupBytes: origData.length,
    backupSha256: sha256(origData),
    status: 'SWAPPED_OK'
  }]
}));

const nowMs = Date.parse('2026-12-26T15:00:00.000Z');
const baseReq = {
  backupRoot,
  backupPath,
  retainedPath,
  manifestPath,
  forbiddenRoots: [prodRoot],
  expectedOrigFp: 'aaaabbbbccccdddd',
  expectedNewFp: realRetainedFp,
  nowMs,
  playbackEvidence: {
    fingerprintId: realRetainedFp,
    probeVerdict: 'PASS_VIDEO',
    deviceContext: { l1Verdict: 'L1_PASS', l2Verdict: 'L2_PASS', seekRecovered: true },
    timestamp: '2026-12-26T14:00:00.000Z'
  },
  runtimeChecks: {
    playerLoadedFingerprintId: realRetainedFp,
    requiresReencoding: false,
    packetsVerified: true,
    durationVerified: true,
    metadataAndChaptersVerified: true,
    historyAndPrefsVerified: true,
    openTransactionCount: 0,
    hasRecoveryAnomaly: false
  }
};

// 1. Misdirected to production media root
const r1 = evaluateRollingBackupRelease({ ...baseReq, backupPath: retainedPath });
assert.equal(r1.eligible, false);
assert.ok(r1.reasons.includes('BACKUP_OUTSIDE_AUTHORIZED_ROOT'));
assert.ok(r1.reasons.includes('BACKUP_INSIDE_FORBIDDEN_PRODUCTION_ROOT'));

// 2. Wrong fingerprint (evidence bound to old/other file)
const r2 = evaluateRollingBackupRelease({ ...baseReq, playbackEvidence: { ...baseReq.playbackEvidence, fingerprintId: 'wrongfp000000000' } });
assert.equal(r2.eligible, false);
assert.ok(r2.reasons.includes('PLAYBACK_EVIDENCE_FP_MISMATCH'));

// 3. Missing retained file
const r3 = evaluateRollingBackupRelease({ ...baseReq, retainedPath: path.join(prodRoot, 'missing.mp4') });
assert.equal(r3.eligible, false);
assert.ok(r3.reasons.includes('RETAINED_FILE_MISSING'));

// 4. Forged bare booleans without manifest/evidence
const r4 = evaluateRollingBackupRelease({ backupRoot, backupPath, retainedPath, eligible: true, streamCopyVerified: true });
assert.equal(r4.eligible, false);
assert.ok(r4.reasons.includes('BACKUP_MANIFEST_MISSING'));
assert.ok(r4.reasons.includes('MISSING_PLAYBACK_EVIDENCE'));

// 5. Expired playback evidence (> 30d old)
const r5 = evaluateRollingBackupRelease({
  ...baseReq,
  playbackEvidence: { ...baseReq.playbackEvidence, timestamp: '2026-10-01T00:00:00.000Z' }
});
assert.equal(r5.eligible, false);
assert.ok(r5.reasons.includes('PLAYBACK_EVIDENCE_EXPIRED'));

// 6. Backup tampered (SHA-256 mismatch)
fs.writeFileSync(backupPath, Buffer.from('corrupted-bytes-same-length-123456789'));
const r6 = evaluateRollingBackupRelease(baseReq);
assert.equal(r6.eligible, false);
assert.ok(r6.reasons.includes('BACKUP_SHA256_MISMATCH'));
fs.writeFileSync(backupPath, origData); // restore for next checks

// 7. Dry-run MUST report freedBytes === 0 (never counts as freed!)
const r7 = releaseRollingBackup(baseReq, { dryRun: true, deletionLogPath: logPath });
assert.equal(r7.evaluation.eligible, true);
assert.equal(r7.deleted, false);
assert.equal(r7.freedBytes, 0);
assert.equal(r7.candidateBytes, origData.length);
assert.equal(fs.existsSync(backupPath), true);

// 8. Audit log write failure MUST abort deletion
const badLogPath = path.join(backupPath, 'impossible.jsonl'); // file as parent dir -> throws ENOTDIR
let threw = false;
try {
  releaseRollingBackup(baseReq, { dryRun: false, deletionLogPath: badLogPath });
} catch {
  threw = true;
}
assert.equal(threw, true);
assert.equal(fs.existsSync(backupPath), true);

// 9. Real isolated deletion writes DELETE_INTENT then DELETE_COMMITTED
const r9 = releaseRollingBackup(baseReq, { dryRun: false, deletionLogPath: logPath });
assert.equal(r9.deleted, true);
assert.equal(r9.freedBytes, origData.length);
assert.equal(fs.existsSync(backupPath), false);
assert.equal(fs.existsSync(retainedPath), true);
const logRecords = fs.readFileSync(logPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
assert.ok(logRecords.some(r => r.phase === 'DELETE_INTENT'));
assert.ok(logRecords.some(r => r.phase === 'DELETE_COMMITTED' && r.freedBytes === origData.length));

// 10. Swapped/wrong retained file fails even when caller passes matching expectedNewFp
fs.writeFileSync(backupPath, origData);
const wrongRetained = path.join(prodRoot, 'different_movie.mp4');
fs.writeFileSync(wrongRetained, Buffer.from('completely-different-file-bytes-larger-than-original-1234567890'));
const r10 = evaluateRollingBackupRelease({ ...baseReq, retainedPath: wrongRetained });
assert.equal(r10.eligible, false);
assert.ok(r10.reasons.includes('RETAINED_ACTUAL_FP_MISMATCH_MANIFEST'));

fs.rmSync(tmp, { recursive: true, force: true });
console.log('ALL 10/10 HARDENED ROLLING-BACKUP-GATE TESTS PASSED.');
