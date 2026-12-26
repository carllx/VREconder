import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getMediaFingerprint } from './src/normalization/fingerprint.mjs';
import {
  appendRegistryRecordStrict,
  assertSufficientDiskSpace,
  commitVerifiedSwapWithAppendOnlyRegistry,
  copyBackupNoOverwrite,
  recoverPendingRollingTransaction,
  shouldYieldForPlayback
} from './scripts/run-rolling-recovery.mjs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const SAFETY_MOD = path.join(THIS_DIR, 'src', 'normalization', 'rolling-tx-safety.mjs');
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vreconder-rolling-e2e-'));
const regPath = path.join(tmp, 'media_health_registry.jsonl');
const manifestPath = path.join(tmp, 'backup_manifest.json');
const txPath = path.join(tmp, 'tx_journal.json');
const bakDir = path.join(tmp, 'backups');
fs.mkdirSync(bakDir, { recursive: true });

const origBytes = Buffer.from('synthetic-hev1-original-media-payload-0123456789');
const newBytes = Buffer.from('synthetic-hvc1-repaired-media-payload-0123456789+8bytes');
const origPath = path.join(tmp, 'movie.mp4');
const tmpOut = path.join(tmp, 'movie.partial.mp4');
const bakPath = path.join(bakDir, 'orig1.mp4');

// 1. copyBackupNoOverwrite: creates backup, reuses matching backup, rejects differing backup!
fs.writeFileSync(origPath, origBytes);
const b1 = await copyBackupNoOverwrite(origPath, bakPath);
assert.equal(b1.reused, false);
assert.equal(b1.sha256, sha256(origBytes));
const b2 = await copyBackupNoOverwrite(origPath, bakPath);
assert.equal(b2.reused, true, 'Identical existing backup must be reused');
const bakCorrupt = path.join(bakDir, 'corrupt.mp4');
fs.writeFileSync(bakCorrupt, Buffer.from('different-existing-backup-bytes'));
await assert.rejects(() => copyBackupNoOverwrite(origPath, bakCorrupt), /BACKUP_EXISTS_SHA256_MISMATCH/);
console.log('  [PASS] 1. Backup never overwrites; matching SHA-256 reuses; mismatch aborts');

// 2. Normal transactional swap + idempotent re-run (no duplicate registry entries)
fs.writeFileSync(tmpOut, newBytes);
const m = { entries: [] };
const e1 = { origFp: 'orig1', backupSha256: b1.sha256, status: 'READY_TO_SWAP' };
m.entries.push(e1);
const r1 = commitVerifiedSwapWithAppendOnlyRegistry({
  origPath, tmpOut, expectedOutBytes: newBytes.length,
  registryPath: regPath, manifestPath, txJournalPath: txPath, manifest: m, entry: e1,
  registryRecord: { replacesFingerprintId: 'orig1', backupSha256: b1.sha256 }
});
assert.equal(r1.committed, true);
assert.equal(fs.readFileSync(origPath).equals(newBytes), true);
const regAfter1 = fs.readFileSync(regPath, 'utf8').trim().split('\n');
assert.equal(regAfter1.length, 1);
// Re-run recovery on CLEANED_UP journal -> no-op
const recClean = recoverPendingRollingTransaction({ txJournalPath: txPath, manifestPath, registryPath: regPath });
assert.equal(recClean.recovered, false);
console.log('  [PASS] 2. Normal two-phase commit + CLEANED_UP journal');

// 3. Registry append succeeded BUT manifest commit failed -> startup recovery completes commit without duplicate!
fs.writeFileSync(origPath, origBytes);
fs.writeFileSync(tmpOut, newBytes);
const reg2 = path.join(tmp, 'reg2.jsonl');
const m2Path = path.join(tmp, 'manifest2.json');
const tx2Path = path.join(tmp, 'tx2.json');
const m2 = { entries: [] };
const e2 = { origFp: 'orig2', backupSha256: b1.sha256, status: 'READY_TO_SWAP' };
m2.entries.push(e2);
fs.writeFileSync(m2Path, JSON.stringify(m2, null, 2));
assert.throws(() => commitVerifiedSwapWithAppendOnlyRegistry({
  origPath, tmpOut, expectedOutBytes: newBytes.length,
  registryPath: reg2, manifestPath: m2Path, txJournalPath: tx2Path, manifest: m2, entry: e2,
  registryRecord: { replacesFingerprintId: 'orig2', backupSha256: b1.sha256 },
  writeManifestFn: () => { throw new Error('INJECTED_MANIFEST_WRITE_FAILURE'); }
}), /INJECTED_MANIFEST_WRITE_FAILURE/);
const rec2 = recoverPendingRollingTransaction({ txJournalPath: tx2Path, manifestPath: m2Path, registryPath: reg2 });
assert.equal(rec2.recovered, true);
assert.equal(rec2.action, 'COMPLETED_COMMIT_FROM_REGISTRY');
assert.equal(fs.readFileSync(origPath).equals(newBytes), true);
assert.equal(JSON.parse(fs.readFileSync(m2Path, 'utf8')).entries[0].status, 'SWAPPED_OK');
assert.equal(fs.readFileSync(reg2, 'utf8').trim().split('\n').length, 1);
console.log('  [PASS] 3. Registry appended + manifest write failure -> idempotent recovery (0 duplicates)');

