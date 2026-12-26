import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getMediaFingerprint } from './src/normalization/fingerprint.mjs';
import { NormalizationJournal, NormalizationState } from './src/normalization/journal.mjs';
import { NormalizationEngine, EngineStatus } from './src/normalization/normalization-engine.mjs';
import { BatchNormalizationRunner, BatchStatus } from './src/normalization/batch-runner.mjs';
import { evaluateBackupDirSafety } from './src/normalization/inventory-scanner.mjs';
import { createSyntheticHevcFixture } from './test-fixtures-helper.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const TEST_SCRATCH_DIR = path.join(__dirname, 'test_scratch_backup_retention');

console.log('============================================================');
console.log('🧪 RUNNING BACKUP RETENTION & ROLLBACK TEST SUITE');
console.log('============================================================\n');

let totalTests = 0;
let passedTests = 0;

function assert(condition, name, details = '') {
  totalTests++;
  if (condition) {
    console.log(`  ✅ [PASS] ${name}`);
    passedTests++;
  } else {
    console.error(`  ❌ [FAIL] ${name} ${details ? `(${details})` : ''}`);
  }
}

if (fs.existsSync(TEST_SCRATCH_DIR)) {
  fs.rmSync(TEST_SCRATCH_DIR, { recursive: true, force: true });
}
fs.mkdirSync(TEST_SCRATCH_DIR, { recursive: true });

function getJournal(name) {
  return new NormalizationJournal(path.join(TEST_SCRATCH_DIR, `journal_${name}.json`));
}

