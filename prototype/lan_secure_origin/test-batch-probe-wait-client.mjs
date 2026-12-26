import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMultiBatchProbeSession } from './src/server/batch-probe-runner.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vreconder-wait-test-'));

try {
  const makeBatch = (prefix) => Array.from({ length: 8 }, (_, i) => ({
    sampleId: `${prefix}_${i + 1}`,
    relPath: `${prefix}_${i + 1}.mp4`,
    streamUrl: `/video?id=${prefix}_${i + 1}`,
    timeoutMs: 120
  }));

  const session = createMultiBatchProbeSession({
    batches: [makeBatch('b1'), makeBatch('b2')],
    manifestIdPrefix: 'wait_test',
    registryBaseDir: tmpDir,
    defaultTimeoutMs: 120,
    waitForClientStart: true,
    startTimeoutOnClaim: true,
    clientDisconnectTimeoutMs: 250
  });

  // 1. Wait > 3x sample timeout with NO client connected -> MUST stay WAITING_FOR_CLIENT, 0/16
  assert.equal(session.getState().status, 'WAITING_FOR_CLIENT');
  assert.equal(session.getState().completedSamples, 0);
  await sleep(400);
  assert.equal(session.getState().status, 'WAITING_FOR_CLIENT', 'Must remain WAITING_FOR_CLIENT indefinitely without client');
  assert.equal(session.getState().completedSamples, 0, 'No sample may time out before client clicks start');
  console.log('  [PASS] 1. No-client wait > 3x timeout stays WAITING_FOR_CLIENT (0/16)');

  // 2. Client clicks start -> RUNNING, batch 1 completes (1..8)
  void session.startByClient();
  await sleep(30);
  assert.equal(session.getState().status, 'RUNNING');
  assert.equal(session.getState().currentSample?.sampleId, 'b1_1');
  // Do NOT claim yet; wait > sample timeout to verify claim-started timer
  await sleep(180);
  session.heartbeat();
  assert.equal(session.getState().completedSamples, 0, 'Unclaimed sample must not time out');
  console.log('  [PASS] 2. Sample timeout does not tick until client claims task');

  for (let i = 1; i <= 8; i += 1) {
    const sid = `b1_${i}`;
    for (let w = 0; w < 20 && session.getState().currentSample?.sampleId !== sid; w += 1) await sleep(15);
    assert.equal(session.claimSample(sid).ok, true);
    assert.equal(session.submitReport(sid, { verdict: 'PASS_VIDEO', l1Verdict: 'L1_PASS', l2Verdict: 'L2_PASS', videoWidth: 4096, videoHeight: 2048, rvfcFrameCount: 10 }).ok, true);
  }
  for (let w = 0; w < 20 && session.getState().currentSample?.sampleId !== 'b2_1'; w += 1) await sleep(15);
  assert.equal(session.getState().completedSamples, 8);
  assert.equal(session.getState().currentBatchIndex, 1);
  assert.equal(session.getState().currentSample?.sampleId, 'b2_1');
  console.log('  [PASS] 3. Batch 1 (8/8) auto-advances cleanly to Batch 2 (b2_1)');

  // 3. Disconnect watchdog auto-pauses without dropping/timing out b2_1
  assert.equal(session.claimSample('b2_1').ok, true);
  await sleep(380); // > clientDisconnectTimeoutMs (250) and > sample timeout (120) -> paused before losing sample!
  assert.equal(session.getState().status, 'PAUSED', 'Disconnect must auto-pause session');
  assert.equal(session.getState().completedSamples, 8, 'Disconnect must not lose or fail sample');
  console.log('  [PASS] 4. Disconnect auto-pauses cleanly without losing/failing b2_1');

  // 4. Reconnect resumes & completes all 16 samples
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
  console.log('  [PASS] 5. Reconnect resumes and completes all 16/16 samples');
  console.log('ALL 5/5 WAITING_FOR_CLIENT & RECONNECT TESTS PASSED.');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