// 4. Pre-commit crash (ORIG_MOVED / NEW_MOVED before registry append) -> recovery restores original
fs.writeFileSync(origPath, newBytes);
fs.writeFileSync(`${origPath}.vreconder_roll_old`, origBytes);
const reg3 = path.join(tmp, 'reg3.jsonl');
const tx3Path = path.join(tmp, 'tx3.json');
const m3Path = path.join(tmp, 'manifest3.json');
fs.writeFileSync(m3Path, JSON.stringify({ entries: [{ origFp: 'orig3', status: 'READY_TO_SWAP' }] }));
fs.writeFileSync(tx3Path, JSON.stringify({
  phase: 'NEW_MOVED', origFp: 'orig3', origPath, oldOnG: `${origPath}.vreconder_roll_old`,
  tmpOut, backupSha256: b1.sha256, newFp: getMediaFingerprint(origPath)?.fingerprintId
}));
const rec3 = recoverPendingRollingTransaction({ txJournalPath: tx3Path, manifestPath: m3Path, registryPath: reg3 });
assert.equal(rec3.recovered, true);
assert.equal(rec3.action, 'ROLLED_BACK_TO_ORIGINAL');
assert.equal(fs.readFileSync(origPath).equals(origBytes), true);
assert.equal(fs.existsSync(`${origPath}.vreconder_roll_old`), false);
console.log('  [PASS] 4. Pre-commit crash recovery restores original byte-for-byte');

// 5. REAL multi-process concurrent registry writes (6 parallel Node child processes x 15 lines = 90)
const concReg = path.join(tmp, 'concurrent_reg.jsonl');
const workers = 6;
const perWorker = 15;
await Promise.all(Array.from({ length: workers }, (_, wIdx) => new Promise((resolve, reject) => {
  const code = `
    import { appendRegistryRecordStrict } from ${JSON.stringify('file://' + SAFETY_MOD.replace(/\\/g, '/'))};
    for (let i = 0; i < ${perWorker}; i++) {
      appendRegistryRecordStrict(${JSON.stringify(concReg)}, { worker: ${wIdx}, seq: i, pad: 'x'.repeat(80) });
    }
  `;
  const ch = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: 'inherit' });
  ch.on('exit', code => code === 0 ? resolve() : reject(new Error(`Worker ${wIdx} failed: ${code}`)));
})));
const concLines = fs.readFileSync(concReg, 'utf8').trim().split('\n').map(l => JSON.parse(l));
assert.equal(concLines.length, workers * perWorker, `Expected ${workers * perWorker} lines, got ${concLines.length}`);
console.log(`  [PASS] 5. REAL multi-process concurrent registry writes (${workers} procs x ${perWorker} = ${concLines.length}/${workers * perWorker} intact)`);

// 6. Insufficient disk space fails closed
assert.throws(() => assertSufficientDiskSpace(tmp, Number.MAX_SAFE_INTEGER, 'testDisk'), /INSUFFICIENT_DISK_SPACE/);
console.log('  [PASS] 6. Insufficient disk space fails closed');

// 7. Playback yield check (PAUSE_ROLLING & recent live_client.log)
const pauseFlag = path.join(tmp, 'PAUSE_ROLLING');
const fakeLog = path.join(tmp, 'live_client.log');
assert.equal(shouldYieldForPlayback({ pauseFlagPath: pauseFlag }).yield, false);
fs.writeFileSync(pauseFlag, '1');
assert.equal(shouldYieldForPlayback({ pauseFlagPath: pauseFlag }).yield, true);
fs.unlinkSync(pauseFlag);
fs.writeFileSync(fakeLog, 'playing');
assert.equal(shouldYieldForPlayback({ liveClientLogPath: fakeLog, maxActiveAgeMs: 15000 }).yield, true);
console.log('  [PASS] 7. Playback yield & pause flag checks passed');

fs.rmSync(tmp, { recursive: true, force: true });
console.log('ALL 7/7 ROLLING-RECOVERY E2E & MULTI-PROCESS SAFETY TESTS PASSED.');
