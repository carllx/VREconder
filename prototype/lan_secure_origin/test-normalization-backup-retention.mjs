import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getMediaFingerprint } from './src/normalization/fingerprint.mjs';
import { NormalizationJournal, NormalizationState } from './src/normalization/journal.mjs';
import { NormalizationEngine, EngineStatus } from './src/normalization/normalization-engine.mjs';
import { BatchNormalizationRunner, BatchStatus } from './src/normalization/batch-runner.mjs';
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