async function runTests() {
  // Test 1: keepBackup: true with backupDir retains verified original backup after DONE
  console.log('Test 1: keepBackup: true with backupDir retains verified original backup after DONE');
  const t1Sample = path.join(TEST_SCRATCH_DIR, 't1_keep_dir.mp4');
  const t1BackupDir = path.join(TEST_SCRATCH_DIR, 'backups_t1');
  createSyntheticHevcFixture(t1Sample, 0.2);
  const t1OrigFp = getMediaFingerprint(t1Sample);
  const t1OrigBytes = fs.readFileSync(t1Sample);
  const t1OldAlongside = path.join(TEST_SCRATCH_DIR, '.t1_keep_dir.mp4.vreconder-old');

  const t1Journal = getJournal('t1');
  const t1Engine = new NormalizationEngine({
    journal: t1Journal,
    executionEnabled: true,
    allowedRoots: [TEST_SCRATCH_DIR],
    keepBackup: true,
    backupDir: t1BackupDir
  });
  await t1Engine.initialize();
  const t1Res = await t1Engine.processCandidate(t1Sample);

  assert(t1Res.ok === true && t1Res.state === NormalizationState.DONE, 'processCandidate succeeds with DONE');
  assert(t1Engine.status === EngineStatus.SAFE_IDLE, 'Engine returns to SAFE_IDLE');
  assert(!fs.existsSync(t1OldAlongside), 'Alongside .vreconder-old moved out of media directory');
  assert(typeof t1Res.backupPath === 'string' && fs.existsSync(t1Res.backupPath), 'Retained backup exists at backupPath under backupDir');
  assert(t1Res.backupPath.startsWith(path.resolve(t1BackupDir)), 'backupPath is inside configured backupDir');
  assert(fs.readFileSync(t1Res.backupPath).equals(t1OrigBytes), 'Retained backup is bit-identical to original');

  const t1Entry = t1Journal.getEntry(t1Sample);
  assert(t1Entry.currentState === NormalizationState.DONE, 'Journal entry is DONE');
  assert(t1Entry.meta?.backupRetained === true && t1Entry.meta?.backupPath === t1Res.backupPath, 'Journal DONE meta records backupRetained and backupPath');
  assert(
    t1Entry.meta?.backupFingerprint?.sizeBytes === t1OrigFp.sizeBytes && t1Entry.meta?.backupFingerprint?.mtimeMs === t1OrigFp.mtimeMs,
    'Journal DONE meta records exact initial backupFingerprint'
  );

  const manifestPath = path.join(t1BackupDir, 'backup_manifest.json');
  assert(fs.existsSync(manifestPath), 'backup_manifest.json created in backupDir');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const manifestEntry = manifest.entries?.[path.normalize(path.resolve(t1Sample))];
  assert(Boolean(manifestEntry) && manifestEntry.backupPath === t1Res.backupPath, 'Manifest contains deterministic entry for normalized file');

  // Test 2: keepBackup: true without backupDir retains .vreconder-old alongside after DONE
  console.log('\nTest 2: keepBackup: true without backupDir retains .vreconder-old alongside after DONE');
  const t2Sample = path.join(TEST_SCRATCH_DIR, 't2_keep_alongside.mp4');
  createSyntheticHevcFixture(t2Sample, 0.2);
  const t2OrigBytes = fs.readFileSync(t2Sample);
  const t2OldAlongside = path.join(TEST_SCRATCH_DIR, '.t2_keep_alongside.mp4.vreconder-old');

  const t2Journal = getJournal('t2');
  const t2Engine = new NormalizationEngine({
    journal: t2Journal,
    executionEnabled: true,
    allowedRoots: [TEST_SCRATCH_DIR],
    keepBackup: true
  });
  await t2Engine.initialize();
  const t2Res = await t2Engine.processCandidate(t2Sample);

  assert(t2Res.ok === true && t2Res.state === NormalizationState.DONE, 'processCandidate succeeds with DONE');
  assert(fs.existsSync(t2OldAlongside), '.vreconder-old retained alongside when backupDir is not set');
  assert(fs.readFileSync(t2OldAlongside).equals(t2OrigBytes), 'Alongside backup is bit-identical to original');
  assert(t2Journal.getEntry(t2Sample).meta?.backupRetained === true, 'Journal DONE meta records backupRetained: true');

  // Test 3: keepBackup: false (default) unlinks .vreconder-old on DONE
  console.log('\nTest 3: keepBackup: false (default) unlinks .vreconder-old on DONE');
  const t3Sample = path.join(TEST_SCRATCH_DIR, 't3_default_unlink.mp4');
  createSyntheticHevcFixture(t3Sample, 0.2);
  const t3OldAlongside = path.join(TEST_SCRATCH_DIR, '.t3_default_unlink.mp4.vreconder-old');

  const t3Journal = getJournal('t3');
  const t3Engine = new NormalizationEngine({
    journal: t3Journal,
    executionEnabled: true,
    allowedRoots: [TEST_SCRATCH_DIR]
  });
  await t3Engine.initialize();
  const t3Res = await t3Engine.processCandidate(t3Sample);

  assert(t3Res.ok === true && t3Res.state === NormalizationState.DONE, 'processCandidate succeeds with DONE');
  assert(!fs.existsSync(t3OldAlongside), 'Default keepBackup: false unlinks .vreconder-old on DONE');
  assert(!t3Res.backupPath, 'No backupPath returned when keepBackup is false');

  // Test 4: Rollback restores original on post-swap verification failure (even with keepBackup: true)
  console.log('\nTest 4: Rollback restores original on post-swap verification failure');
  const t4Sample = path.join(TEST_SCRATCH_DIR, 't4_post_swap_fail.mp4');
  const t4BackupDir = path.join(TEST_SCRATCH_DIR, 'backups_t4');
  createSyntheticHevcFixture(t4Sample, 0.2);
  const t4OrigFp = getMediaFingerprint(t4Sample);
  const t4OrigBytes = fs.readFileSync(t4Sample);
  const t4Partial = path.join(TEST_SCRATCH_DIR, '.t4_post_swap_fail.mp4.vreconder.partial');
  const t4Old = path.join(TEST_SCRATCH_DIR, '.t4_post_swap_fail.mp4.vreconder-old');

  const t4Journal = getJournal('t4');
  const t4Engine = new NormalizationEngine({
    journal: t4Journal,
    executionEnabled: true,
    allowedRoots: [TEST_SCRATCH_DIR],
    keepBackup: true,
    backupDir: t4BackupDir,
    fileOps: {
      renameSync: (from, to) => {
        fs.renameSync(from, to);
        // Corrupt the swapped canonical output right after SWAP_STEP2_RENAME_PARTIAL
        if (from === t4Partial && to === t4Sample) {
          fs.writeFileSync(t4Sample, 'CORRUPTED_POST_SWAP_PAYLOAD', 'utf8');
        }
      }
    }
  });
  await t4Engine.initialize();
  const t4Res = await t4Engine.processCandidate(t4Sample);

  assert(t4Res.ok === false && t4Res.state === NormalizationState.FAILED_SAFE, 'Post-swap verification failure returns FAILED_SAFE after rollback');
  assert(t4Engine.status === EngineStatus.SAFE_IDLE, 'Engine returns to SAFE_IDLE after clean rollback');
  assert(fs.existsSync(t4Sample) && fs.readFileSync(t4Sample).equals(t4OrigBytes), 'Canonical file restored bit-identical to original');
  const t4RestoredFp = getMediaFingerprint(t4Sample);
  assert(t4RestoredFp.sizeBytes === t4OrigFp.sizeBytes && t4RestoredFp.mtimeMs === t4OrigFp.mtimeMs, 'Restored canonical matches initialFingerprint');
  assert(!fs.existsSync(t4Old), 'Temporary .vreconder-old cleaned up by rollback rename');
  assert(!fs.existsSync(t4Partial), 'Partial artifact cleaned up');
  assert(!fs.existsSync(path.join(t4BackupDir, 'backup_manifest.json')), 'No backup manifest written on rolled-back job');
  assert(t4Journal.getEntry(t4Sample).meta?.rolledBack === true, 'Journal records rolledBack: true');

  // Test 5: BatchNormalizationRunner forwards keepBackup and backupDir to NormalizationEngine
  console.log('\nTest 5: BatchNormalizationRunner forwards keepBackup and backupDir');
  const t5Sample = path.join(TEST_SCRATCH_DIR, 't5_batch_keep.mp4');
  const t5BackupDir = path.join(TEST_SCRATCH_DIR, 'backups_t5');
  createSyntheticHevcFixture(t5Sample, 0.2);
  const t5OrigBytes = fs.readFileSync(t5Sample);

  const t5Journal = getJournal('t5');
  const t5Runner = new BatchNormalizationRunner({
    journal: t5Journal,
    executionEnabled: true,
    allowedRoots: [TEST_SCRATCH_DIR],
    keepBackup: true,
    backupDir: t5BackupDir
  });
  const t5Report = await t5Runner.runQueue([{ fullPath: t5Sample }]);

  assert(t5Report.status === BatchStatus.COMPLETED && t5Report.completedCount === 1, 'BatchNormalizationRunner completes successfully');
  const t5Manifest = JSON.parse(fs.readFileSync(path.join(t5BackupDir, 'backup_manifest.json'), 'utf8'));
  const t5Entry = t5Manifest.entries?.[path.normalize(path.resolve(t5Sample))];
  assert(Boolean(t5Entry) && fs.existsSync(t5Entry.backupPath) && fs.readFileSync(t5Entry.backupPath).equals(t5OrigBytes), 'Batch runner retained bit-identical backup via backupDir');

  // Test 6: FINAL_VERIFIED & CLEANUP_PENDING persist keepBackup and backupDir
  console.log('\nTest 6: NormalizationEngine persists keepBackup and backupDir in FINAL_VERIFIED & CLEANUP_PENDING');
  const t6Sample = path.join(TEST_SCRATCH_DIR, 't6_persist_meta.mp4');
  const t6BackupDir = path.join(TEST_SCRATCH_DIR, 'backups_t6');
  createSyntheticHevcFixture(t6Sample, 0.2);
  const t6Journal = getJournal('t6');
  const t6Engine = new NormalizationEngine({
    journal: t6Journal,
    executionEnabled: true,
    allowedRoots: [TEST_SCRATCH_DIR],
    keepBackup: true,
    backupDir: t6BackupDir,
    fileOps: {
      mkdirSync: (p, opts) => {
        if (path.resolve(p) === path.resolve(t6BackupDir)) {
          throw new Error('EACCES: simulated backupDir unavailable');
        }
        return fs.mkdirSync(p, opts);
      }
    }
  });
  await t6Engine.initialize();
  // Bypass precheck failure only for CLEANUP_PENDING persistence test by creating dir first then failing writeFileSync
  fs.mkdirSync(t6BackupDir, { recursive: true });
  const t6FailEngine = new NormalizationEngine({
    journal: t6Journal,
    executionEnabled: true,
    allowedRoots: [TEST_SCRATCH_DIR],
    keepBackup: true,
    backupDir: t6BackupDir,
    fileOps: {
      writeFileSync: (p, data, enc) => {
        if (String(p).includes('backup_manifest.json')) throw new Error('EIO: simulated manifest write failure');
        return fs.writeFileSync(p, data, enc);
      }
    }
  });
  await t6FailEngine.initialize();
  const t6Res = await t6FailEngine.processCandidate(t6Sample);
  assert(t6Res.ok === false && t6Res.state === NormalizationState.CLEANUP_PENDING, 'Engine transitions to CLEANUP_PENDING on backup manifest write failure');
  const t6Hist = t6Journal.getEntry(t6Sample).history || [];
  const t6Fv = t6Hist.find(h => h.state === NormalizationState.FINAL_VERIFIED);
  const t6Cp = t6Hist.find(h => h.state === NormalizationState.CLEANUP_PENDING);
  assert(t6Fv?.meta?.keepBackup === true && t6Fv?.meta?.backupDir === path.resolve(t6BackupDir), 'FINAL_VERIFIED persists keepBackup and backupDir');
  assert(t6Cp?.meta?.keepBackup === true && t6Cp?.meta?.backupDir === path.resolve(t6BackupDir), 'CLEANUP_PENDING persists keepBackup and backupDir');

  // Test 7: recoverOnStartup in FINAL_VERIFIED with keepBackup: true + backupDir moves .vreconder-old safely
  console.log('\nTest 7: recoverOnStartup FINAL_VERIFIED with keepBackup: true + backupDir preserves backup');
  const t7Sample = path.join(TEST_SCRATCH_DIR, 't7_recover_dir.mp4');
  const t7Old = path.join(TEST_SCRATCH_DIR, '.t7_recover_dir.mp4.vreconder-old');
  const t7BackupDir = path.join(TEST_SCRATCH_DIR, 'backups_t7');
  fs.writeFileSync(t7Sample, 'REPLACEMENT_BYTES_T7');
  fs.writeFileSync(t7Old, 'ORIGINAL_BACKUP_BYTES_T7');
  const t7ReplFp = getMediaFingerprint(t7Sample);
  const t7OrigFp = getMediaFingerprint(t7Old);
  const t7Journal = getJournal('t7');
  t7Journal.recordState(t7Sample, NormalizationState.FINAL_VERIFIED, {
    initialFingerprint: t7OrigFp,
    replacementFingerprint: t7ReplFp,
    keepBackup: true,
    backupDir: t7BackupDir
  });
  const t7Rec = t7Journal.recoverOnStartup();
  assert(t7Rec.ok === true && t7Rec.status === 'RECOVERED_SAFE', 'recoverOnStartup succeeds when backupDir is accessible');
  assert(!fs.existsSync(t7Old), '.vreconder-old moved out of media directory during recovery');
  const t7Entry = t7Journal.getEntry(t7Sample);
  assert(t7Entry.currentState === NormalizationState.DONE, 'Recovered entry transitions to DONE');
  assert(t7Entry.meta?.backupRetained === true && typeof t7Entry.meta?.backupPath === 'string' && fs.existsSync(t7Entry.meta.backupPath), 'DONE meta records retained backupPath');
  assert(fs.readFileSync(t7Entry.meta.backupPath, 'utf8') === 'ORIGINAL_BACKUP_BYTES_T7', 'Recovered backup content is intact');
  const t7Manifest = JSON.parse(fs.readFileSync(path.join(t7BackupDir, 'backup_manifest.json'), 'utf8'));
  assert(Boolean(t7Manifest.entries?.[path.normalize(path.resolve(t7Sample))]), 'backup_manifest.json updated during recovery');

  // Test 8: recoverOnStartup in FINAL_VERIFIED with keepBackup: true (no backupDir) retains alongside
  console.log('\nTest 8: recoverOnStartup FINAL_VERIFIED with keepBackup: true (no backupDir) retains .vreconder-old alongside');
  const t8Sample = path.join(TEST_SCRATCH_DIR, 't8_recover_alongside.mp4');
  const t8Old = path.join(TEST_SCRATCH_DIR, '.t8_recover_alongside.mp4.vreconder-old');
  fs.writeFileSync(t8Sample, 'REPLACEMENT_BYTES_T8');
  fs.writeFileSync(t8Old, 'ORIGINAL_BACKUP_BYTES_T8');
  const t8Journal = getJournal('t8');
  t8Journal.recordState(t8Sample, NormalizationState.FINAL_VERIFIED, {
    initialFingerprint: getMediaFingerprint(t8Old),
    replacementFingerprint: getMediaFingerprint(t8Sample),
    keepBackup: true,
    backupDir: null
  });
  const t8Rec = t8Journal.recoverOnStartup();
  assert(t8Rec.ok === true && t8Rec.status === 'RECOVERED_SAFE', 'recoverOnStartup succeeds retaining alongside');
  assert(fs.existsSync(t8Old) && fs.readFileSync(t8Old, 'utf8') === 'ORIGINAL_BACKUP_BYTES_T8', '.vreconder-old preserved alongside');
  const t8Entry = t8Journal.getEntry(t8Sample);
  assert(t8Entry.currentState === NormalizationState.DONE && t8Entry.meta?.backupRetained === true && t8Entry.meta?.backupPath === t8Old, 'DONE meta records backupRetained and alongside backupPath');

  // Test 9: recoverOnStartup when backupDir is unavailable/unwritable keeps .vreconder-old intact and blocks
  console.log('\nTest 9: recoverOnStartup blocks (ok: false) and keeps .vreconder-old when backupDir is unavailable');
  const t9Sample = path.join(TEST_SCRATCH_DIR, 't9_recover_blocked.mp4');
  const t9Old = path.join(TEST_SCRATCH_DIR, '.t9_recover_blocked.mp4.vreconder-old');
  const t9BadBackupDir = path.join(TEST_SCRATCH_DIR, 'not_a_dir_t9.txt');
  fs.writeFileSync(t9Sample, 'REPLACEMENT_BYTES_T9');
  fs.writeFileSync(t9Old, 'ORIGINAL_BACKUP_BYTES_T9');
  fs.writeFileSync(t9BadBackupDir, 'blocking file');
  const t9Journal = getJournal('t9');
  t9Journal.recordState(t9Sample, NormalizationState.CLEANUP_PENDING, {
    initialFingerprint: getMediaFingerprint(t9Old),
    replacementFingerprint: getMediaFingerprint(t9Sample),
    keepBackup: true,
    backupDir: t9BadBackupDir
  });
  const t9Rec = t9Journal.recoverOnStartup();
  assert(t9Rec.ok === false && t9Rec.status === 'RECOVERY_BLOCKED', 'recoverOnStartup blocks when backupDir is unavailable');
  assert(fs.existsSync(t9Old) && fs.readFileSync(t9Old, 'utf8') === 'ORIGINAL_BACKUP_BYTES_T9', '.vreconder-old kept intact on recovery failure');
  assert(t9Journal.getEntry(t9Sample).currentState === NormalizationState.RECOVERY_REQUIRED, 'Entry transitions to RECOVERY_REQUIRED');

  // Test 10: evaluateBackupDirSafety cross-drive & same-drive precheck + engine/batch fail-closed before mutation
  console.log('\nTest 10: evaluateBackupDirSafety cross-drive / insufficient free-space precheck blocks before mutation');
  const t10Target = 'G:\\Media\\VR\\sample_1000.mp4';
  const t10CrossBackup = 'E:\\Backups\\VR';
  const t10SameBackup = 'G:\\Backups\\VR';
  const makeMockFileOps = (size, freeBytes, accessErr = null) => ({
    statSync: (p) => (p === t10Target ? { size, dev: 1 } : { isDirectory: () => true, dev: 1 }),
    existsSync: () => true,
    mkdirSync: () => {},
    accessSync: () => { if (accessErr) throw accessErr; },
    getDiskFreeSpace: () => freeBytes
  });
  const t10CrossLow = evaluateBackupDirSafety(t10Target, t10CrossBackup, { fileOps: makeMockFileOps(1000, 1199) });
  assert(t10CrossLow.ok === false && t10CrossLow.reason === 'BLOCKED_BACKUP_NO_SPACE' && t10CrossLow.sameDrive === false && t10CrossLow.requiredFree === 1200, 'Cross-drive rejects < ceil(size * 1.2)');
  const t10CrossOk = evaluateBackupDirSafety(t10Target, t10CrossBackup, { fileOps: makeMockFileOps(1000, 1200) });
  assert(t10CrossOk.ok === true && t10CrossOk.sameDrive === false, 'Cross-drive accepts >= ceil(size * 1.2)');
  const t10SameLow = evaluateBackupDirSafety(t10Target, t10SameBackup, { fileOps: makeMockFileOps(1000, 2199) });
  assert(t10SameLow.ok === false && t10SameLow.reason === 'BLOCKED_BACKUP_NO_SPACE' && t10SameLow.sameDrive === true && t10SameLow.requiredFree === 2200, 'Same-drive requires combined target+backup margin');
  const t10SameOk = evaluateBackupDirSafety(t10Target, t10SameBackup, { fileOps: makeMockFileOps(1000, 2200) });
  assert(t10SameOk.ok === true && t10SameOk.sameDrive === true, 'Same-drive accepts combined target+backup margin');
  const t10Unwritable = evaluateBackupDirSafety(t10Target, t10CrossBackup, { fileOps: makeMockFileOps(1000, 5000, new Error('EACCES')) });
  assert(t10Unwritable.ok === false && t10Unwritable.reason === 'BLOCKED_BACKUP_DIR_UNWRITABLE', 'Unwritable backupDir fails closed');

  // Verify NormalizationEngine & BatchNormalizationRunner block before mutation
  const t10Sample = path.join(TEST_SCRATCH_DIR, 't10_precheck_block.mp4');
  createSyntheticHevcFixture(t10Sample, 0.2);
  const t10OrigBytes = fs.readFileSync(t10Sample);
  const t10BadFileBackup = path.join(TEST_SCRATCH_DIR, 't10_not_a_dir.txt');
  fs.writeFileSync(t10BadFileBackup, 'file');
  const t10Engine = new NormalizationEngine({
    journal: getJournal('t10_eng'),
    executionEnabled: true,
    allowedRoots: [TEST_SCRATCH_DIR],
    keepBackup: true,
    backupDir: t10BadFileBackup
  });
  await t10Engine.initialize();
  const t10EngRes = await t10Engine.processCandidate(t10Sample);
  assert(t10EngRes.ok === false && t10EngRes.error === 'BLOCKED_BACKUP_DIR_UNAVAILABLE', 'NormalizationEngine blocks before mutation when backupDir unavailable');
  assert(fs.readFileSync(t10Sample).equals(t10OrigBytes), 'Target file completely untouched after engine precheck block');

  const t10Runner = new BatchNormalizationRunner({
    journal: getJournal('t10_batch'),
    executionEnabled: true,
    allowedRoots: [TEST_SCRATCH_DIR],
    keepBackup: true,
    backupDir: t10BadFileBackup
  });
  const t10BatchReport = await t10Runner.runQueue([{ fullPath: t10Sample }]);
  assert(t10BatchReport.status === BatchStatus.BLOCKED && String(t10BatchReport.blockReason).includes('BLOCKED_BACKUP_DIR_UNAVAILABLE'), 'BatchNormalizationRunner blocks before mutation when backupDir unavailable');
  assert(fs.readFileSync(t10Sample).equals(t10OrigBytes), 'Target file completely untouched after batch precheck block');

  console.log('\n============================================================');
  console.log(`📊 BACKUP RETENTION TEST RESULTS: ${passedTests} / ${totalTests} PASSED`);
  console.log('============================================================\n');

  if (passedTests !== totalTests) {
    process.exitCode = 1;
  }
}

runTests().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
