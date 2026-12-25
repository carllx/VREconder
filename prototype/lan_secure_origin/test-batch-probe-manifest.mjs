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
import { createBatchProbeRunner } from './src/server/batch-probe-runner.mjs';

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

console.log(`All ${passed}/${total} batch-probe-manifest tests passed.`);
