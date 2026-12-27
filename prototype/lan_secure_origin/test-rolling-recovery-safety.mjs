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
const realOrigFp2 = getMediaFingerprint(origPath).fingerprintId;
const m = { entries: [] };
const e1 = { origFp: realOrigFp2, backupSha256: b1.sha256, status: 'READY_TO_SWAP' };
m.entries.push(e1);
const r1 = commitVerifiedSwapWithAppendOnlyRegistry({
  origPath, tmpOut, expectedOutBytes: newBytes.length,
  registryPath: regPath, manifestPath, txJournalPath: txPath, manifest: m, entry: e1,
  registryRecord: { replacesFingerprintId: realOrigFp2, backupSha256: b1.sha256 }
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

// 4. Pre-commit crash recovery restores original byte-for-byte (with verified real fingerprints)
fs.writeFileSync(origPath, newBytes);
const realOrigTmp = `${origPath}.vreconder_roll_old`;
fs.writeFileSync(realOrigTmp, origBytes);
const realOrigFp3 = getMediaFingerprint(realOrigTmp).fingerprintId;
const realNewFp3 = getMediaFingerprint(origPath).fingerprintId;
const reg3 = path.join(tmp, 'reg3.jsonl');
const tx3Path = path.join(tmp, 'tx3.json');
const m3Path = path.join(tmp, 'manifest3.json');
fs.writeFileSync(m3Path, JSON.stringify({ entries: [{ origFp: realOrigFp3, status: 'READY_TO_SWAP' }] }));
fs.writeFileSync(tx3Path, JSON.stringify({
  phase: 'NEW_MOVED', origFp: realOrigFp3, origPath, oldOnG: realOrigTmp,
  tmpOut, backupSha256: b1.sha256, newFp: realNewFp3
}));
const rec3 = recoverPendingRollingTransaction({ txJournalPath: tx3Path, manifestPath: m3Path, registryPath: reg3 });
assert.equal(rec3.recovered, true);
assert.equal(rec3.action, 'ROLLED_BACK_TO_ORIGINAL');
assert.equal(fs.readFileSync(origPath).equals(origBytes), true);
assert.equal(fs.existsSync(realOrigTmp), false);
console.log('  [PASS] 4. Pre-commit crash recovery restores original byte-for-byte');

// 8. Registry committed BUT origPath fingerprint mismatches newFp -> MUST abort & preserve scene!
const tx8Path = path.join(tmp, 'tx8.json');
const reg8Path = path.join(tmp, 'reg8.jsonl');
const conflictOrig = path.join(tmp, 'conflict.mp4');
const conflictOld = `${conflictOrig}.vreconder_roll_old`;
fs.writeFileSync(conflictOrig, Buffer.from('unexpected-third-file-bytes-123456'));
fs.writeFileSync(conflictOld, origBytes);
fs.writeFileSync(reg8Path, JSON.stringify({ replacesFingerprintId: 'orig8', fingerprintId: 'expectedNewFp8', backupSha256: b1.sha256 }) + '\n');
fs.writeFileSync(tx8Path, JSON.stringify({
  phase: 'REGISTRY_APPENDED', origFp: 'orig8', origPath: conflictOrig, oldOnG: conflictOld,
  tmpOut, backupSha256: b1.sha256, newFp: 'expectedNewFp8'
}));
assert.throws(
  () => recoverPendingRollingTransaction({ txJournalPath: tx8Path, manifestPath: m3Path, registryPath: reg8Path }),
  /RECOVERY_IDENTITY_CONFLICT_REGISTRY_COMMITTED/
);
assert.equal(fs.existsSync(conflictOrig), true, 'Must preserve conflict file');
assert.equal(fs.existsSync(conflictOld), true, 'Must preserve old file');
console.log('  [PASS] 8. Registry committed + fingerprint mismatch aborts & preserves scene');

// 9. Case 2 oldOnG identity mismatch -> MUST abort without deleting/renaming anything!
const tx9Path = path.join(tmp, 'tx9.json');
const oldBad = path.join(tmp, 'bad.mp4.vreconder_roll_old');
fs.writeFileSync(oldBad, Buffer.from('wrong-old-file-bytes'));
fs.writeFileSync(tx9Path, JSON.stringify({
  phase: 'ORIG_MOVED', origFp: 'expectedOrig9', origPath: conflictOrig, oldOnG: oldBad,
  tmpOut, backupSha256: b1.sha256, newFp: null
}));
assert.throws(
  () => recoverPendingRollingTransaction({ txJournalPath: tx9Path, manifestPath: m3Path, registryPath: reg3 }),
  /RECOVERY_OLD_FILE_IDENTITY_MISMATCH/
);
assert.equal(fs.existsSync(oldBad), true);
console.log('  [PASS] 9. Case 2 oldOnG identity mismatch aborts & preserves scene');

// 10. Case 3 pre-swap origPath mismatch -> MUST abort without clearing journal!
const tx10Path = path.join(tmp, 'tx10.json');
fs.writeFileSync(tx10Path, JSON.stringify({
  phase: 'READY_TO_SWAP', origFp: 'expectedOrig10', origPath: conflictOrig, oldOnG: path.join(tmp, 'nonexistent.old'),
  tmpOut, backupSha256: b1.sha256, newFp: null
}));
assert.throws(
  () => recoverPendingRollingTransaction({ txJournalPath: tx10Path, manifestPath: m3Path, registryPath: reg3 }),
  /RECOVERY_PRE_SWAP_IDENTITY_UNKNOWN/
);
assert.equal(JSON.parse(fs.readFileSync(tx10Path, 'utf8')).phase, 'READY_TO_SWAP');
console.log('  [PASS] 10. Case 3 pre-swap identity mismatch preserves journal & scene');

// 11. Case 2 with missing newFp + existing origPath -> MUST abort & NEVER delete origPath!
const tx11Path = path.join(tmp, 'tx11.json');
const old11 = path.join(tmp, 'c11.mp4.vreconder_roll_old');
const orig11 = path.join(tmp, 'c11.mp4');
fs.writeFileSync(old11, origBytes);
fs.writeFileSync(orig11, newBytes);
const fpOld11 = getMediaFingerprint(old11).fingerprintId;
fs.writeFileSync(tx11Path, JSON.stringify({
  phase: 'ORIG_MOVED', origFp: fpOld11, origPath: orig11, oldOnG: old11,
  tmpOut, backupSha256: b1.sha256, newFp: null
}));
assert.throws(
  () => recoverPendingRollingTransaction({ txJournalPath: tx11Path, manifestPath: m3Path, registryPath: reg3 }),
  /RECOVERY_ORIG_PATH_IDENTITY_UNKNOWN/
);
assert.equal(fs.existsSync(orig11), true, 'Unknown origPath must NEVER be deleted when newFp is missing');
assert.equal(fs.existsSync(old11), true);
console.log('  [PASS] 11. Case 2 missing newFp preserves origPath & oldOnG');

// 12. Case 1 oldOnG unlink failure MUST NOT mark CLEANED_UP (keeps SWAPPED_OK + cleanupWarning)
const tx12Path = path.join(tmp, 'tx12.json');
const reg12Path = path.join(tmp, 'reg12.jsonl');
const m12Path = path.join(tmp, 'm12.json');
const orig12 = path.join(tmp, 'c12.mp4');
const old12 = `${orig12}.vreconder_roll_old`;
fs.writeFileSync(orig12, newBytes);
fs.writeFileSync(old12, origBytes);
const fpOld12 = getMediaFingerprint(old12).fingerprintId;
const fpNew12 = getMediaFingerprint(orig12).fingerprintId;
fs.writeFileSync(reg12Path, JSON.stringify({ replacesFingerprintId: fpOld12, fingerprintId: fpNew12, backupSha256: b1.sha256 }) + '\n');
fs.writeFileSync(m12Path, JSON.stringify({ entries: [{ origFp: fpOld12, status: 'READY_TO_SWAP' }] }));
fs.writeFileSync(tx12Path, JSON.stringify({
  phase: 'REGISTRY_APPENDED', origFp: fpOld12, origPath: orig12, oldOnG: old12,
  tmpOut, backupSha256: b1.sha256, newFp: fpNew12
}));
const rec12 = recoverPendingRollingTransaction({
  txJournalPath: tx12Path, manifestPath: m12Path, registryPath: reg12Path,
  unlinkFn: () => { throw new Error('INJECTED_UNLINK_FAIL'); }
});
assert.ok(rec12.cleanupWarning);
assert.equal(JSON.parse(fs.readFileSync(tx12Path, 'utf8')).phase, 'SWAPPED_OK');
assert.equal(fs.existsSync(old12), true);
console.log('  [PASS] 12. Case 1 oldOnG unlink failure stays SWAPPED_OK (not CLEANED_UP)');

// 13. Case 1 oldOnG identity mismatch MUST NOT delete oldOnG or mark CLEANED_UP
fs.writeFileSync(old12, Buffer.from('tampered-old-bytes-mismatch'));
fs.writeFileSync(tx12Path, JSON.stringify({
  phase: 'REGISTRY_APPENDED', origFp: fpOld12, origPath: orig12, oldOnG: old12,
  tmpOut, backupSha256: b1.sha256, newFp: fpNew12
}));
const rec13 = recoverPendingRollingTransaction({
  txJournalPath: tx12Path, manifestPath: m12Path, registryPath: reg12Path
});
assert.ok(String(rec13.cleanupWarning).includes('OLD_FILE_IDENTITY_MISMATCH'));
assert.equal(JSON.parse(fs.readFileSync(tx12Path, 'utf8')).phase, 'SWAPPED_OK');
assert.equal(fs.existsSync(old12), true, 'Tampered/mismatched oldOnG must NOT be deleted');
console.log('  [PASS] 13. Case 1 oldOnG identity mismatch preserves oldOnG & stays SWAPPED_OK');

// 14. Two consecutive items: #1 post-commit cleanup fails -> stops BEFORE #2 starts; restart finishes #1!
const tx14 = path.join(tmp, 'tx14.json');
const reg14 = path.join(tmp, 'reg14.jsonl');
const m14Path = path.join(tmp, 'm14.json');
const orig14a = path.join(tmp, 'item14a.mp4');
const tmp14a = path.join(tmp, 'item14a.partial.mp4');
const orig14b = path.join(tmp, 'item14b.mp4');
const tmp14b = path.join(tmp, 'item14b.partial.mp4');
fs.writeFileSync(orig14a, origBytes);
fs.writeFileSync(tmp14a, newBytes);
fs.writeFileSync(orig14b, origBytes);
fs.writeFileSync(tmp14b, newBytes);
const fp14a = getMediaFingerprint(orig14a).fingerprintId;
const m14 = { entries: [{ origFp: fp14a, backupSha256: b1.sha256, status: 'READY_TO_SWAP' }] };
fs.writeFileSync(m14Path, JSON.stringify(m14, null, 2));

let item2Started = false;
const runTwoItemSim = (itemsToRun, failUnlinkOnce) => {
  for (let i = 0; i < itemsToRun.length; i++) {
    if (i === 1) item2Started = true;
    const it = itemsToRun[i];
    const swapRes = commitVerifiedSwapWithAppendOnlyRegistry({
      origPath: it.orig, tmpOut: it.tmp, expectedOutBytes: newBytes.length,
      registryPath: reg14, manifestPath: m14Path, txJournalPath: tx14, manifest: m14, entry: m14.entries[i],
      registryRecord: { replacesFingerprintId: it.fp, backupSha256: b1.sha256 },
      unlinkFn: failUnlinkOnce && i === 0 ? () => { throw new Error('INJECTED_CLEANUP_FAIL_ITEM1'); } : fs.unlinkSync
    });
    if (swapRes.cleanupWarning) {
      throw new Error(`POST_COMMIT_CLEANUP_PENDING_STOP:${it.fp}:${swapRes.cleanupWarning}`);
    }
  }
};
assert.throws(
  () => runTwoItemSim([{ orig: orig14a, tmp: tmp14a, fp: fp14a }, { orig: orig14b, tmp: tmp14b, fp: 'fp14b' }], true),
  /POST_COMMIT_CLEANUP_PENDING_STOP/
);
assert.equal(item2Started, false, 'Item #2 MUST NOT start after #1 cleanupWarning');
assert.equal(JSON.parse(fs.readFileSync(tx14, 'utf8')).phase, 'SWAPPED_OK');
assert.equal(fs.existsSync(`${orig14a}.vreconder_roll_old`), true);
assert.equal(fs.existsSync(tmp14b), true, 'Item #2 temp file must remain untouched');
// Restart recovery cleanly finishes item #1's pending cleanup -> CLEANED_UP
const rec14 = recoverPendingRollingTransaction({ txJournalPath: tx14, manifestPath: m14Path, registryPath: reg14 });
assert.equal(rec14.recovered, true);
assert.equal(rec14.cleanupWarning, null);
assert.equal(JSON.parse(fs.readFileSync(tx14, 'utf8')).phase, 'CLEANED_UP');
assert.equal(fs.existsSync(`${orig14a}.vreconder_roll_old`), false);
console.log('  [PASS] 14. Two-item cleanupWarning stops before #2; restart finishes #1 -> CLEANED_UP');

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
