import assert from 'node:assert/strict';
import { planDynamicWaveSubBatches, isSystemicRecoveryError } from './scripts/run-auto-rolling-pipeline.mjs';

const GiB = 1024 ** 3;
const candidates = [
  { fp: 'a', size: 40 * GiB },
  { fp: 'b', size: 45 * GiB },
  { fp: 'c', size: 30 * GiB }, // forces sub-batch 2 (<= 100 GiB per sub-batch)
  { fp: 'd', size: 60 * GiB },
  { fp: 'e', size: 50 * GiB }, // forces sub-batch 3
  { fp: 'f', size: 80 * GiB }  // exceeds E: budget with reserve -> deferred!
];

// 1. Dynamic wave chaining preserves <= 100 GiB internal sub-batches AND 20 GiB reserve
const plan = planDynamicWaveSubBatches(candidates, {
  availBackupBytes: 260 * GiB,
  reserveBackupBytes: 20 * GiB,
  subBatchMaxBytes: 100 * GiB
});
assert.equal(plan.usableBudgetBytes, 240 * GiB);
assert.equal(plan.subBatches.length, 3);
for (const sb of plan.subBatches) assert.ok(sb.bytes <= 100 * GiB, 'Each sub-batch must stay <= 100 GiB');
assert.equal(plan.totalPlannedCount, 5);
assert.equal(plan.deferredCount, 1);

// 2. Tight disk space returns 0 planned items cleanly (no negative budget)
const tight = planDynamicWaveSubBatches(candidates, { availBackupBytes: 10 * GiB, reserveBackupBytes: 20 * GiB });
assert.equal(tight.usableBudgetBytes, 0);
assert.equal(tight.totalPlannedCount, 0);
assert.equal(tight.deferredCount, candidates.length);

// 3. Systemic errors MUST halt while ordinary per-file FFmpeg errors isolate cleanly
assert.equal(isSystemicRecoveryError(new Error('BACKUP_EXISTS_SHA256_MISMATCH:x')), true);
assert.equal(isSystemicRecoveryError(new Error('RECOVERY_IDENTITY_CONFLICT_REGISTRY_COMMITTED')), true);
assert.equal(isSystemicRecoveryError(new Error('POST_COMMIT_CLEANUP_PENDING_STOP:abc')), true);
assert.equal(isSystemicRecoveryError(new Error('INSUFFICIENT_DISK_SPACE:E')), true);
assert.equal(isSystemicRecoveryError(new Error('DISK_SPACE_CHECK_UNAVAILABLE:E')), true);
assert.equal(isSystemicRecoveryError(new Error('ffmpeg exited with code 1 on single corrupt file')), false);

// 4. Single item > subBatchMaxBytes (100 GiB) is deferred cleanly (never produces > 100 GiB sub-batch)
const oversized = planDynamicWaveSubBatches([{ fp: 'huge', size: 120 * GiB }, { fp: 'ok', size: 10 * GiB }], {
  availBackupBytes: 200 * GiB,
  reserveBackupBytes: 20 * GiB,
  subBatchMaxBytes: 100 * GiB
});
assert.equal(oversized.totalPlannedCount, 1);
assert.equal(oversized.deferredCount, 1);
assert.ok(oversized.subBatches[0].bytes <= 100 * GiB);

console.log('ALL 4/4 AUTO-ROLLING-PIPELINE TESTS PASSED.');
