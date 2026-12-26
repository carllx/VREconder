/**
 * Real HTTP E2E test for Priority Batch-Probe call chain:
 *   startPriorityProbeServer -> createVreconderServer -> preflight-router.mjs
 *   -> batch-probe-runner.mjs (multi-batch auto-advance, L1/L2 field fidelity, checkpoint resume)
 *
 * Uses ephemeral loopback port (127.0.0.1:0), isolated temp storage, and synthetic 16-item plan.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildPriorityProbeQueue } from './src/server/batch-probe-runner.mjs';
import { startPriorityProbeServer } from './start-priority-probe.mjs';

const PROD_FILES_TO_GUARD = [
  'E:\\PROJECTS\\VREconder\\prototype\\lan_secure_origin\\media_health_registry.jsonl',
  'E:\\PROJECTS\\VREconder\\prototype\\lan_secure_origin\\media_health_facts_cache.json',
  'E:\\PROJECTS\\VREconder\\prototype\\lan_secure_origin\\device_probe_cache.json',
  'E:\\PROJECTS\\VREconder-wt-render\\prototype\\lan_secure_origin\\media_health_registry.jsonl',
  'E:\\PROJECTS\\VREconder-wt-render\\prototype\\lan_secure_origin\\device_probe_cache.json'
];

function snapshotFiles(paths) {
  return paths.map((p) => {
    if (!fs.existsSync(p)) return { path: p, exists: false };
    const st = fs.statSync(p);
    return { path: p, exists: true, size: st.size, mtimeMs: st.mtimeMs };
  });
}

function makeSyntheticPlan() {
  const historicalIncomplete = Array.from({ length: 10 }, (_, i) => ({
    id: `hist_syn_${i + 1}`,
    sampleId: `hist_syn_${i + 1}`,
    fingerprintId: `fp_hist_${String(i + 1).padStart(2, '0')}`,
    category: 'historical_evidence_incomplete',
    specGroup: 'HIST_MAIN_8BIT',
    relPath: `synthetic/hist_${i + 1}.mp4`,
    streamUrl: `/video?path=synthetic%2Fhist_${i + 1}.mp4`
  }));
  const tenBitRepresentatives = Array.from({ length: 6 }, (_, i) => ({
    id: `tenbit_syn_${i + 1}`,
    sampleId: `tenbit_syn_${i + 1}`,
    fingerprintId: `fp_10b_${String(i + 1).padStart(2, '0')}`,
    category: 'tenbit_main10_spec_group_rep',
    specGroup: `MAIN10_GROUP_${i + 1}`,
    relPath: `synthetic/tenbit_${i + 1}.mp4`,
    streamUrl: `/video?path=synthetic%2Ftenbit_${i + 1}.mp4`
  }));
  return buildPriorityProbeQueue({
    historicalIncomplete,
    tenBitRepresentatives,
    maxHistorical: 10,
    maxTenBitReps: 6,
    batchSize: 8
  });
}

function buildRichPayload(sample, globalIndex) {
  const isFail = globalIndex === 3;
  const isTimeout = globalIndex === 6;
  const deviceEnv = {
    userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) SyntheticE2E',
    platform: 'iPhone',
    os: 'iOS',
    osVersion: '18.2'
  };

  if (isFail) {
    return {
      sampleId: sample.sampleId,
      fingerprintId: sample.fingerprintId,
      verdict: 'FAIL',
      l1Verdict: 'L1_FAIL',
      l2Verdict: 'L2_SKIPPED',
      failureCategory: 'DECODE_ERROR',
      mediaErrorCode: 'MEDIA_ERR_DECODE',
      errorCode: 'MEDIA_ERR_DECODE',
      reason: 'Synthetic decode failure',
      rangeStatus: 206,
      rangeOk: true,
      metadataLoaded: true,
      readyState: 1,
      videoWidth: 4096,
      videoHeight: 2048,
      rvfcFrameCount: 0,
      currentTimeSec: 0,
      durationSec: 120,
      sustainedPlaySec: null,
      sustainedRvfcDelta: null,
      seekRecovered: null,
      seekTargetSec: null,
      seekLandedSec: null,
      postSeekRvfcDelta: null,
      deviceEnv
    };
  }

  if (isTimeout) {
    return {
      sampleId: sample.sampleId,
      fingerprintId: sample.fingerprintId,
      verdict: 'TIMEOUT',
      l1Verdict: 'UNKNOWN',
      l2Verdict: 'L2_SKIPPED',
      failureCategory: 'TIMEOUT',
      mediaErrorCode: null,
      errorCode: 'PROBE_TIMEOUT',
      reason: 'Synthetic L1 timeout',
      rangeStatus: 206,
      rangeOk: true,
      metadataLoaded: false,
      readyState: 0,
      videoWidth: 0,
      videoHeight: 0,
      rvfcFrameCount: 0,
      currentTimeSec: 0,
      durationSec: 0,
      sustainedPlaySec: null,
      sustainedRvfcDelta: null,
      seekRecovered: null,
      seekTargetSec: null,
      seekLandedSec: null,
      postSeekRvfcDelta: null,
      deviceEnv
    };
  }

  return {
    sampleId: sample.sampleId,
    fingerprintId: sample.fingerprintId,
    verdict: 'PASS_VIDEO',
    l1Verdict: 'L1_PASS',
    l2Verdict: globalIndex === 11 ? 'L2_FAIL' : 'L2_PASS',
    failureCategory: null,
    mediaErrorCode: null,
    errorCode: globalIndex === 11 ? 'L2_SEEK_FAIL' : null,
    reason: globalIndex === 11 ? 'Synthetic post-seek stall' : null,
    rangeStatus: 206,
    rangeOk: true,
    metadataLoaded: true,
    readyState: 4,
    videoWidth: 4096,
    videoHeight: 2048,
    rvfcFrameCount: 10 + globalIndex,
    currentTimeSec: Number((5.2 + globalIndex * 0.1).toFixed(3)),
    durationSec: 120,
    sustainedPlaySec: Number((5.0 + globalIndex * 0.05).toFixed(3)),
    sustainedRvfcDelta: 120 + globalIndex,
    seekRecovered: globalIndex !== 11,
    seekTargetSec: 60,
    seekLandedSec: globalIndex === 11 ? 12.5 : 60.1,
    postSeekRvfcDelta: globalIndex === 11 ? 0 : 8 + globalIndex,
    deviceEnv,
    decode: {
      videoWidth: 4096,
      videoHeight: 2048,
      rVFC: 10 + globalIndex,
      currentTime: Number((5.2 + globalIndex * 0.1).toFixed(3)),
      readyState: 4,
      durationSec: 120,
      metadataLoaded: true
    }
  };
}

async function fetchJson(url, options) {
  const res = await fetch(url, options);
  const body = await res.json();
  return { status: res.status, body };
}

async function waitForSampleOrComplete(baseUrl, prevSampleId, expectCompleted = false) {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const { status, body } = await fetchJson(`${baseUrl}/api/batch-probe/state`);
    assert.equal(status, 200);
    if (expectCompleted && body.status === 'COMPLETED') return body;
    if (!expectCompleted && body.status === 'RUNNING' && body.currentSample && body.currentSample.sampleId !== prevSampleId) {
      return body;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`Timed out waiting for next batch-probe state (prev=${prevSampleId}, expectCompleted=${expectCompleted})`);
}

async function run() {
  const beforeProd = snapshotFiles(PROD_FILES_TO_GUARD);
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vreconder-priority-e2e-'));
  const plan = makeSyntheticPlan();
  assert.equal(plan.totalSelected, 16);
  assert.equal(plan.batches.length, 2);
  assert.equal(plan.batches[0].length, 8);
  assert.equal(plan.batches[1].length, 8);

  const expectedBySampleId = new Map();
  let handle = null;

  try {
    handle = await startPriorityProbeServer({
      plan,
      host: '127.0.0.1',
      httpPort: 0,
      disableHttps: true,
      dataDir: tempDir,
      quiet: true,
      manifestIdPrefix: 'e2e_priority',
      resumeFromCheckpoint: true
    });
    let baseUrl = `http://127.0.0.1:${handle.srv.httpPort}`;

    // 1. Verify 16 items loaded over HTTP, starting at Batch 1 item 1
    let state = await waitForSampleOrComplete(baseUrl, null, false);
    assert.equal(state.totalSamples, 16, 'Server must expose 16 total items');
    assert.equal(state.totalBatches, 2, 'Server must expose 2 batches');
    assert.equal(state.currentBatchIndex, 0, 'Must start on Batch 1 (index 0)');
    assert.equal(state.completedSamples, 0);
    assert.equal(state.currentSample.sampleId, plan.batches[0][0].sampleId);

    // 2. Submit Batch 1 (8 reports with rich L1/L2 fields) -> verify auto-advance to Batch 2
    for (let i = 0; i < 8; i += 1) {
      const sample = state.currentSample;
      assert.equal(sample.sampleId, plan.batches[0][i].sampleId);
      const payload = buildRichPayload(sample, i);
      expectedBySampleId.set(sample.sampleId, payload);
      const rep = await fetchJson(`${baseUrl}/api/batch-probe/report`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      assert.equal(rep.status, 200, `Report ${i} failed: ${JSON.stringify(rep.body)}`);
      assert.equal(rep.body.ok, true);
      state = await waitForSampleOrComplete(baseUrl, sample.sampleId, false);
    }

    assert.equal(state.currentBatchIndex, 1, 'Must auto-advance to Batch 2 (index 1)');
    assert.equal(state.completedSamples, 8, 'Batch 1 completed count must be 8');
    assert.equal(state.currentSample.sampleId, plan.batches[1][0].sampleId);

    // 3. Submit first 3 items of Batch 2, then simulate restart & checkpoint resume
    for (let i = 8; i < 11; i += 1) {
      const sample = state.currentSample;
      const payload = buildRichPayload(sample, i);
      expectedBySampleId.set(sample.sampleId, payload);
      const rep = await fetchJson(`${baseUrl}/api/batch-probe/report`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      assert.equal(rep.status, 200);
      state = await waitForSampleOrComplete(baseUrl, sample.sampleId, false);
    }
    assert.equal(state.completedSamples, 11);
    assert.equal(state.currentSample.sampleId, plan.batches[1][3].sampleId);

    await handle.srv.close();
    handle = await startPriorityProbeServer({
      plan,
      host: '127.0.0.1',
      httpPort: 0,
      disableHttps: true,
      dataDir: tempDir,
      quiet: true,
      manifestIdPrefix: 'e2e_priority',
      resumeFromCheckpoint: true
    });
    baseUrl = `http://127.0.0.1:${handle.srv.httpPort}`;

    state = await waitForSampleOrComplete(baseUrl, null, false);
    assert.equal(state.totalSamples, 16);
    assert.equal(state.currentBatchIndex, 1, 'Must resume in Batch 2');
    assert.equal(state.completedSamples, 11, 'Must skip 11 checkpointed items on resume');
    assert.equal(state.currentSample.sampleId, plan.batches[1][3].sampleId, 'Must resume at Batch 2 item 4');

    // 4. Submit remaining 5 items of Batch 2 -> verify completion
    for (let i = 11; i < 16; i += 1) {
      const sample = state.currentSample;
      const payload = buildRichPayload(sample, i);
      expectedBySampleId.set(sample.sampleId, payload);
      const rep = await fetchJson(`${baseUrl}/api/batch-probe/report`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      assert.equal(rep.status, 200);
      state = await waitForSampleOrComplete(baseUrl, sample.sampleId, i === 15);
    }
    assert.equal(state.status, 'COMPLETED');
    assert.equal(state.completedSamples, 16);

    // 5. Verify isolated JSONL & checkpoint files contain ALL L1/L2 fields intact
    const cp1 = JSON.parse(fs.readFileSync(path.join(tempDir, 'e2e_priority_b1_checkpoint.json'), 'utf8'));
    const cp2 = JSON.parse(fs.readFileSync(path.join(tempDir, 'e2e_priority_b2_checkpoint.json'), 'utf8'));
    assert.equal(cp1.results.length, 8);
    assert.equal(cp2.results.length, 8);

    const cpAll = cp1.results.concat(cp2.results);
    for (const row of cpAll) {
      const exp = expectedBySampleId.get(row.id);
      assert.ok(exp, `Unexpected checkpoint row id: ${row.id}`);
      assert.equal(row.verdict, exp.verdict);
      assert.equal(row.fingerprintId, exp.fingerprintId);
      assert.equal(row.l1Verdict, exp.l1Verdict);
      assert.equal(row.l2Verdict, exp.l2Verdict);
      assert.equal(row.sustainedPlaySec, exp.sustainedPlaySec);
      assert.equal(row.sustainedRvfcDelta, exp.sustainedRvfcDelta);
      assert.equal(row.seekRecovered, exp.seekRecovered);
      assert.equal(row.seekTargetSec, exp.seekTargetSec);
      assert.equal(row.seekLandedSec, exp.seekLandedSec);
      assert.equal(row.postSeekRvfcDelta, exp.postSeekRvfcDelta);
      assert.equal(row.failureCategory, exp.failureCategory);
      assert.equal(row.mediaErrorCode, exp.mediaErrorCode);
      assert.deepEqual(row.deviceEnv, exp.deviceEnv);
      assert.equal(row.decode.rVFC, exp.rvfcFrameCount);
      assert.equal(row.decode.currentTime, exp.currentTimeSec);
    }

    const jsonlLines = fs.readFileSync(path.join(tempDir, 'media_health_registry.jsonl'), 'utf8')
      .trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(jsonlLines.length, 16, 'JSONL must record all 16 reports');
    for (const rec of jsonlLines) {
      const exp = expectedBySampleId.get(rec.neutralId);
      assert.ok(exp, `Unexpected JSONL neutralId: ${rec.neutralId}`);
      assert.equal(rec.fingerprintId, exp.fingerprintId);
      assert.equal(rec.probeVerdict, exp.verdict);
      const ctx = rec.deviceContext;
      assert.equal(ctx.l1Verdict, exp.l1Verdict);
      assert.equal(ctx.l2Verdict, exp.l2Verdict);
      assert.equal(ctx.sustainedPlaySec, exp.sustainedPlaySec);
      assert.equal(ctx.sustainedRvfcDelta, exp.sustainedRvfcDelta);
      assert.equal(ctx.seekRecovered, exp.seekRecovered);
      assert.equal(ctx.seekTargetSec, exp.seekTargetSec);
      assert.equal(ctx.seekLandedSec, exp.seekLandedSec);
      assert.equal(ctx.postSeekRvfcDelta, exp.postSeekRvfcDelta);
      assert.equal(ctx.failureCategory, exp.failureCategory);
      assert.equal(ctx.mediaErrorCode, exp.mediaErrorCode);
      assert.equal(ctx.currentTimeSec, exp.currentTimeSec);
      assert.deepEqual(ctx.deviceEnv, exp.deviceEnv);
    }

    // 6. Verify production registry/cache files were NOT touched
    const afterProd = snapshotFiles(PROD_FILES_TO_GUARD);
    assert.deepEqual(afterProd, beforeProd, 'Production cache/registry files must NOT be modified');

    console.log('PASS: priority-probe HTTP E2E verified (16 items, 2x8 auto-advance, restart resume at 11/16, all L1/L2 fields in checkpoints + JSONL, production files untouched).');
  } finally {
    if (handle?.srv) await handle.srv.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('FAIL: test-priority-probe-e2e:', err);
  process.exit(1);
});
