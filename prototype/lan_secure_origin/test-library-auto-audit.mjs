/**
 * Isolated Synthetic Tests for Library Auto-Audit & Batch Runner Rehearsal.
 *
 * Verifies:
 * 1. Closed-accounting classifier invariants across all 6 audit buckets,
 *    fingerprint deduplication, derivative exclusion, and stat drift detection.
 * 2. Sanitized 48-file-style execution manifest (no paths/titles/IPs/"corrupt").
 * 3. BatchNormalizationRunner pause, resume, playback-active priority yield,
 *    and error-stop behavior using temporary synthetic files cleaned up on exit.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AuditCategory,
  computeFingerprintId,
  runLibraryAutoAudit,
  verifyClosedAccounting,
  createDryRunBatchPlanner
} from './src/normalization/library-auto-audit.mjs';
import { DeviceProbeCache, POLICY_VERSION } from './src/preflight/device-probe-cache.mjs';
import { BatchStatus } from './src/normalization/batch-runner.mjs';
import { NormalizationJournal, NormalizationState } from './src/normalization/journal.mjs';
import { EngineStatus } from './src/normalization/normalization-engine.mjs';

function makeFacts(overrides = {}) {
  const video = {
    codec: 'hevc',
    codecTag: 'hev1',
    profile: 'Main',
    level: 180,
    pixFmt: 'yuv420p',
    bitDepth: 8,
    width: 4320,
    height: 2160,
    rFps: '60000/1001',
    avgFps: '60000/1001',
    durationSec: 120,
    ...(overrides.video || {})
  };
  return {
    containerFormat: 'mov,mp4,m4a,3gp,3g2,mj2',
    streamCount: 2,
    videoCount: 1,
    videoStreams: [video],
    video,
    audioCount: 1,
    audioStreams: [{ codec: 'aac', channels: 2, sampleRate: '48000' }],
    subtitleCount: 0,
    otherStreams: [],
    chapterCount: 0,
    chapters: [],
    moovLocation: 'moov_first',
    ...overrides,
    video
  };
}

function addEntry(factsCache, filePath, size, mtimeMs, facts) {
  const canonicalPath = path.normalize(path.resolve(filePath));
  const fpId = computeFingerprintId(canonicalPath, size, mtimeMs);
  factsCache[fpId] = {
    ...facts,
    fingerprint: { canonicalPath, sizeBytes: size, mtimeMs: Math.floor(mtimeMs), fingerprintId: fpId }
  };
  return fpId;
}

async function testClosedAccountingAndSanitization() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vreconder-audit-test-'));
  try {
    const factsCache = {};
    const probeCachePath = path.join(tmpDir, 'probe_cache.json');
    const probeCache = new DeviceProbeCache(probeCachePath);
    const files = [];
    const baseTime = 1700000000000;

    // 1. Static direct (hvc1 8-bit)
    const fStatic = path.join(tmpDir, 'PrivateTitle_Static.mp4');
    addEntry(factsCache, fStatic, 1000, baseTime, makeFacts({ video: { codecTag: 'hvc1' } }));
    files.push({ filePath: fStatic, stat: { size: 1000, mtimeMs: baseTime } });

    // 2. Bridged PASS_VIDEO (Main 10 uncertified -> promoted via device probe cache)
    const fBridged = path.join(tmpDir, 'PrivateTitle_Bridged.mp4');
    const fpBridged = addEntry(
      factsCache, fBridged, 2000, baseTime,
      makeFacts({ video: { profile: 'Main 10', bitDepth: 10, pixFmt: 'yuv420p10le' }, moovLocation: 'mdat_first' })
    );
    probeCache.set(fpBridged, { videoWidth: 4320, videoHeight: 2160, rvfcFrameCount: 2 }, 'safari-ios', POLICY_VERSION);
    files.push({ filePath: fBridged, stat: { size: 2000, mtimeMs: baseTime } });

    // 3. Certified 8-bit repair candidate
    const fCert8 = path.join(tmpDir, 'SecretActress_Cert8.mp4');
    const fpCert8 = addEntry(factsCache, fCert8, 500 * 1024 * 1024, baseTime, makeFacts());
    files.push({ filePath: fCert8, stat: { size: 500 * 1024 * 1024, mtimeMs: baseTime } });

    // Duplicate entry of fCert8 should be deduplicated
    files.push({ filePath: fCert8, stat: { size: 500 * 1024 * 1024, mtimeMs: baseTime } });

    // 4. Derivative file should be excluded
    files.push({ filePath: path.join(tmpDir, 'Secret_HVC1_TEST.mp4'), stat: { size: 123, mtimeMs: baseTime } });

    // 5. Main 10 preflight envelope (NEEDS_DEVICE_PROBE_10BIT)
    const fMain10 = path.join(tmpDir, 'PrivateTitle_Main10.mp4');
    addEntry(
      factsCache, fMain10, 3000, baseTime,
      makeFacts({ video: { profile: 'Main 10', bitDepth: 10, pixFmt: 'yuv420p10le', rFps: '60/1', avgFps: '60/1' }, moovLocation: 'moov_first' })
    );
    files.push({ filePath: fMain10, stat: { size: 3000, mtimeMs: baseTime } });

    // 6. Complex topology (chapters + bin_data)
    const fComplex = path.join(tmpDir, 'PrivateTitle_Complex.mp4');
    addEntry(
      factsCache, fComplex, 4000, baseTime,
      makeFacts({
        chapterCount: 2,
        chapters: [{ id: 0, start: 0, end: 10 }, { id: 1, start: 10, end: 20 }],
        otherStreams: [{ index: 2, codecType: 'data', codecName: 'bin_data', codecTag: 'text' }]
      })
    );
    files.push({ filePath: fComplex, stat: { size: 4000, mtimeMs: baseTime } });

    // 7. Needs bucket certification (uncertified 8-bit hev1)
    const fBucket = path.join(tmpDir, 'PrivateTitle_Bucket.mp4');
    addEntry(
      factsCache, fBucket, 5000, baseTime,
      makeFacts({ video: { width: 3200, height: 1600, level: 150 } })
    );
    files.push({ filePath: fBucket, stat: { size: 5000, mtimeMs: baseTime } });

    // 8. Historical incomplete (uncertified Main 10 mdat_first)
    const fHist = path.join(tmpDir, 'PrivateTitle_Hist.mp4');
    addEntry(
      factsCache, fHist, 6000, baseTime,
      makeFacts({ video: { width: 3840, height: 1920, profile: 'Main 10', bitDepth: 10, pixFmt: 'yuv420p10le', level: 153, rFps: '60/1', avgFps: '60/1' }, moovLocation: 'mdat_first' })
    );
    files.push({ filePath: fHist, stat: { size: 6000, mtimeMs: baseTime } });

    const report = runLibraryAutoAudit({
      files,
      factsCache,
      probeCache,
      backupDir: tmpDir
    });

    assert.equal(report.closedAccounting.ok, true, 'Closed accounting must hold');
    assert.equal(report.derivativesExcluded, 1, 'Derivative must be excluded');
    assert.equal(report.duplicateFingerprints, 1, 'Duplicate fingerprint must be deduplicated');
    assert.equal(report.uniqueLogicalCount, 7, 'Must have 7 unique logical assets');
    assert.equal(report.cacheHits, 7, 'All 7 assets should hit cache');
    assert.equal(report.driftCount, 0, 'Zero stat drift expected');

    assert.equal(report.counts[AuditCategory.NO_REPAIR_NEEDED], 2);
    assert.equal(report.noRepairBreakdown.staticDirect, 1);
    assert.equal(report.noRepairBreakdown.bridgedPassVideo, 1);
    assert.equal(report.counts[AuditCategory.NEEDS_REPAIR_CERTIFIED_8BIT], 1);
    assert.equal(report.counts[AuditCategory.NEEDS_DEVICE_PROBE_10BIT], 1);
    assert.equal(report.counts[AuditCategory.BLOCKED_COMPLEX_TOPOLOGY], 1);
    assert.equal(report.counts[AuditCategory.NEEDS_BUCKET_CERTIFICATION], 1);
    assert.equal(report.counts[AuditCategory.NEEDS_DEVICE_PROBE_HISTORICAL_INCOMPLETE], 1);

    // Manifest sanitization checks
    const manifestJson = JSON.stringify(report.manifestSummary);
    assert.equal(report.manifestSummary.totalCandidates, 1);
    assert.equal(report.manifestSummary.entries[0].fingerprintId, fpCert8);
    assert.equal(report.manifestSummary.entries[0].peakTempBytes, Math.ceil(500 * 1024 * 1024 * 1.2));
    assert.equal(report.manifestSummary.executionAuthorized, false);
    assert.ok(!manifestJson.includes('SecretActress'), 'Manifest must not leak titles');
    assert.ok(!manifestJson.includes('PrivateTitle'), 'Manifest must not leak titles');
    assert.ok(!manifestJson.includes(tmpDir), 'Manifest must not leak local paths');
    assert.ok(!/corrupt/i.test(manifestJson), 'Manifest must never label candidates corrupt');
    assert.ok(!/\b\d{1,3}(?:\.\d{1,3}){3}\b/.test(manifestJson), 'Manifest must not leak IPs');

    // Drift detection check
    const drifted = runLibraryAutoAudit({
      files: [{ filePath: fCert8, stat: { size: 999, mtimeMs: baseTime } }],
      factsCache,
      probeCache
    });
    assert.equal(drifted.driftCount, 1, 'Size mismatch must be detected as drift');
    assert.equal(drifted.counts[AuditCategory.CACHE_MISS_OR_DRIFT], 1);
    assert.equal(verifyClosedAccounting(drifted).ok, true);

    console.log('[PASS] Closed accounting, dedupe, drift, and sanitized manifest invariants');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function makeFakeFileOps(existingPaths) {
  return {
    existsSync: (p) => existingPaths.has(p),
    statSync: (p) => ({ size: 1024, isFile: () => true, isDirectory: () => false, mtimeMs: 1700000000000 }),
    getDiskFreeSpace: () => 100 * 1024 * 1024 * 1024
  };
}

async function testBatchRunnerRehearsal() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vreconder-runner-rehearsal-'));
  try {
    const f1 = path.join(tmpDir, 'synthetic_1.mp4');
    const f2 = path.join(tmpDir, 'synthetic_2.mp4');
    fs.writeFileSync(f1, 'fake1');
    fs.writeFileSync(f2, 'fake2');
    const journalPath = path.join(tmpDir, 'journal.json');
    const journal = new NormalizationJournal(journalPath);
    const fileOps = makeFakeFileOps(new Set([f1, f2]));

    // A. Pause, resume & playback-active priority yield
    const processedOrder = [];
    const statusHistory = [];
    let activePlayback = false;
    const listeners = new Set();
    const fakeMonitor = {
      get isPlaybackActive() { return activePlayback; },
      isSignalHealthy: () => true,
      checkHealth: async () => ({ ok: true, isPlaybackActive: activePlayback }),
      onActiveChange: (fn) => { listeners.add(fn); return () => listeners.delete(fn); }
    };
    const setPlayback = (val) => {
      activePlayback = val;
      for (const fn of listeners) fn(val);
    };

    const fakeEngine = {
      status: EngineStatus.SAFE_IDLE,
      isPlaybackActive: false,
      notifyPlaybackState(val) { this.isPlaybackActive = val; },
      async initialize() { return { ok: true, status: EngineStatus.SAFE_IDLE }; },
      async processCandidate(target) {
        if (target === f1 && processedOrder.length === 0) {
          // Simulate playback starting mid-transaction -> PAUSED_FOR_PLAYBACK, then clears
          setPlayback(true);
          processedOrder.push('PAUSED_ON_F1');
          setTimeout(() => setPlayback(false), 60);
          return { ok: false, state: NormalizationState.PAUSED_FOR_PLAYBACK };
        }
        processedOrder.push(path.basename(target));
        journal.recordState(target, NormalizationState.DONE);
        return { ok: true, state: NormalizationState.DONE };
      }
    };

    const runner = createDryRunBatchPlanner({
      journal,
      engine: fakeEngine,
      playbackMonitor: fakeMonitor,
      fileOps,
      onProgress: (p) => statusHistory.push(p.status)
    });

    const report = await runner.runQueue([f1, f2]);
    assert.equal(report.status, BatchStatus.COMPLETED);
    assert.equal(report.completedCount, 2);
    assert.equal(report.failedSafeCount, 0);
    assert.equal(report.blocked, false);
    assert.ok(statusHistory.includes(BatchStatus.PAUSED_FOR_PLAYBACK), 'Must yield for playback');
    assert.deepEqual(processedOrder, ['PAUSED_ON_F1', 'synthetic_1.mp4', 'synthetic_2.mp4']);

    // B. Pre-candidate playback yield
    const yieldJournal = new NormalizationJournal(path.join(tmpDir, 'journal_yield.json'));
    let yieldPlayback = true;
    const yieldMonitor = {
      get isPlaybackActive() { return yieldPlayback; },
      isSignalHealthy: () => true,
      checkHealth: async () => ({ ok: true, isPlaybackActive: yieldPlayback }),
      onActiveChange: () => () => {}
    };
    const yieldEvents = [];
    const yieldRunner = createDryRunBatchPlanner({
      journal: yieldJournal,
      engine: {
        status: EngineStatus.SAFE_IDLE,
        isPlaybackActive: false,
        notifyPlaybackState(val) { this.isPlaybackActive = val; },
        async initialize() { return { ok: true, status: EngineStatus.SAFE_IDLE }; },
        async processCandidate(t) { yieldEvents.push('RUN'); yieldJournal.recordState(t, NormalizationState.DONE); return { ok: true, state: NormalizationState.DONE }; }
      },
      playbackMonitor: yieldMonitor,
      fileOps,
      onProgress: (p) => { if (p.status === BatchStatus.PAUSED_FOR_PLAYBACK) yieldEvents.push('YIELD'); }
    });
    setTimeout(() => { yieldPlayback = false; }, 60);
    const yieldReport = await yieldRunner.runQueue([f1]);
    assert.equal(yieldReport.status, BatchStatus.COMPLETED);
    assert.equal(yieldEvents[0], 'YIELD', 'Must yield before starting candidate when playback is active');
    assert.equal(yieldEvents[yieldEvents.length - 1], 'RUN');

    // C. Error-stop: unhealthy playback signal -> BLOCKED
    const errRunner = createDryRunBatchPlanner({
      journal: new NormalizationJournal(path.join(tmpDir, 'journal_err.json')),
      engine: fakeEngine,
      playbackMonitor: {
        isPlaybackActive: false,
        isSignalHealthy: () => false,
        checkHealth: async () => ({ ok: false, reason: 'SERVER_UNAVAILABLE' }),
        onActiveChange: () => () => {}
      },
      fileOps
    });
    const errReport = await errRunner.runQueue([f1]);
    assert.equal(errReport.status, BatchStatus.BLOCKED);
    assert.equal(errReport.blocked, true);
    assert.ok(errReport.blockReason.includes('PLAYBACK_SIGNAL_UNHEALTHY'));

    // D. Error-stop: queue-stopping anomaly -> BLOCKED
    const anomRunner = createDryRunBatchPlanner({
      journal: new NormalizationJournal(path.join(tmpDir, 'journal_anom.json')),
      engine: {
        status: EngineStatus.SAFE_IDLE,
        isPlaybackActive: false,
        notifyPlaybackState() {},
        async initialize() { return { ok: true, status: EngineStatus.SAFE_IDLE }; },
        async processCandidate() { return { ok: false, state: 'FATAL_IO_ANOMALY', error: 'SIMULATED_ERROR' }; }
      },
      fileOps
    });
    const anomReport = await anomRunner.runQueue([f1, f2]);
    assert.equal(anomReport.status, BatchStatus.BLOCKED);
    assert.equal(anomReport.blocked, true);
    assert.equal(anomReport.remainingCount, 2, 'Must stop queue without skipping failed item');
    assert.ok(anomReport.blockReason.includes('QUEUE_STOPPING_ANOMALY'));

    console.log('[PASS] BatchNormalizationRunner pause, resume, playback yield, and error-stop rehearsal');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function testRecursiveMultiExtDiffAndL1L2() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vreconder-audit-rec-'));
  try {
    const subDir = path.join(tmpDir, 'nested');
    const hiddenDir = path.join(tmpDir, '.hidden');
    fs.mkdirSync(subDir);
    fs.mkdirSync(hiddenDir);

    const fMp4 = path.join(tmpDir, 'a_root.mp4');
    const fMkv = path.join(subDir, 'b_sub.mkv');
    const fMov = path.join(subDir, 'c_unreadable.mov');
    const fDeriv = path.join(subDir, 'd_HVC1_TEST.mp4');
    const fHidden = path.join(hiddenDir, '.dotfile');
    const fTxt = path.join(tmpDir, 'notes.txt');
    const fGone = path.join(tmpDir, 'removed_old.mp4');
    const fGoneDeriv = path.join(tmpDir, 'removed_HVC1_TEST.mp4');
    const fOtherRoot = path.join('X:\\OtherLib', 'other.mp4');

    fs.writeFileSync(fMp4, '1234');
    fs.writeFileSync(fMkv, '56789');
    fs.writeFileSync(fMov, 'mov');
    fs.writeFileSync(fDeriv, 'drv');
    fs.writeFileSync(fHidden, 'hid');
    fs.writeFileSync(fTxt, 'txt');

    const stMp4 = fs.statSync(fMp4);
    const stMkv = fs.statSync(fMkv);
    const baseTime = 1700000000000;
    const factsCache = {};
    const fpMp4 = addEntry(factsCache, fMp4, stMp4.size, stMp4.mtimeMs, makeFacts({ video: { codecTag: 'hvc1' } }));
    addEntry(factsCache, fGone, 500, baseTime, makeFacts({ video: { codecTag: 'hvc1' } }));
    addEntry(factsCache, fGoneDeriv, 200, baseTime, makeFacts({ video: { codecTag: 'hvc1' } }));
    addEntry(factsCache, fOtherRoot, 900, baseTime, makeFacts({ video: { codecTag: 'hvc1' } }));

    // L1-only probe cache (NO L2 evidence!)
    const probeL1 = new DeviceProbeCache(path.join(tmpDir, 'probe_l1.json'));
    const fpMkv = addEntry(factsCache, fMkv, stMkv.size, stMkv.mtimeMs, makeFacts({ video: { codecTag: 'hev1', profile: 'Main 10', bitDepth: 10, pixFmt: 'yuv420p10le' } }));
    probeL1.set(fpMkv, { videoWidth: 4320, videoHeight: 2160, rvfcFrameCount: 2 }, 'safari-ios', POLICY_VERSION);

    const realReaddir = fs.readdirSync;
    const realStat = fs.statSync;
    const reportL1 = runLibraryAutoAudit({
      rootDir: tmpDir,
      factsCache,
      probeCache: probeL1,
      readdirFn: (dir, opts) => {
        if (dir === hiddenDir) {
          const err = new Error('EACCES');
          err.code = 'EACCES';
          throw err;
        }
        return realReaddir(dir, opts);
      },
      statFn: (p) => {
        if (p === fMov) {
          const err = new Error('EPERM');
          err.code = 'EPERM';
          throw err;
        }
        return realStat(p);
      }
    });

    assert.equal(reportL1.scan.subdirectories, 2, 'Must count nested + .hidden subdirs');
    assert.equal(reportL1.scan.maxDepth, 1);
    assert.equal(reportL1.scan.filesInSubdirs, 3, 'nested has mkv, mov, derivative');
    assert.equal(reportL1.scan.videoExtensionCounts['.mp4'], 2);
    assert.equal(reportL1.scan.videoExtensionCounts['.mkv'], 1);
    assert.equal(reportL1.scan.videoExtensionCounts['.mov'], 1);
    assert.equal(reportL1.scan.nonVideoExtensionCounts['.txt'], 1);
    assert.equal(reportL1.scan.readErrors.length, 1, 'Unreadable dir must be recorded, not crash');
    assert.equal(reportL1.scan.readErrors[0].code, 'EACCES');
    assert.equal(reportL1.statErrors, 1, 'Unreadable file stat must be recorded, not crash');
    assert.equal(reportL1.derivativesExcluded, 1);

    // Bidirectional Render-scoped cache diff
    assert.equal(reportL1.cacheDiff.cacheTotalEntries, 5);
    assert.equal(reportL1.cacheDiff.cacheScopedEntries, 4);
    assert.equal(reportL1.cacheDiff.cacheOtherRootsCount, 1);
    assert.equal(reportL1.cacheDiff.matched, 2);
    assert.equal(reportL1.cacheDiff.cacheOnly, 2);
    assert.equal(reportL1.cacheDiff.cacheOnlyDerivatives, 1);
    assert.equal(reportL1.cacheDiff.diskOnlyVideo, 0);

    // Distinct L1 vs L2 metrics (no fake L2 from L1!)
    assert.equal(reportL1.metrics.scanned, 2);
    assert.equal(reportL1.metrics.staticAdmitted, 1);
    assert.equal(reportL1.metrics.l1Passed, 1);
    assert.equal(reportL1.metrics.l2Passed, 0);
    assert.equal(reportL1.metrics.l2Status, 'NO_L2_EVIDENCE_YET');
    assert.equal(reportL1.metrics.failed, 0);
    assert.equal(reportL1.metrics.unknown, 1, 'Unreadable file counted as unknown');

    // Now test real L2 evidence + probe failure distinction
    const probeL2 = new DeviceProbeCache(path.join(tmpDir, 'probe_l2.json'));
    probeL2.set(fpMkv, { l1Verdict: 'L1_PASS', l2Verdict: 'L2_PASS', sustainedPlaySec: 5.2, seekRecovered: true }, 'safari-ios', POLICY_VERSION);
    probeL2.set(fpMp4, { l1Verdict: 'L1_FAIL', failureCategory: 'DECODE_ERROR' }, 'safari-ios', POLICY_VERSION);
    const reportL2 = runLibraryAutoAudit({ rootDir: tmpDir, factsCache, probeCache: probeL2, statFn: realStat });
    assert.equal(reportL2.metrics.l1Passed, 1);
    assert.equal(reportL2.metrics.l2Passed, 1);
    assert.equal(reportL2.metrics.l2Status, 'EVIDENCE_PRESENT');
    assert.equal(reportL2.metrics.failed, 1);

    console.log('[PASS] Recursive multi-ext walk, unreadable/hidden handling, bidirectional diff, and L1/L2 metric separation');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function main() {
  await testClosedAccountingAndSanitization();
  await testBatchRunnerRehearsal();
  await testRecursiveMultiExtDiffAndL1L2();
  console.log('[ALL PASS] test-library-auto-audit.mjs');
}

main().catch((err) => {
  console.error('[FAIL]', err);
  process.exit(1);
});
