import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluateRollingBackupRelease, releaseRollingBackup } from './src/normalization/rolling-backup-gate.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vreconder-rolling-gate-'));
const fakeBak = path.join(tmpDir, 'sample.mp4');
const fakeLog = path.join(tmpDir, 'deletions.jsonl');
fs.writeFileSync(fakeBak, 'synthetic-backup-bytes');

const basePass = {
  origFp: 'aaaabbbbccccdddd',
  newFp: '1111222233334444',
  backupPath: fakeBak,
  backupSha256: 'deadbeef',
  requiresReencoding: false,
  streamCopyVerified: true,
  streamsMatch: true,
  packetsMatch: true,
  durationMatch: true,
  chaptersAndMetadataIntact: true,
  playerLoadedRepaired: true,
  iphoneL1Pass: true,
  iphoneL2SustainedPass: true,
  iphoneSeekRecovered: true,
  historyAndPrefsIntact: true,
  noOpenTransactions: true,
  hasRecoveryAnomaly: false,
  retainedFileExists: true
};

// 1. Fails closed when player has not loaded repaired version
const r1 = evaluateRollingBackupRelease({ ...basePass, playerLoadedRepaired: false });
assert.equal(r1.eligible, false);
assert.ok(r1.reasons.includes('PLAYER_NOT_LOADED_REPAIRED'));

// 2. Fails closed when iPhone L2 seek/sustained proof missing
const r2 = evaluateRollingBackupRelease({ ...basePass, iphoneSeekRecovered: false });
assert.equal(r2.eligible, false);
assert.ok(r2.reasons.includes('MISSING_IPHONE_L2_SUSTAINED_AND_SEEK_PROOF'));

// 3. Protects configs/ledgers/certs/manifests even if all booleans are true
for (const badName of ['backup_manifest.json', 'ledger.journal.ndjson', 'server.key', 'media_health_registry.jsonl']) {
  const r3 = evaluateRollingBackupRelease({ ...basePass, backupPath: path.join(tmpDir, badName) });
  assert.equal(r3.eligible, false);
  assert.ok(r3.reasons.includes('NON_MEDIA_PROTECTED_FILE'));
}

// 4. Fails closed when transaction open or anomaly present
const r4 = evaluateRollingBackupRelease({ ...basePass, noOpenTransactions: false });
assert.equal(r4.eligible, false);
assert.ok(r4.reasons.includes('OPEN_TRANSACTION_OR_ANOMALY'));

// 5. Dry-run does not delete even when eligible
const r5 = releaseRollingBackup(basePass, { dryRun: true, deletionLogPath: fakeLog });
assert.equal(r5.evaluation.eligible, true);
assert.equal(r5.deleted, false);
assert.equal(fs.existsSync(fakeBak), true);

// 6. Real release deletes backup and records audit receipt
const r6 = releaseRollingBackup(basePass, { dryRun: false, deletionLogPath: fakeLog });
assert.equal(r6.deleted, true);
assert.equal(r6.freedBytes > 0, true);
assert.equal(fs.existsSync(fakeBak), false);
const lines = fs.readFileSync(fakeLog, 'utf8').trim().split('\n');
assert.equal(lines.length, 2);

fs.rmSync(tmpDir, { recursive: true, force: true });
console.log('ALL 6/6 ROLLING-BACKUP-GATE TESTS PASSED.');
