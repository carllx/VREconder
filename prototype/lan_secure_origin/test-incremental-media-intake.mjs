import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scanIncrementalMediaIntake } from './src/catalog/incremental-media-intake.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFileWithMtime(filePath, content, mtimeMs) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
  const t = mtimeMs / 1000;
  fs.utimesSync(filePath, t, t);
}

function createFakeProbe() {
  const calls = [];
  const probeFacts = async (filePath) => {
    calls.push(filePath);
    return {
      container: 'mov,mp4,m4a,3gp,3g2,mj2',
      moovPlacement: 'moov_first',
      video: {
        codec: 'h264',
        codecTag: 'avc1',
        profile: 'High',
        level: 40,
        pixFmt: 'yuv420p',
        bitDepth: 8,
        width: 4096,
        height: 2048
      },
      audio: { codec: 'aac' },
      dataStreams: []
    };
  };
  const evaluateCompatibility = (facts) => ({
    classification: facts?.video?.codec === 'h264' ? 'READY_DIRECT' : 'UNKNOWN',
    mayPromoteToVrReady: facts?.video?.codec === 'h264',
    reason: 'synthetic test probe',
    matchedEnvelopeId: null
  });
  return { calls, probeFacts, evaluateCompatibility };
}

async function runTests() {
  const tempDirs = [];
  try {
    const rootA = makeTempDir('vre-intake-a-');
    const rootB = makeTempDir('vre-intake-b-');
    const unauthorizedRoot = makeTempDir('vre-intake-unauth-');
    tempDirs.push(rootA, rootB, unauthorizedRoot);

    const baseNow = Date.parse('2026-12-26T08:00:00Z');
    const oldMtime = baseNow - 60_000;

    const probe = createFakeProbe();

    // Fail-closed guard: empty authorizedRoots returns empty snapshot and never probes.
    writeFileWithMtime(path.join(unauthorizedRoot, 'secret.mp4'), 'UNAUTHORIZED_DATA', oldMtime);
    const emptyRes = await scanIncrementalMediaIntake({
      authorizedRoots: [],
      now: baseNow,
      probeFacts: probe.probeFacts,
      evaluateCompatibility: probe.evaluateCompatibility
    });
    assert.equal(emptyRes.snapshot.items.length, 0);
    assert.equal(probe.calls.length, 0);
    console.log('[PASS] Fail-closed: empty authorizedRoots scans 0 files');

    // Initial baseline in rootA with one stable video.
    const alphaPath = path.join(rootA, 'alpha.mp4');
    writeFileWithMtime(alphaPath, 'ALPHA_VIDEO_BYTES_1234', oldMtime);
    const s0 = await scanIncrementalMediaIntake({
      authorizedRoots: [rootA],
      now: baseNow,
      stabilityWindowMs: 5000,
      probeFacts: probe.probeFacts,
      evaluateCompatibility: probe.evaluateCompatibility
    });
    assert.equal(s0.diff.added.length, 1);
    assert.equal(s0.metrics.probedCount, 1);
    assert.equal(s0.snapshot.items[0].compatibility.mayPromoteToVrReady, true);

    // Build an immutable frozenQueue from baseline s0.
    const frozenQueue = Object.freeze([
      Object.freeze({
        stableId: s0.snapshot.items[0].stableId,
        canonicalPath: s0.snapshot.items[0].canonicalPath
      })
    ]);
    const frozenQueueRef = frozenQueue;

    // Scenario 1: New explicit authorized directory (rootB).
    const betaPath = path.join(rootB, 'beta.mp4');
    writeFileWithMtime(betaPath, 'BETA_VIDEO_BYTES_5678', oldMtime);
    const s1 = await scanIncrementalMediaIntake({
      authorizedRoots: [rootA, rootB],
      priorSnapshot: s0.snapshot,
      frozenQueue,
      now: baseNow + 1000,
      stabilityWindowMs: 5000,
      probeFacts: probe.probeFacts,
      evaluateCompatibility: probe.evaluateCompatibility
    });
    assert.equal(s1.diff.added.length, 1);
    assert.equal(s1.diff.added[0].name, 'beta.mp4');
    assert.equal(s1.diff.skippedUnchanged.length, 1);
    assert.equal(s1.metrics.probedCount, 1, 'Only newly added beta.mp4 should be probed');
    assert.equal(s1.frozenQueue, frozenQueueRef, 'frozenQueue reference must remain unchanged');
    assert.equal(s1.frozenQueue.length, 1, 'frozenQueue items must remain unchanged');
    assert.equal(s1.nextQueueCandidates.length, 1, 'New beta.mp4 should appear in nextQueueCandidates');
    assert.equal(s1.nextQueueCandidates[0].name, 'beta.mp4');
    console.log('[PASS] Scenario 1: New explicit authorized directory (rootB) + frozenQueue immutable');

    // Scenario 2: New video added in same directory (rootA).
    const gammaPath = path.join(rootA, 'gamma.mp4');
    writeFileWithMtime(gammaPath, 'GAMMA_VIDEO_BYTES_999', oldMtime);
    const s2 = await scanIncrementalMediaIntake({
      authorizedRoots: [rootA, rootB],
      priorSnapshot: s1.snapshot,
      frozenQueue,
      now: baseNow + 2000,
      stabilityWindowMs: 5000,
      probeFacts: probe.probeFacts,
      evaluateCompatibility: probe.evaluateCompatibility
    });
    assert.equal(s2.diff.added.length, 1);
    assert.equal(s2.diff.added[0].name, 'gamma.mp4');
    assert.equal(s2.diff.skippedUnchanged.length, 2);
    assert.equal(s2.metrics.probedCount, 1, 'Unchanged alpha & beta must trigger 0 probes');
    console.log('[PASS] Scenario 2: New video added in same directory (0 probes on unchanged)');

    // Scenario 3: File currently downloading (.part, .tmp, 0-byte, changing size).
    const dlPart = path.join(rootA, 'movie.mp4.part');
    const dlTmp = path.join(rootA, 'clip.tmp');
    const dlZero = path.join(rootA, 'empty.mp4');
    const dlGrowing = path.join(rootA, 'growing.mp4');
    writeFileWithMtime(dlPart, 'PARTIAL', oldMtime);
    writeFileWithMtime(dlTmp, 'TEMP', oldMtime);
    writeFileWithMtime(dlZero, '', oldMtime);
    writeFileWithMtime(dlGrowing, 'CHUNK_1', baseNow + 2500);

    const s3a = await scanIncrementalMediaIntake({
      authorizedRoots: [rootA, rootB],
      priorSnapshot: s2.snapshot,
      frozenQueue,
      now: baseNow + 3000,
      stabilityWindowMs: 5000,
      probeFacts: probe.probeFacts,
      evaluateCompatibility: probe.evaluateCompatibility
    });
    assert.equal(s3a.diff.added.length, 0);
    assert.equal(s3a.metrics.probedCount, 0);
    assert.equal(s3a.diff.pendingDownload.length, 4);
    assert.equal(s3a.diff.skippedUnchanged.length, 3);

    // Growing file changes size during stability window.
    writeFileWithMtime(dlGrowing, 'CHUNK_1_CHUNK_2', baseNow + 4000);
    const s3b = await scanIncrementalMediaIntake({
      authorizedRoots: [rootA, rootB],
      priorSnapshot: s3a.snapshot,
      frozenQueue,
      now: baseNow + 4500,
      stabilityWindowMs: 5000,
      probeFacts: probe.probeFacts,
      evaluateCompatibility: probe.evaluateCompatibility
    });
    assert.equal(s3b.diff.added.length, 0);
    assert.equal(s3b.metrics.probedCount, 0);
    const growingPending = s3b.diff.pendingDownload.find((p) => p.name === 'growing.mp4');
    assert.ok(growingPending, 'growing.mp4 must stay in pendingDownload');
    assert.equal(growingPending.reason, 'UNSTABLE_SIZE_OR_MTIME');
    console.log('[PASS] Scenario 3: Downloading files (.part, .tmp, 0-byte, changing size) filtered');

    // Scenario 4: Download completed (stabilized .mp4 past stabilityWindowMs).
    fs.unlinkSync(dlPart);
    fs.unlinkSync(dlTmp);
    fs.unlinkSync(dlZero);
    const s4 = await scanIncrementalMediaIntake({
      authorizedRoots: [rootA, rootB],
      priorSnapshot: s3b.snapshot,
      frozenQueue,
      now: baseNow + 10_000,
      stabilityWindowMs: 5000,
      probeFacts: probe.probeFacts,
      evaluateCompatibility: probe.evaluateCompatibility
    });
    assert.equal(s4.diff.added.length, 1);
    assert.equal(s4.diff.added[0].name, 'growing.mp4');
    assert.equal(s4.diff.pendingDownload.length, 0);
    assert.equal(s4.metrics.probedCount, 1);
    console.log('[PASS] Scenario 4: Download completed and admitted after stabilityWindowMs');

    // Scenario 5: File removed.
    fs.unlinkSync(gammaPath);
    const s5 = await scanIncrementalMediaIntake({
      authorizedRoots: [rootA, rootB],
      priorSnapshot: s4.snapshot,
      frozenQueue,
      now: baseNow + 11_000,
      stabilityWindowMs: 5000,
      probeFacts: probe.probeFacts,
      evaluateCompatibility: probe.evaluateCompatibility
    });
    assert.equal(s5.diff.removed.length, 1);
    assert.equal(s5.diff.removed[0].name, 'gamma.mp4');
    assert.equal(s5.metrics.probedCount, 0);
    console.log('[PASS] Scenario 5: File removed detected with 0 probes');

    // Scenario 6: Same-name replacement (size + mtime changed, stabilized).
    const oldBetaFp = s5.snapshot.items.find((i) => i.name === 'beta.mp4').fingerprintId;
    writeFileWithMtime(betaPath, 'BETA_REPLACED_WITH_LONGER_CONTENT_000000', baseNow + 5000);
    const s6 = await scanIncrementalMediaIntake({
      authorizedRoots: [rootA, rootB],
      priorSnapshot: s5.snapshot,
      frozenQueue,
      now: baseNow + 12_000,
      stabilityWindowMs: 5000,
      probeFacts: probe.probeFacts,
      evaluateCompatibility: probe.evaluateCompatibility
    });
    assert.equal(s6.diff.updated.length, 1);
    assert.equal(s6.diff.updated[0].name, 'beta.mp4');
    assert.notEqual(s6.diff.updated[0].fingerprintId, oldBetaFp, 'Replacement must get new fingerprintId');
    assert.equal(s6.metrics.probedCount, 1);
    console.log('[PASS] Scenario 6: Same-name replacement re-probed & updated');

    // Scenario 7: File rename within directory.
    const alphaRenamed = path.join(rootA, 'alpha-renamed.mp4');
    fs.renameSync(alphaPath, alphaRenamed);
    const s7 = await scanIncrementalMediaIntake({
      authorizedRoots: [rootA, rootB],
      priorSnapshot: s6.snapshot,
      frozenQueue,
      now: baseNow + 13_000,
      stabilityWindowMs: 5000,
      probeFacts: probe.probeFacts,
      evaluateCompatibility: probe.evaluateCompatibility,
      resolveStableId: ({ sizeBytes }) => (sizeBytes === 22 ? 'stable:alpha' : null)
    });
    assert.equal(s7.diff.removed.length, 1);
    assert.equal(s7.diff.removed[0].name, 'alpha.mp4');
    assert.equal(s7.diff.added.length, 1);
    assert.equal(s7.diff.added[0].name, 'alpha-renamed.mp4');
    assert.equal(s7.diff.renamedOrMovedCandidates.length, 1);
    assert.equal(s7.diff.renamedOrMovedCandidates[0].fromName, 'alpha.mp4');
    assert.equal(s7.diff.renamedOrMovedCandidates[0].toName, 'alpha-renamed.mp4');
    console.log('[PASS] Scenario 7: File rename within directory surfaced in renamedOrMovedCandidates');

    // Scenario 8: New subdirectory containing video.
    const subVideo = path.join(rootA, 'nested', 'season1', 'delta.mp4');
    writeFileWithMtime(subVideo, 'DELTA_SUBDIR_VIDEO', oldMtime);
    const s8 = await scanIncrementalMediaIntake({
      authorizedRoots: [rootA, rootB],
      priorSnapshot: s7.snapshot,
      frozenQueue,
      now: baseNow + 14_000,
      stabilityWindowMs: 5000,
      probeFacts: probe.probeFacts,
      evaluateCompatibility: probe.evaluateCompatibility
    });
    assert.equal(s8.diff.added.length, 1);
    assert.equal(s8.diff.added[0].relPath, 'nested/season1/delta.mp4');
    assert.equal(s8.metrics.probedCount, 1);
    assert.equal(s8.frozenQueue, frozenQueueRef);
    assert.equal(s8.frozenQueue.length, 1);
    console.log('[PASS] Scenario 8: New subdirectory containing video discovered recursively');

    console.log('\nALL 8 SCENARIOS PASSED (total probes:', probe.calls.length, ')');
  } finally {
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

runTests().catch((err) => {
  console.error('[FAIL]', err);
  process.exit(1);
});
