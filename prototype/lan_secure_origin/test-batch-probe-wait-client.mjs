import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMultiBatchProbeSession } from './src/server/batch-probe-runner.mjs';
import { startBatchProbeClient } from './src/controls/batch-probe-client.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vreconder-wait-test-'));

try {
  const makeBatch = (prefix) => Array.from({ length: 8 }, (_, i) => ({
    sampleId: `${prefix}_${i + 1}`,
    relPath: `${prefix}_${i + 1}.mp4`,
    streamUrl: `/video?id=${prefix}_${i + 1}`,
    timeoutMs: 120
  }));

  // --- Server-side session suite: wait gate, no double-timer, two-batch boundary, disconnect/reconnect, duplicate report ---
  const session = createMultiBatchProbeSession({
    batches: [makeBatch('b1'), makeBatch('b2').map((x) => ({ ...x, timeoutMs: 1200 }))],
    manifestIdPrefix: 'wait_test',
    registryBaseDir: tmpDir,
    defaultTimeoutMs: 120,
    waitForClientStart: true,
    startTimeoutOnClaim: true,
    clientDisconnectTimeoutMs: 250
  });

  // 1. No-client wait > 3x sample timeout stays WAITING_FOR_CLIENT (0/16)
  assert.equal(session.getState().status, 'WAITING_FOR_CLIENT');
  await sleep(400);
  assert.equal(session.getState().status, 'WAITING_FOR_CLIENT');
  assert.equal(session.getState().completedSamples, 0);
  console.log('  [PASS] 1. No-client wait > 3x timeout stays WAITING_FOR_CLIENT (0/16)');

  // 2. Unclaimed task does NOT time out (zero double-timer from runner)
  void session.startByClient();
  await sleep(30);
  assert.equal(session.getState().currentSample?.sampleId, 'b1_1');
  session.heartbeat();
  await sleep(180);
  session.heartbeat();
  assert.equal(session.getState().completedSamples, 0, 'Unclaimed task must NOT time out');
  console.log('  [PASS] 2. Unclaimed task does not time out (no double timer)');

  // 3. Single-sample decode failure continues + duplicate idempotent report accepted
  assert.equal(session.claimSample('b1_1').ok, true);
  assert.equal(session.submitReport('b1_1', { verdict: 'FAIL', l1Verdict: 'L1_FAIL', l2Verdict: 'L2_SKIPPED', failureCategory: 'DECODE_ERROR', errorCode: 'MEDIA_ERR_DECODE' }).ok, true);
  const dupRes = session.submitReport('b1_1', { verdict: 'FAIL' });
  assert.equal(dupRes.ok, true);
  assert.equal(dupRes.duplicate, true);
  for (let i = 2; i <= 8; i += 1) {
    const sid = `b1_${i}`;
    for (let w = 0; w < 20 && session.getState().currentSample?.sampleId !== sid; w += 1) await sleep(15);
    assert.equal(session.claimSample(sid).ok, true);
    assert.equal(session.submitReport(sid, { verdict: 'PASS_VIDEO', l1Verdict: 'L1_PASS', l2Verdict: 'L2_PASS', videoWidth: 4096, videoHeight: 2048, rvfcFrameCount: 10 }).ok, true);
  }
  for (let w = 0; w < 20 && session.getState().currentSample?.sampleId !== 'b2_1'; w += 1) await sleep(15);
  assert.equal(session.getState().completedSamples, 8);
  assert.equal(session.getState().currentBatchIndex, 1);
  assert.equal(session.getState().currentSample?.sampleId, 'b2_1');
  console.log('  [PASS] 3. Decode failure continues, duplicate report is idempotent, Batch 1->2 boundary passes');

  // 4. Disconnect auto-pauses & clears timer; reconnect completes all 16
  assert.equal(session.claimSample('b2_1').ok, true);
  await sleep(600);
  assert.equal(session.getState().status, 'PAUSED');
  assert.equal(session.getState().completedSamples, 8);
  session.startByClient();
  await sleep(30);
  assert.equal(session.getState().status, 'RUNNING');
  for (let i = 1; i <= 8; i += 1) {
    const sid = `b2_${i}`;
    for (let w = 0; w < 20 && session.getState().currentSample?.sampleId !== sid; w += 1) await sleep(15);
    assert.equal(session.claimSample(sid).ok, true);
    assert.equal(session.submitReport(sid, { verdict: 'PASS_VIDEO', l1Verdict: 'L1_PASS', l2Verdict: 'L2_PASS', videoWidth: 4096, videoHeight: 2048, rvfcFrameCount: 10 }).ok, true);
  }
  await sleep(50);
  assert.equal(session.getState().status, 'COMPLETED');
  assert.equal(session.getState().completedSamples, 16);
  console.log('  [PASS] 4. Disconnect auto-pauses and reconnect completes all 16/16');

  // --- Client-side suite: claim failure, report lost/retry, item #8 exception recovery ---
  const queue = [
    { sampleId: 'c_1', streamUrl: '/video?id=c_1', timeoutMs: 2000 },
    { sampleId: 'c_8', streamUrl: '/video?id=c_8', timeoutMs: 2000 },
    { sampleId: 'c_9', streamUrl: '/video?id=c_9', timeoutMs: 2000 }
  ];
  let idx = 0, claimAttempts = 0, reportAttempts = 0, probed = [], completed = [];
  const fakeFetch = async (url) => {
    if (url.startsWith('/api/batch-probe/state')) {
      return { ok: true, status: 200, json: async () => (idx < queue.length ? { status: 'RUNNING', currentSample: queue[idx] } : { status: 'COMPLETED', currentSample: null }) };
    }
    if (url === '/api/batch-probe/claim') {
      claimAttempts += 1;
      if (claimAttempts === 1) return { ok: false, status: 409, json: async () => ({ ok: false, error: 'TEMP_BUSY' }) };
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    if (url === '/api/batch-probe/report') {
      reportAttempts += 1;
      if (reportAttempts === 1) return { ok: false, status: 503, json: async () => ({ ok: false, error: 'TEMP_DOWN' }) };
      completed.push(queue[idx].sampleId);
      idx += 1;
      return { ok: true, status: 200, json: async () => ({ ok: true, verdict: 'PASS_VIDEO', passed: true }) };
    }
    throw new Error(`Unexpected url ${url}`);
  };
  const fakeProbe = async (_el, sample) => {
    probed.push(sample.sampleId);
    if (sample.sampleId === 'c_8') throw new Error('SYNTHETIC_ITEM_8_CRASH');
    return { sampleId: sample.sampleId, verdict: 'PASS_VIDEO', l1Verdict: 'L1_PASS', l2Verdict: 'L2_PASS', videoWidth: 4096, videoHeight: 2048, rvfcFrameCount: 5, currentTimeSec: 5.1, rangeStatus: 206, rangeOk: true };
  };

  const client = startBatchProbeClient({ videoEl: { pause() {}, removeAttribute() {}, load() {} }, pollIntervalMs: 30, fetchImpl: fakeFetch, probeImpl: fakeProbe });
  for (let w = 0; w < 60 && completed.length < 3; w += 1) await sleep(30);
  client.stop();

  assert.equal(claimAttempts >= 4, true, 'Claim failure must retry without probing');
  assert.deepEqual(probed, ['c_1', 'c_8', 'c_9'], 'Item must be probed once per sample even when report retries');
  assert.deepEqual(completed, ['c_1', 'c_8', 'c_9'], 'Lost report retries and item #8 exception must not stall queue');
  assert.equal(client.isProbing(), false, 'try/finally must clear probing flag');
  assert.equal(client.hasReported('c_1'), true);
  assert.equal(client.hasReported('c_8'), true);
  assert.equal(client.hasReported('c_9'), true);
  console.log('  [PASS] 5. Client claim failure, report retry, and item #8 exception recovery all pass');
  console.log('ALL 5/5 BATCH-PROBE RESILIENCE TESTS PASSED.');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
