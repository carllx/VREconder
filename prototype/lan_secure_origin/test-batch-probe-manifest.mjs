/**
 * Unit tests for centralized iPhone batch-probe manifest helper.
 * Uses synthetic/sanitized fixtures only.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BATCH_PROBE_MANIFEST_VERSION,
  HARD_MAX_BATCH_SAMPLES,
  PROBE_OUTCOMES,
  buildBatchProbeManifest,
  validateBatchProbeManifest,
  summarizeBatchProbeResults
} from './src/server/batch-probe-manifest.mjs';
import {
  FAILURE_CATEGORIES,
  buildPriorityProbeQueue,
  classifyProbeFailure,
  createBatchProbeRunner,
  createMultiBatchProbeSession
} from './src/server/batch-probe-runner.mjs';
import { probeSampleVideo } from './src/controls/batch-probe-client.js';
import { buildPriorityPlanFromCache, sanitizePlanForOutput } from './start-priority-probe.mjs';

let passed = 0;
let total = 0;

async function test(name, fn) {
  total += 1;
  await fn();
  passed += 1;
  console.log(`  [PASS] ${name}`);
}

function makeSyntheticItem(index, overrides = {}) {
  return {
    id: `synthetic_sample_${String(index).padStart(2, '0')}`,
    category: 'known_playable_controls',
    streamUrl: `/api/pilot/stream?id=synthetic_${index}`,
    expectedDisposition: 'READY_DIRECT',
    ...overrides
  };
}

console.log('Running batch-probe-manifest & runner unit tests...');

await test('builds bounded manifest with <= 8 items and deduplicates ids', () => {
  const candidates = [
    makeSyntheticItem(1, { category: 'known_playable_controls' }),
    makeSyntheticItem(2, { category: 'hevc_hev1_certified_repair' }),
    makeSyntheticItem(2, { category: 'hevc_hev1_certified_repair' }),
    makeSyntheticItem(3, { category: 'hevc_hev1_needs_bucket_certification' }),
    makeSyntheticItem(4, { category: 'non_standard_topology' }),
    makeSyntheticItem(5, { category: 'registry_unadmitted_needs_device_probe' }),
    makeSyntheticItem(6, { category: 'previously_failed_on_device' }),
    makeSyntheticItem(7, { category: 'non_standard_topology' }),
    makeSyntheticItem(8, { category: 'hevc_hev1_needs_bucket_certification' }),
    makeSyntheticItem(9, { category: 'known_playable_controls' }),
    makeSyntheticItem(10, { category: 'known_playable_controls' })
  ];

  const manifest = buildBatchProbeManifest({ items: candidates, manifestId: 'test_manifest_01' });
  assert.equal(manifest.version, BATCH_PROBE_MANIFEST_VERSION);
  assert.equal(manifest.manifestId, 'test_manifest_01');
  assert.equal(manifest.maxSamples, HARD_MAX_BATCH_SAMPLES);
  assert.equal(manifest.totalCandidates, 10);
  assert.equal(manifest.selectedCount, 8);
  assert.equal(manifest.truncatedCount, 2);
  assert.equal(manifest.entries.length, 8);
  assert.equal(manifest.entries[0].probeMode, 'centralized_batch');
  assert.equal(validateBatchProbeManifest(manifest).valid, true);
});

await test('respects custom maxSamples within [1, 8] and rejects out-of-range maxSamples', () => {
  const candidates = [makeSyntheticItem(1), makeSyntheticItem(2), makeSyntheticItem(3)];
  const manifest = buildBatchProbeManifest({ items: candidates, maxSamples: 2 });
  assert.equal(manifest.selectedCount, 2);
  assert.equal(manifest.truncatedCount, 1);

  assert.throws(() => buildBatchProbeManifest({ items: candidates, maxSamples: 0 }), RangeError);
  assert.throws(() => buildBatchProbeManifest({ items: candidates, maxSamples: 9 }), RangeError);
  assert.throws(() => buildBatchProbeManifest({ items: candidates, maxSamples: 2.5 }), RangeError);
});

await test('rejects invalid items and detects invalid manifests', () => {
  assert.throws(() => buildBatchProbeManifest({ items: null }), TypeError);
  assert.throws(() => buildBatchProbeManifest({ items: [{ category: 'x', streamUrl: '/v.mp4' }] }), Error);
  assert.throws(() => buildBatchProbeManifest({ items: [{ id: 's1', category: 'x' }] }), Error);

  const oversized = {
    entries: Array.from({ length: 9 }, (_, i) => makeSyntheticItem(i + 1))
  };
  const validation = validateBatchProbeManifest(oversized);
  assert.equal(validation.valid, false);
  assert.ok(validation.errors.some(err => err.includes('exceeds hard cap')));
});

await test('summarizes batch probe results by verdict and category', () => {
  const summary = summarizeBatchProbeResults([
    { id: 's1', category: 'known_playable_controls', verdict: 'PASS_VIDEO' },
    { id: 's2', category: 'hevc_hev1_certified_repair', verdict: 'MEDIA_ERROR', errorCode: 'MEDIA_ERR_DECODE' },
    { id: 's3', category: 'non_standard_topology', verdict: 'NO_VIDEO_FRAME', errorCode: 'ZERO_FRAMES' },
    { id: 's4', category: 'non_standard_topology', verdict: 'PASS_VIDEO' }
  ]);

  assert.equal(summary.total, 4);
  assert.equal(summary.passedCount, 2);
  assert.equal(summary.failedCount, 2);
  assert.equal(summary.passRate, 0.5);
  assert.equal(summary.allPassed, false);
  assert.deepEqual(summary.byVerdict, {
    PASS_VIDEO: 2,
    MEDIA_ERROR: 1,
    NO_VIDEO_FRAME: 1
  });
  assert.equal(summary.byCategory.non_standard_topology.total, 2);
  assert.equal(summary.byCategory.non_standard_topology.passed, 1);
  assert.equal(summary.byCategory.non_standard_topology.failed, 1);
  assert.equal(summary.failedItems.length, 2);
  assert.equal(summary.failedItems[0].errorCode, 'MEDIA_ERR_DECODE');
});

await test('handles empty results cleanly', () => {
  const emptySummary = summarizeBatchProbeResults([]);
  assert.equal(emptySummary.total, 0);
  assert.equal(emptySummary.passRate, 0);
  assert.equal(emptySummary.timedOutCount, 0);
  assert.equal(emptySummary.allPassed, false);
});

await test('sequential runner executes <= 8 samples from single trigger, skips failures, enforces timeoutMs, and persists', async () => {
  const items = Array.from({ length: 5 }, (_, idx) =>
    makeSyntheticItem(idx + 1, { timeoutMs: idx === 2 ? 40 : 500 })
  );
  const manifest = buildBatchProbeManifest({ items, manifestId: 'seq_run_01' });
  const executionOrder = [];
  const persisted = [];
  const tmpFile = path.join(os.tmpdir(), `batch-probe-test-${Date.now()}.json`);
  let activeCount = 0;

  const runner = createBatchProbeRunner({
    manifest,
    persistPath: tmpFile,
    onPersist: (rec) => { if (rec) persisted.push(`${rec.id}:${rec.verdict}`); },
    probeSample: async (entry, { signal }) => {
      activeCount += 1;
      assert.equal(activeCount, 1, 'Samples must execute sequentially without overlap');
      executionOrder.push(entry.id);
      try {
        if (entry.index === 1) throw new Error('DECODE_FAIL');
        if (entry.index === 2) {
          await new Promise((_, reject) => {
            signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          });
        }
        if (entry.index === 3) return { verdict: 'MEDIA_ERROR', errorCode: 'MEDIA_ERR_SRC_NOT_SUPPORTED' };
        return { verdict: 'PASS_VIDEO' };
      } finally {
        activeCount -= 1;
      }
    }
  });

  const p1 = runner.start();
  const p2 = runner.start();
  assert.equal(p1, p2, 'Single trigger must deduplicate concurrent start() calls');
  const final = await p1;

  assert.equal(final.status, 'COMPLETED');
  assert.deepEqual(executionOrder, manifest.entries.map((e) => e.id));
  assert.equal(persisted.length, 5);
  assert.equal(final.results[0].verdict, PROBE_OUTCOMES.PASS_VIDEO);
  assert.equal(final.results[1].verdict, PROBE_OUTCOMES.FAIL);
  assert.equal(final.results[2].verdict, PROBE_OUTCOMES.TIMEOUT);
  assert.equal(final.results[2].errorCode, 'PROBE_TIMEOUT');
  assert.equal(final.results[3].verdict, PROBE_OUTCOMES.FAIL);
  assert.equal(final.results[4].verdict, PROBE_OUTCOMES.PASS_VIDEO);
  assert.equal(final.summary.total, 5);
  assert.equal(final.summary.passedCount, 2);
  assert.equal(final.summary.failedCount, 3);
  assert.equal(final.summary.timedOutCount, 1);

  const saved = JSON.parse(fs.readFileSync(tmpFile, 'utf8'));
  assert.equal(saved.status, 'COMPLETED');
  assert.equal(saved.results.length, 5);
  fs.rmSync(tmpFile, { force: true });
});

await test('runner keeps SSE clients and progress uninterrupted when an observer or SSE socket fails', async () => {
  const frames = [];
  const brokenSse = { destroyed: false, writableEnded: false, write() { throw new Error('ECONNRESET'); } };
  const healthySse = { destroyed: false, writableEnded: false, write(chunk) { frames.push(chunk); } };

  const runner = createBatchProbeRunner({
    items: [makeSyntheticItem(1), makeSyntheticItem(2)],
    sseClients: new Set([brokenSse, healthySse]),
    onProgress: () => { throw new Error('UI observer failure'); },
    probeSample: async () => ({ verdict: 'PASS_VIDEO' })
  });

  const final = await runner.start();
  assert.equal(final.status, 'COMPLETED');
  assert.equal(final.summary.allPassed, true);
  assert.ok(frames.some((f) => f.includes('event: batch_probe_started')));
  assert.ok(frames.some((f) => f.includes('event: batch_probe_sample_done')));
  assert.ok(frames.some((f) => f.includes('event: batch_probe_completed')));
});

await test('classifies structured failure categories across autoplay, transport, decode, timeout, and unknown', () => {
  const errAutoplay = Object.assign(new Error('play() failed because user didn\'t interact'), { name: 'NotAllowedError' });
  assert.equal(classifyProbeFailure(null, errAutoplay), FAILURE_CATEGORIES.AUTOPLAY_POLICY_BLOCKED);
  assert.equal(classifyProbeFailure({ errorCode: 'AUTOPLAY_POLICY_BLOCKED' }), FAILURE_CATEGORIES.AUTOPLAY_POLICY_BLOCKED);

  assert.equal(classifyProbeFailure({ rangeOk: false, errorCode: 'HTTP_503' }), FAILURE_CATEGORIES.TRANSPORT_ERROR);
  assert.equal(classifyProbeFailure({ errorCode: 'MEDIA_ERR_NETWORK' }), FAILURE_CATEGORIES.TRANSPORT_ERROR);
  assert.equal(classifyProbeFailure(null, new Error('ECONNRESET while streaming')), FAILURE_CATEGORIES.TRANSPORT_ERROR);

  assert.equal(classifyProbeFailure({ errorCode: 'MEDIA_ERR_DECODE' }), FAILURE_CATEGORIES.DECODE_ERROR);
  assert.equal(classifyProbeFailure({ errorCode: 'MEDIA_ERR_SRC_NOT_SUPPORTED' }), FAILURE_CATEGORIES.DECODE_ERROR);
  assert.equal(classifyProbeFailure({ verdict: 'NO_VIDEO_FRAME', errorCode: 'ZERO_FRAMES' }), FAILURE_CATEGORIES.DECODE_ERROR);

  assert.equal(classifyProbeFailure({ verdict: 'TIMEOUT', errorCode: 'PROBE_TIMEOUT' }), FAILURE_CATEGORIES.TIMEOUT);
  assert.equal(classifyProbeFailure(null, Object.assign(new Error('slow'), { code: 'PROBE_TIMEOUT' })), FAILURE_CATEGORIES.TIMEOUT);

  assert.equal(classifyProbeFailure({ verdict: 'FAIL', errorCode: 'WEIRD_STATE' }), FAILURE_CATEGORIES.UNKNOWN);
  assert.equal(classifyProbeFailure(null, new Error('unexpected failure')), FAILURE_CATEGORIES.UNKNOWN);
});

await test('runner records decode metrics, deviceEnv, fingerprintId, failureCategory and never fabricates subjective fields', async () => {
  const runner = createBatchProbeRunner({
    items: [
      makeSyntheticItem(1, { fingerprintId: 'fp_pass_01' }),
      makeSyntheticItem(2, { fingerprintId: 'fp_auto_02' }),
      makeSyntheticItem(3, { fingerprintId: 'fp_dec_03' })
    ],
    probeSample: async (entry) => {
      if (entry.index === 0) {
        return {
          verdict: 'PASS_VIDEO',
          fingerprintId: 'fp_pass_01',
          videoWidth: 4320,
          videoHeight: 2160,
          rVFC: 12,
          currentTime: 1.25,
          readyState: 4,
          durationSec: 120,
          metadataLoaded: true,
          sustainedPlaySec: 1.25,
          seekRecovered: true,
          deviceEnv: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X)', os: 'iOS', osVersion: '18.1' }
        };
      }
      if (entry.index === 1) {
        throw Object.assign(new Error('NotAllowedError: user gesture required'), { name: 'NotAllowedError' });
      }
      return {
        verdict: 'FAIL',
        fingerprintId: 'fp_dec_03',
        errorCode: 'MEDIA_ERR_DECODE',
        videoWidth: 3840,
        videoHeight: 1920,
        rvfcFrameCount: 0,
        currentTimeSec: 0
      };
    }
  });

  const final = await runner.start();
  const [passRec, autoRec, decRec] = final.results;

  assert.equal(passRec.failureCategory, null);
  assert.equal(passRec.fingerprintId, 'fp_pass_01');
  assert.deepEqual(passRec.decode, {
    videoWidth: 4320,
    videoHeight: 2160,
    rVFC: 12,
    currentTime: 1.25,
    readyState: 4,
    durationSec: 120,
    metadataLoaded: true
  });
  assert.equal(passRec.sustainedPlaySec, 1.25);
  assert.equal(passRec.seekRecovered, true);
  assert.equal(passRec.deviceEnv.os, 'iOS');
  assert.equal(passRec.deviceEnv.osVersion, '18.1');

  assert.equal(autoRec.verdict, PROBE_OUTCOMES.FAIL);
  assert.equal(autoRec.failureCategory, FAILURE_CATEGORIES.AUTOPLAY_POLICY_BLOCKED);

  assert.equal(decRec.verdict, PROBE_OUTCOMES.FAIL);
  assert.equal(decRec.failureCategory, FAILURE_CATEGORIES.DECODE_ERROR);
  assert.equal(decRec.mediaErrorCode, 'MEDIA_ERR_DECODE');
  assert.equal(decRec.sustainedPlaySec, null);
  assert.equal(decRec.seekRecovered, null);

  for (const rec of final.results) {
    assert.equal('audioAccepted' in rec, false);
    assert.equal('comfortAccepted' in rec, false);
    assert.equal('subjectiveAudioOk' in rec, false);
    assert.equal('subjectiveComfortOk' in rec, false);
  }
});

await test('runner resumes from checkpoint on disk and skips already-completed samples', async () => {
  const tmpFile = path.join(os.tmpdir(), `batch-probe-resume-${Date.now()}.json`);
  const items = [makeSyntheticItem(1), makeSyntheticItem(2), makeSyntheticItem(3), makeSyntheticItem(4)];
  const manifest = buildBatchProbeManifest({ items, manifestId: 'resume_manifest_01' });

  const seed = {
    manifestId: manifest.manifestId,
    status: 'PAUSED',
    totalSamples: 4,
    completedSamples: 2,
    results: [
      { index: 0, id: items[0].id, category: items[0].category, verdict: 'PASS_VIDEO', passed: true, timedOut: false, failureCategory: null, errorCode: null },
      { index: 1, id: items[1].id, category: items[1].category, verdict: 'FAIL', passed: false, timedOut: false, failureCategory: 'TRANSPORT_ERROR', errorCode: 'HTTP_502' }
    ]
  };
  fs.writeFileSync(tmpFile, JSON.stringify(seed, null, 2), 'utf8');

  const executed = [];
  const runner = createBatchProbeRunner({
    manifest,
    persistPath: tmpFile,
    resumeFromCheckpoint: true,
    probeSample: async (entry) => {
      executed.push(entry.id);
      return { verdict: 'PASS_VIDEO' };
    }
  });

  const final = await runner.start();
  assert.deepEqual(executed, [items[2].id, items[3].id]);
  assert.equal(final.status, 'COMPLETED');
  assert.equal(final.results.length, 4);
  assert.equal(final.summary.passedCount, 3);
  assert.equal(final.summary.failedCount, 1);
  fs.rmSync(tmpFile, { force: true });
});

await test('buildPriorityProbeQueue orders 10 historical incomplete + 6 distinct 10-bit spec-group reps into 2 batches of 8', () => {
  const historical = Array.from({ length: 12 }, (_, i) =>
    makeSyntheticItem(i + 1, { id: `hist_${i + 1}`, fingerprintId: `fp_hist_${i + 1}` })
  );
  const tenBit = [
    ...Array.from({ length: 6 }, (_, i) =>
      makeSyntheticItem(100 + i, { id: `tenbit_g${i + 1}_a`, fingerprintId: `fp_10b_${i + 1}_a`, specGroup: `MAIN10_GROUP_${i + 1}` })
    ),
    makeSyntheticItem(200, { id: 'tenbit_g1_dup', fingerprintId: 'fp_10b_1_dup', specGroup: 'MAIN10_GROUP_1' }),
    makeSyntheticItem(201, { id: 'tenbit_g7_extra', fingerprintId: 'fp_10b_7_extra', specGroup: 'MAIN10_GROUP_7' })
  ];

  const plan = buildPriorityProbeQueue({ historicalIncomplete: historical, tenBitRepresentatives: tenBit });
  assert.equal(plan.historicalCount, 10);
  assert.equal(plan.tenBitRepCount, 6);
  assert.equal(plan.totalSelected, 16);
  assert.equal(plan.batches.length, 2);
  assert.equal(plan.batches[0].length, 8);
  assert.equal(plan.batches[1].length, 8);
  assert.ok(plan.queue.slice(0, 10).every((x) => x.priorityTier === 'HISTORICAL_INCOMPLETE'));
  assert.ok(plan.queue.slice(10, 16).every((x) => x.priorityTier === 'TENBIT_SPEC_GROUP_REP'));
  const groups = new Set(plan.queue.slice(10, 16).map((x) => x.specGroup));
  assert.equal(groups.size, 6);
  assert.equal(validateBatchProbeManifest(buildBatchProbeManifest({ items: plan.batches[0] })).valid, true);
  assert.equal(validateBatchProbeManifest(buildBatchProbeManifest({ items: plan.batches[1] })).valid, true);
});

function createMockVideoElement({ duration = 10, width = 3840, height = 1920, advanceTimeStep = 0.03, seekBehavior = 'ok', emitRvfcPostSeek = true } = {}) {
  const listeners = new Map();
  let rvfcCb = null;
  let rvfcSeq = 0;
  let currentTime = 0;
  let tickTimer = null;
  let seekedOnce = false;
  const el = {
    muted: false,
    playsInline: false,
    src: '',
    duration,
    readyState: 0,
    networkState: 1,
    videoWidth: 0,
    videoHeight: 0,
    error: null,
    get currentTime() { return currentTime; },
    set currentTime(val) {
      if (seekBehavior === 'wrong_landing') currentTime = 0.5;
      else currentTime = val;
      seekedOnce = true;
      setTimeout(() => {
        if (seekBehavior === 'timeout') return;
        for (const fn of listeners.get('seeked') || []) fn();
        if (emitRvfcPostSeek && rvfcCb) {
          const cb = rvfcCb; rvfcCb = null; cb(Date.now());
        }
      }, 15);
    },
    addEventListener(evt, fn) {
      if (!listeners.has(evt)) listeners.set(evt, []);
      listeners.get(evt).push(fn);
    },
    removeEventListener(evt, fn) {
      const arr = listeners.get(evt);
      if (arr) listeners.set(evt, arr.filter((x) => x !== fn));
    },
    requestVideoFrameCallback(cb) {
      rvfcCb = cb;
      rvfcSeq += 1;
      return rvfcSeq;
    },
    cancelVideoFrameCallback() { rvfcCb = null; },
    load() {},
    pause() { if (tickTimer) { clearInterval(tickTimer); tickTimer = null; } },
    removeAttribute() { el.src = ''; },
    play() {
      el.videoWidth = width;
      el.videoHeight = height;
      el.readyState = 4;
      setTimeout(() => {
        for (const fn of listeners.get('loadedmetadata') || []) fn();
      }, 10);
      tickTimer = setInterval(() => {
        currentTime += advanceTimeStep;
        if (rvfcCb && (!seekedOnce || emitRvfcPostSeek)) {
          const cb = rvfcCb; rvfcCb = null; cb(Date.now());
        }
      }, 15);
      return Promise.resolve();
    }
  };
  return el;
}

await test('probeSampleVideo distinguishes L1_PASS from L2_PASS and measures real sustainedPlaySec + seekRecovered', async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ status: 206, body: { cancel: async () => {} } });
  try {
    const l1Only = await probeSampleVideo(
      createMockVideoElement({ duration: 20 }),
      { sampleId: 's_l1_only', relPath: 'v1.mp4', timeoutMs: 2000 },
      { verifyL2: false }
    );
    assert.equal(l1Only.verdict, 'PASS_VIDEO');
    assert.equal(l1Only.l1Verdict, 'L1_PASS');
    assert.equal(l1Only.l2Verdict, 'L2_SKIPPED');
    assert.equal(l1Only.sustainedPlaySec, null);
    assert.equal(l1Only.seekRecovered, null);

    const l2Pass = await probeSampleVideo(
      createMockVideoElement({ duration: 20, advanceTimeStep: 0.04 }),
      { sampleId: 's_l2_pass', relPath: 'v2.mp4', timeoutMs: 2000 },
      { verifyL2: true, sustainedTargetSec: 0.08, seekTimeoutMs: 1000 }
    );
    assert.equal(l2Pass.verdict, 'PASS_VIDEO');
    assert.equal(l2Pass.l1Verdict, 'L1_PASS');
    assert.equal(l2Pass.l2Verdict, 'L2_PASS');
    assert.ok(l2Pass.sustainedPlaySec >= 0.08, `Expected sustainedPlaySec >= 0.08, got ${l2Pass.sustainedPlaySec}`);
    assert.equal(l2Pass.seekRecovered, true);
    assert.equal(l2Pass.seekTargetSec, 10);
    assert.ok(Math.abs(l2Pass.seekLandedSec - 10) < 0.2, `Expected seekLandedSec near 10, got ${l2Pass.seekLandedSec}`);
    assert.ok(l2Pass.postSeekRvfcDelta >= 1);

    const l2SeekFail = await probeSampleVideo(
      createMockVideoElement({ duration: 20, advanceTimeStep: 0.04, emitRvfcPostSeek: false }),
      { sampleId: 's_l2_seek_fail', relPath: 'v3.mp4', timeoutMs: 2000 },
      { verifyL2: true, sustainedTargetSec: 0.08, seekTimeoutMs: 250 }
    );
    assert.equal(l2SeekFail.verdict, 'PASS_VIDEO');
    assert.equal(l2SeekFail.l1Verdict, 'L1_PASS');
    assert.equal(l2SeekFail.l2Verdict, 'L2_FAIL');
    assert.equal(l2SeekFail.seekRecovered, false);
    assert.equal(l2SeekFail.postSeekRvfcDelta, 0);

    globalThis.fetch = async () => ({ status: 200, body: { cancel: async () => {} } });
    const non206 = await probeSampleVideo(
      createMockVideoElement(),
      { sampleId: 's_http200', relPath: 'v4.mp4', timeoutMs: 1000 }
    );
    assert.equal(non206.verdict, 'FAIL');
    assert.equal(non206.l1Verdict, 'L1_FAIL');
    assert.equal(non206.l2Verdict, 'L2_SKIPPED');
    assert.equal(non206.errorCode, 'HTTP_200_NOT_206');
  } finally {
    globalThis.fetch = origFetch;
  }
});

await test('createMultiBatchProbeSession auto-advances across 2x8 priority batches and persists L1/L2 fields', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'batch-probe-multi-'));
  try {
    const batch1 = Array.from({ length: 8 }, (_, i) => makeSyntheticItem(i + 1, { id: `p_b1_${i + 1}` }));
    const batch2 = Array.from({ length: 8 }, (_, i) => makeSyntheticItem(i + 9, { id: `p_b2_${i + 1}` }));
    const session = createMultiBatchProbeSession({
      batches: [batch1, batch2],
      manifestIdPrefix: 'prio_test',
      registryBaseDir: tmpDir,
      probeSample: async (entry) => ({
        verdict: 'PASS_VIDEO',
        l1Verdict: 'L1_PASS',
        l2Verdict: 'L2_PASS',
        sustainedPlaySec: 5.02,
        seekRecovered: true,
        seekTargetSec: 60,
        seekLandedSec: 60.1,
        postSeekRvfcDelta: 3,
        id: entry.id
      })
    });
    const done = await session.start();
    assert.equal(done.status, 'COMPLETED');
    assert.equal(done.totalBatches, 2);
    assert.equal(done.completedSamples, 16);
    assert.equal(done.results[0].l1Verdict, 'L1_PASS');
    assert.equal(done.results[0].l2Verdict, 'L2_PASS');
    assert.equal(done.results[0].sustainedPlaySec, 5.02);
    assert.equal(done.results[0].seekRecovered, true);
    assert.equal(done.results[0].seekTargetSec, 60);
    assert.equal(done.results[0].seekLandedSec, 60.1);
    assert.equal(done.results[0].postSeekRvfcDelta, 3);
    assert.equal(fs.existsSync(path.join(tmpDir, 'prio_test_b1_checkpoint.json')), true);
    assert.equal(fs.existsSync(path.join(tmpDir, 'prio_test_b2_checkpoint.json')), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test('buildPriorityPlanFromCache selects 10 incomplete + 6 distinct 10-bit reps into 2x8 sanitized batches', () => {
  const mediaRoot = 'G:\\Media\\VR\\Render';
  const factsCache = {};
  for (let i = 0; i < 12; i += 1) {
    const fp = `hist_fp_${String(i).padStart(2, '0')}`;
    factsCache[fp] = {
      fingerprint: { canonicalPath: `${mediaRoot}\\hist_${i}.mp4`, sizeBytes: 1000, mtimeMs: 1000 },
      video: { codecName: 'hevc', codecTag: 'hev1', profile: 'Main 10', bitDepth: 10, level: 150, width: 5400, height: 2700, rFps: '60/1', avgFps: '60/1' },
      videoCount: 1, audioCount: 1, subtitleCount: 0, chapterCount: 0, moovLocation: 'mdat_first', otherStreams: []
    };
  }
  const widths = [3840, 4096, 4320, 5120, 5760, 6144, 7680];
  widths.forEach((w, i) => {
    const fp = `t10_fp_${String(i).padStart(2, '0')}`;
    factsCache[fp] = {
      fingerprint: { canonicalPath: `${mediaRoot}\\t10_${i}.mp4`, sizeBytes: 2000, mtimeMs: 2000 },
      video: { codecName: 'hevc', codecTag: 'hev1', profile: 'Main 10', bitDepth: 10, level: 153, width: w, height: w / 2, rFps: '60/1', avgFps: '60/1' },
      videoCount: 1, audioCount: 1, subtitleCount: 0, chapterCount: 0, moovLocation: 'mdat_first', otherStreams: []
    };
  });
  const plan = buildPriorityPlanFromCache({ factsCache, mediaRoot });
  assert.equal(plan.scopedEntries, 19);
  const sanitized = sanitizePlanForOutput(plan);
  assert.ok(!JSON.stringify(sanitized).includes(mediaRoot), 'Sanitized output must not leak media root paths');
});

console.log(`All ${passed}/${total} batch-probe-manifest tests passed.`);
