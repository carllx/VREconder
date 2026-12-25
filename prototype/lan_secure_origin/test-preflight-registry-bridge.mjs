import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { getMediaFingerprint } from './src/normalization/fingerprint.mjs';
import { streamVideo } from './src/media/video-streamer.mjs';
import { DeviceProbeCache, hydrateDeviceProbeCacheFromRegistry } from './src/preflight/device-probe-cache.mjs';
import { checkPlaybackAdmission } from './src/server/preflight-router.mjs';

function makeSyntheticMp4(filePath) {
  const res = spawnSync(
    'ffmpeg',
    [
      '-y', '-v', 'error',
      '-f', 'lavfi', '-i', 'testsrc=duration=0.4:size=320x240:rate=30',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-an',
      filePath
    ],
    { encoding: 'utf8' }
  );
  assert.equal(res.status, 0, `ffmpeg failed: ${res.stderr}`);
  assert.ok(fs.existsSync(filePath), 'Synthetic MP4 should exist');
}

function writeJsonl(filePath, records) {
  const body = records.map(r => JSON.stringify(r)).join('\n') + '\n';
  fs.writeFileSync(filePath, body, 'utf8');
}

function requestRange206(server, relPath) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: addr.port,
        path: `/video?path=${encodeURIComponent(relPath)}`,
        method: 'GET',
        headers: { Range: 'bytes=0-1023' }
      },
      (res) => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            bodyLength: Buffer.concat(chunks).length
          });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

async function runTests() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vreconder-bridge-test-'));
  const mp4Path = path.join(tmpDir, 'synthetic-needs-probe.mp4');
  const registryPath = path.join(tmpDir, 'media_health_registry.jsonl');
  const cachePath = path.join(tmpDir, 'device_probe_cache.json');

  let server = null;
  try {
    makeSyntheticMp4(mp4Path);
    const initialFp = getMediaFingerprint(mp4Path);
    assert.ok(initialFp && initialFp.fingerprintId, 'Should compute initial fingerprint');

    // Baseline without registry evidence: video-only H.264 requires device probe -> allowed: false
    const emptyCache = new DeviceProbeCache(cachePath);
    const baseline = await checkPlaybackAdmission(mp4Path, { probeCache: emptyCache });
    assert.equal(baseline.allowed, false, 'Baseline without probe evidence should be denied');
    assert.equal(baseline.classification, 'NEEDS_DEVICE_PROBE');

    // Case 1: Valid PASS_VIDEO with matching fingerprintId -> allowed: true + /video Range 206
    writeJsonl(registryPath, [
      {
        fingerprintId: initialFp.fingerprintId,
        filePath: mp4Path,
        probeVerdict: 'PASS_VIDEO',
        finalHealthState: 'HEALTHY_DIRECT',
        deviceContext: { videoWidth: 320, videoHeight: 240, rvfcFrameCount: 3 },
        timestamp: '2026-09-10T08:00:00.000Z',
        compatibilityPolicyVersion: 'v1.0.0-safari-compat'
      }
    ]);

    const passCache = new DeviceProbeCache(cachePath);
    const passStats = hydrateDeviceProbeCacheFromRegistry({
      probeCache: passCache,
      factsCachePath: registryPath
    });
    assert.equal(passStats.imported, 1, 'Should import 1 valid PASS_VIDEO record');

    const admitted = await checkPlaybackAdmission(mp4Path, { probeCache: passCache });
    assert.equal(admitted.allowed, true, 'Valid PASS_VIDEO with matching fingerprint should be admitted');
    assert.equal(admitted.classification, 'READY_DIRECT');

    server = http.createServer((req, res) => {
      const urlObj = new URL(req.url, 'http://127.0.0.1');
      if (urlObj.pathname === '/video') {
        checkPlaybackAdmission(mp4Path, { probeCache: passCache }).then((admission) => {
          if (!admission.allowed) {
            res.writeHead(403, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(admission));
            return;
          }
          streamVideo(req, res, mp4Path);
        }).catch((err) => {
          res.writeHead(500);
          res.end(err.message);
        });
        return;
      }
      res.writeHead(404);
      res.end('Not found');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));

    const rangeRes = await requestRange206(server, path.basename(mp4Path));
    assert.equal(rangeRes.statusCode, 206, '/video Range request should return 206 Partial Content');
    assert.ok(rangeRes.headers['content-range'], 'Response must include Content-Range header');
    assert.ok(rangeRes.bodyLength > 0 && rangeRes.bodyLength <= 1024, 'Range body length should be 1..1024 bytes');

    // Case 2: Newer DEVICE_PROBE_FAILED overrides older PASS_VIDEO -> allowed: false
    writeJsonl(registryPath, [
      {
        fingerprintId: initialFp.fingerprintId,
        filePath: mp4Path,
        probeVerdict: 'PASS_VIDEO',
        finalHealthState: 'HEALTHY_DIRECT',
        deviceContext: { videoWidth: 320, videoHeight: 240, rvfcFrameCount: 3 },
        timestamp: '2026-09-10T08:00:00.000Z'
      },
      {
        fingerprintId: initialFp.fingerprintId,
        filePath: mp4Path,
        probeVerdict: 'TIMEOUT',
        finalHealthState: 'DEVICE_PROBE_FAILED',
        deviceContext: { videoWidth: 320, videoHeight: 240, rvfcFrameCount: 0 },
        timestamp: '2026-09-10T09:00:00.000Z'
      }
    ]);

    const overrideStats = hydrateDeviceProbeCacheFromRegistry({
      probeCache: passCache,
      factsCachePath: registryPath
    });
    assert.equal(overrideStats.imported, 0, 'Newer failure must not import older PASS_VIDEO');
    assert.equal(overrideStats.invalidated, 1, 'Newer failure must invalidate previously cached PASS_VIDEO');

    const deniedAfterFail = await checkPlaybackAdmission(mp4Path, { probeCache: passCache });
    assert.equal(deniedAfterFail.allowed, false, 'Newer DEVICE_PROBE_FAILED must deny admission');

    // Case 3: Modified/drifted file (changed size/mtime -> different fingerprintId) -> allowed: false
    writeJsonl(registryPath, [
      {
        fingerprintId: initialFp.fingerprintId,
        filePath: mp4Path,
        probeVerdict: 'PASS_VIDEO',
        finalHealthState: 'HEALTHY_DIRECT',
        deviceContext: { videoWidth: 320, videoHeight: 240, rvfcFrameCount: 3 },
        timestamp: '2026-09-10T08:00:00.000Z'
      }
    ]);
    hydrateDeviceProbeCacheFromRegistry({ probeCache: passCache, factsCachePath: registryPath });

    // Append bytes + bump mtime to simulate file drift
    fs.appendFileSync(mp4Path, Buffer.from('\0\0\0\0drift'));
    const futureSec = Math.floor(Date.now() / 1000) + 120;
    fs.utimesSync(mp4Path, futureSec, futureSec);

    const driftedFp = getMediaFingerprint(mp4Path);
    assert.notEqual(driftedFp.fingerprintId, initialFp.fingerprintId, 'Drifted file must have a new fingerprintId');

    const deniedDrifted = await checkPlaybackAdmission(mp4Path, { probeCache: passCache });
    assert.equal(deniedDrifted.allowed, false, 'Modified/drifted file must NOT reuse stale PASS_VIDEO evidence');

    console.log('✅ All preflight registry bridge tests passed!');
  } finally {
    if (server) {
      await new Promise(resolve => server.close(resolve));
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
