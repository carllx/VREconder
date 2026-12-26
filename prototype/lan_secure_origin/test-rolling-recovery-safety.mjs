import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  appendRegistryRecordStrict,
  commitVerifiedSwapWithAppendOnlyRegistry,
  shouldYieldForPlayback
} from './scripts/run-rolling-recovery.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vreconder-rolling-safety-'));
const regPath = path.join(tmp, 'media_health_registry.jsonl');
const manifestPath = path.join(tmp, 'backup_manifest.json');
const origPath = path.join(tmp, 'movie.mp4');
const tmpOut = path.join(tmp, 'movie.partial.mp4');
const origBytes = Buffer.from('original-hev1-content-bytes-123456');
const newBytes = Buffer.from('repaired-hvc1-content-bytes-123456+8bytes');

// 1. Registry append failure rolls back oldOnG -> origPath without losing original
fs.writeFileSync(origPath, origBytes);
fs.writeFileSync(tmpOut, newBytes);
const m1 = { entries: [] };
const e1 = { origFp: 'orig1', status: 'READY_TO_SWAP' };
m1.entries.push(e1);
assert.throws(() => commitVerifiedSwapWithAppendOnlyRegistry({
  origPath, tmpOut, expectedOutBytes: newBytes.length,
  registryPath: regPath, manifestPath, manifest: m1, entry: e1,
  registryRecord: { replacesFingerprintId: 'orig1' },
  appendRegistryFn: () => { throw new Error('INJECTED_REGISTRY_WRITE_FAILURE'); }
}), /INJECTED_REGISTRY_WRITE_FAILURE/);
assert.equal(fs.readFileSync(origPath).equals(origBytes), true, 'Original must be restored byte-for-byte');
assert.equal(e1.status, 'ROLLED_BACK');
assert.equal(fs.existsSync(`${origPath}.vreconder_roll_old`), false);

// 2. Post-commit unlink(oldOnG) failure NEVER rolls back or deletes committed new file
fs.writeFileSync(origPath, origBytes);
fs.writeFileSync(tmpOut, newBytes);
const m2 = { entries: [] };
const e2 = { origFp: 'orig2', status: 'READY_TO_SWAP' };
m2.entries.push(e2);
const r2 = commitVerifiedSwapWithAppendOnlyRegistry({
  origPath, tmpOut, expectedOutBytes: newBytes.length,
  registryPath: regPath, manifestPath, manifest: m2, entry: e2,
  registryRecord: { replacesFingerprintId: 'orig2' },
  unlinkFn: () => { throw new Error('INJECTED_EPERM_UNLINK_OLD'); }
});
assert.equal(r2.committed, true);
assert.ok(r2.cleanupWarning);
assert.equal(fs.readFileSync(origPath).equals(newBytes), true, 'Committed new file must remain intact');
assert.equal(e2.status, 'SWAPPED_OK');
assert.equal(fs.existsSync(`${origPath}.vreconder_roll_old`), true, 'Old file remains untouched until manual/next cleanup');
fs.unlinkSync(`${origPath}.vreconder_roll_old`);

// 3. Append-only registry preserves concurrent lines (zero overwrite/truncation)
appendRegistryRecordStrict(regPath, { concurrent: 1 });
appendRegistryRecordStrict(regPath, { concurrent: 2 });
const regLines = fs.readFileSync(regPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
assert.equal(regLines.length, 3, '1 committed + 2 concurrent lines must all survive');

// 4. Playback-yield check respects PAUSE_ROLLING flag and recent live_client.log activity
const pauseFlag = path.join(tmp, 'PAUSE_ROLLING');
const fakeLog = path.join(tmp, 'live_client.log');
assert.equal(shouldYieldForPlayback({ pauseFlagPath: pauseFlag }).yield, false);
fs.writeFileSync(pauseFlag, 'pause');
assert.equal(shouldYieldForPlayback({ pauseFlagPath: pauseFlag }).yield, true);
fs.unlinkSync(pauseFlag);
fs.writeFileSync(fakeLog, 'active');
assert.equal(shouldYieldForPlayback({ liveClientLogPath: fakeLog, maxActiveAgeMs: 15000 }).yield, true);

fs.rmSync(tmp, { recursive: true, force: true });
console.log('ALL 4/4 ROLLING-RECOVERY SAFETY & FAULT-INJECTION TESTS PASSED.');
