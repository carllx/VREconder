import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';

import { startIsolatedPilot, stopIsolatedPilot } from './pilot-launcher.mjs';

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  [PASS] ${name}`);
    passed++;
  } catch (err) {
    console.error(`  [FAIL] ${name}: ${err.stack || err.message}`);
    failed++;
  }
}

function generateSyntheticH264Mp4(targetPath, color = 'navy') {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const res = spawnSync(
    'ffmpeg',
    [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', `color=c=${color}:s=320x240:r=24:d=5`,
      '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-movflags', '+faststart', '-shortest',
      targetPath
    ],
    { encoding: 'utf8', timeout: 30000 }
  );
  if (res.status !== 0 || !fs.existsSync(targetPath)) {
    throw new Error(`ffmpeg failed for ${targetPath}: ${res.stderr || res.error?.message || 'unknown'}`);
  }
  const stat = fs.statSync(targetPath);
  return { path: targetPath, sizeBytes: stat.size, mtimeMs: stat.mtimeMs };
}

function trustedHttpsRequest(port, { method = 'GET', path: reqPath = '/', headers = {}, body = null, ca } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const reqHeaders = { ...headers };
    if (payload !== null && !reqHeaders['Content-Type']) {
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = https.request(
      { hostname: '127.0.0.1', port, path: reqPath, method, headers: reqHeaders, ca, rejectUnauthorized: true, agent: false },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buffer = Buffer.concat(chunks);
          const text = buffer.toString('utf8');
          let json = null;
          if ((res.headers['content-type'] || '').includes('application/json')) {
            try { json = JSON.parse(text); } catch { json = null; }
          }
          resolve({ status: res.statusCode, headers: res.headers, buffer, text, json });
        });
      }
    );
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function pairTrustedHttps(port, ca) {
  const createRes = await trustedHttpsRequest(port, { method: 'POST', path: '/api/pairing/create', ca });
  assert.equal(createRes.status, 200, `Pairing create failed: ${createRes.text}`);
  const code = createRes.json?.code;
  assert.ok(typeof code === 'string' && code.length >= 8, 'Expected pairing code');

  const exRes = await trustedHttpsRequest(port, {
    method: 'POST',
    path: '/api/pairing/exchange',
    body: { code },
    ca
  });
  assert.equal(exRes.status, 200, `Pairing exchange failed: ${exRes.text}`);
  assert.equal(exRes.json?.paired, true);

  const rawCookie = Array.isArray(exRes.headers['set-cookie']) ? exRes.headers['set-cookie'][0] : exRes.headers['set-cookie'];
  assert.ok(typeof rawCookie === 'string' && rawCookie.startsWith('vre_session='), 'Expected vre_session cookie');
  return { Cookie: rawCookie.split(';')[0] };
}

console.log('=== REAL-MEDIA LAUNCHER E2E ACCEPTANCE ===\n');

const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'vre-real-e2e-'));
const pilotDir = path.join(tmpBase, 'pilot');
const rootA = path.join(tmpBase, 'rootA');
const rootB = path.join(tmpBase, 'rootB');
fs.mkdirSync(path.join(pilotDir, 'media'), { recursive: true });
fs.mkdirSync(rootA, { recursive: true });
fs.mkdirSync(rootB, { recursive: true });

try {
  // 1 & 2: Two simulated real-media roots, 5 admitted MP4s + 1 unlisted_extra.mp4
  const admittedSpecs = [
    { filePath: path.join(rootA, 'clip_a1.mp4'), color: 'red' },
    { filePath: path.join(rootA, 'clip_a2.mp4'), color: 'green' },
    { filePath: path.join(rootA, 'clip_a3.mp4'), color: 'blue' },
    { filePath: path.join(rootB, 'clip_b1.mp4'), color: 'yellow' },
    { filePath: path.join(rootB, 'clip_b2.mp4'), color: 'cyan' }
  ];
  const existingAdmissionsByPath = {};
  const fiveFiles = admittedSpecs.map((spec) => {
    const info = generateSyntheticH264Mp4(spec.filePath, spec.color);
    existingAdmissionsByPath[info.path] = {
      allowed: true,
      alreadyAdmitted: true,
      sizeBytes: info.sizeBytes,
      mtimeMs: info.mtimeMs
    };
    return { path: info.path, duration: 5 };
  });
  generateSyntheticH264Mp4(path.join(rootA, 'unlisted_extra.mp4'), 'magenta');

  // 3: Start via normal startIsolatedPilot entry
  let handle = await startIsolatedPilot({
    pilotDir,
    host: '127.0.0.1',
    httpPort: 0,
    httpsPort: 0,
    realMedia: true,
    realRoots: [rootA, rootB],
    realFiles: fiveFiles,
    maxTrialItems: 5,
    existingAdmissionsByPath
  });

  const caPem = fs.readFileSync(path.join(pilotDir, 'certs', 'ca.crt'), 'utf8');
  let clip1Id = null;
  let clip2Id = null;

  try {
    // 4: Pair via real trusted HTTPS & verify whitelist + 206 Range + 403 denials
    const authHeaders = await pairTrustedHttps(handle.httpsPort, caPem);

    await test('4. Trusted HTTPS pairing, /api/videos=5, 206 Range=0-1023, and 403 whitelist denials', async () => {
      const videosRes = await trustedHttpsRequest(handle.httpsPort, {
        path: '/api/videos',
        headers: authHeaders,
        ca: caPem
      });
      assert.equal(videosRes.status, 200);
      assert.equal(videosRes.json?.count, 5);
      assert.equal(videosRes.json?.videos?.length, 5);

      const names = videosRes.json.videos.map((v) => v.name).sort();
      assert.deepEqual(names, ['clip_a1.mp4', 'clip_a2.mp4', 'clip_a3.mp4', 'clip_b1.mp4', 'clip_b2.mp4']);

      const targetVideo = videosRes.json.videos[0];
      const rangeRes = await trustedHttpsRequest(handle.httpsPort, {
        path: `/video?path=${encodeURIComponent(targetVideo.relPath)}`,
        headers: { ...authHeaders, Range: 'bytes=0-1023' },
        ca: caPem
      });
      assert.equal(rangeRes.status, 206, `Expected 206 Partial Content, got ${rangeRes.status}: ${rangeRes.text}`);
      assert.ok(typeof rangeRes.headers['content-range'] === 'string' && rangeRes.headers['content-range'].startsWith('bytes 0-1023/'));
      assert.equal(rangeRes.buffer.length, 1024);

      const admRes = await trustedHttpsRequest(handle.httpsPort, {
        path: `/api/playback-admission?path=${encodeURIComponent(targetVideo.relPath)}`,
        headers: authHeaders,
        ca: caPem
      });
      assert.equal(admRes.status, 200, `Expected 200 admission check, got ${admRes.status}: ${admRes.text}`);
      assert.equal(admRes.json?.allowed, true);

      for (const deniedPath of ['unlisted_extra.mp4', '../outside.mp4']) {
        const denyRes = await trustedHttpsRequest(handle.httpsPort, {
          path: `/video?path=${encodeURIComponent(deniedPath)}`,
          headers: authHeaders,
          ca: caPem
        });
        assert.equal(denyRes.status, 403, `Expected 403 for ${deniedPath}, got ${denyRes.status}`);
        assert.equal(denyRes.json?.error, 'REAL_MEDIA_WHITELIST_DENIED');
      }
    });

    // 5: Favorite, Favorite+Dislike conflict, and Dislike restore
    await test('5. Favorite, Favorite+Dislike conflict (favorite preserved), and Dislike restore', async () => {
      const qInit = await trustedHttpsRequest(handle.httpsPort, {
        path: '/api/queue?mode=UNWATCHED_FIRST',
        headers: authHeaders,
        ca: caPem
      });
      assert.equal(qInit.status, 200);
      assert.equal(qInit.json?.queue?.frozenItems?.length, 5);
      clip1Id = qInit.json.queue.frozenItems[0].assetId;
      clip2Id = qInit.json.queue.frozenItems[1].assetId;

      const favRes = await trustedHttpsRequest(handle.httpsPort, {
        method: 'POST',
        path: '/api/preferences',
        headers: authHeaders,
        body: { assetId: clip1Id, isFavorite: true },
        ca: caPem
      });
      assert.equal(favRes.status, 200);
      assert.equal(favRes.json?.preference?.isFavorite, true);

      const conflictRes = await trustedHttpsRequest(handle.httpsPort, {
        method: 'POST',
        path: '/api/preferences',
        headers: authHeaders,
        body: { assetId: clip1Id, isDisliked: true },
        ca: caPem
      });
      assert.equal(conflictRes.status, 200);
      assert.equal(conflictRes.json?.preference?.isFavorite, true);
      assert.equal(conflictRes.json?.preference?.isDisliked, true);
      assert.equal(conflictRes.json?.preference?.hasConflict, true);

      for (const mode of ['UNWATCHED_FIRST', 'FAVORITES_FIRST', 'FAVORITES_ONLY']) {
        const mRes = await trustedHttpsRequest(handle.httpsPort, {
          path: `/api/queue?mode=${mode}`,
          headers: authHeaders,
          ca: caPem
        });
        assert.equal(mRes.status, 200);
        const ids = mRes.json.queue.frozenItems.map((i) => i.assetId);
        assert.equal(ids.includes(clip1Id), false, `Conflicted clip 1 must be excluded from ${mode}`);
      }

      const restoreRes = await trustedHttpsRequest(handle.httpsPort, {
        method: 'POST',
        path: '/api/preferences',
        headers: authHeaders,
        body: { assetId: clip1Id, isDisliked: false },
        ca: caPem
      });
      assert.equal(restoreRes.status, 200);
      assert.equal(restoreRes.json?.preference?.isFavorite, true);
      assert.equal(restoreRes.json?.preference?.isDisliked, false);

      const favFirstRes = await trustedHttpsRequest(handle.httpsPort, {
        path: '/api/queue?mode=FAVORITES_FIRST',
        headers: authHeaders,
        ca: caPem
      });
      assert.equal(favFirstRes.status, 200);
      assert.equal(favFirstRes.json.queue.frozenItems[0].assetId, clip1Id, 'Restored favorite must be first in FAVORITES_FIRST');
    });

    // 6: Watch event past threshold + /api/queue/refresh moves unwatched ahead of watched clip 2
    await test('6. Watch event past threshold + /api/queue/refresh moves unwatched ahead of clip 2', async () => {
      const openRes = await trustedHttpsRequest(handle.httpsPort, {
        method: 'POST',
        path: '/api/watch-events',
        headers: authHeaders,
        body: {
          eventId: 'real-e2e-open-1',
          assetId: clip2Id,
          sessionId: 'real-e2e-sess-1',
          generation: 1,
          seq: 1,
          type: 'OPEN',
          durationSeconds: 10,
          timestamp: 1000
        },
        ca: caPem
      });
      assert.equal(openRes.status, 200);

      const tickRes = await trustedHttpsRequest(handle.httpsPort, {
        method: 'POST',
        path: '/api/watch-events',
        headers: authHeaders,
        body: {
          eventId: 'real-e2e-tick-1',
          assetId: clip2Id,
          sessionId: 'real-e2e-sess-1',
          generation: 1,
          seq: 2,
          type: 'WATCH_TICK',
          activeDeltaMs: 12000,
          durationSeconds: 10,
          timestamp: 13000
        },
        ca: caPem
      });
      assert.equal(tickRes.status, 200);
      assert.equal(tickRes.json?.history?.historyStatus, 'PLAYED');
      assert.equal(tickRes.json?.history?.effectivePlayCount, 1);

      const refreshRes = await trustedHttpsRequest(handle.httpsPort, {
        method: 'POST',
        path: '/api/queue/refresh',
        headers: authHeaders,
        body: { mode: 'UNWATCHED_FIRST' },
        ca: caPem
      });
      assert.equal(refreshRes.status, 200);
      assert.equal(refreshRes.json?.refreshed, true);
      const ids = refreshRes.json.queue.frozenItems.map((i) => i.assetId);
      assert.equal(ids.length, 5);
      assert.equal(ids[ids.length - 1], clip2Id, 'Watched clip 2 must move behind all unwatched clips');
    });

    // 7: Server restart WITHOUT re-passing realRoots/realFiles
    await test('7. Restart persistence (config, admissions, preferences, watch history survive)', async () => {
      const stopRes = await stopIsolatedPilot({ pilotDir });
      assert.equal(stopRes.portReleased, true);

      handle = await startIsolatedPilot({
        pilotDir,
        host: '127.0.0.1',
        httpPort: 0,
        httpsPort: 0,
        realMedia: true
      });
      const restartAuth = await pairTrustedHttps(handle.httpsPort, caPem);

      const cfgPath = path.join(pilotDir, 'storage', 'real_media', 'real_media_trial_config.json');
      assert.ok(fs.existsSync(cfgPath), 'real_media_trial_config.json must exist');

      const videosRes = await trustedHttpsRequest(handle.httpsPort, {
        path: '/api/videos',
        headers: restartAuth,
        ca: caPem
      });
      assert.equal(videosRes.status, 200);
      assert.equal(videosRes.json?.count, 5);

      const prefsRes = await trustedHttpsRequest(handle.httpsPort, {
        path: '/api/preferences',
        headers: restartAuth,
        ca: caPem
      });
      assert.equal(prefsRes.status, 200);
      assert.equal(prefsRes.json?.byAssetId?.[clip1Id]?.isFavorite, true);

      const qRes = await trustedHttpsRequest(handle.httpsPort, {
        path: '/api/queue?mode=UNWATCHED_FIRST',
        headers: restartAuth,
        ca: caPem
      });
      assert.equal(qRes.status, 200);
      const items = qRes.json.queue.frozenItems;
      assert.equal(items.length, 5);
      assert.equal(items[items.length - 1].assetId, clip2Id, 'Watched clip 2 history must survive restart');
      assert.equal(items[items.length - 1].effectivePlayCount, 1);
    });

    // 8: Switch back to synthetic mode -> 2 synthetic clips, isolated history, clean stop
    await test('8. Switch to synthetic mode (2 clips, isolated history) and clean stop', async () => {
      const stopReal = await stopIsolatedPilot({ pilotDir });
      assert.equal(stopReal.portReleased, true);

      handle = await startIsolatedPilot({
        pilotDir,
        host: '127.0.0.1',
        httpPort: 0,
        httpsPort: 0,
        realMedia: false
      });
      const synthAuth = await pairTrustedHttps(handle.httpsPort, caPem);

      const videosRes = await trustedHttpsRequest(handle.httpsPort, {
        path: '/api/videos',
        headers: synthAuth,
        ca: caPem
      });
      assert.equal(videosRes.status, 200);
      assert.equal(videosRes.json?.count, 2);
      assert.deepEqual(
        videosRes.json.videos.map((v) => v.name).sort(),
        ['synth_a_warm_v2.mp4', 'synth_b_cool_v2.mp4']
      );

      const qRes = await trustedHttpsRequest(handle.httpsPort, {
        path: '/api/queue?mode=UNWATCHED_FIRST',
        headers: synthAuth,
        ca: caPem
      });
      assert.equal(qRes.status, 200);
      const items = qRes.json.queue.frozenItems;
      assert.equal(items.length, 2);
      for (const item of items) {
        assert.ok(item.assetId.startsWith('stash:vreconder-pilot-trial:'), `Expected vreconder-pilot-trial namespace, got ${item.assetId}`);
        assert.equal(item.effectivePlayCount, 0, 'Synthetic mode must have 0 played items');
      }

      const stopSynth = await stopIsolatedPilot({ pilotDir });
      assert.equal(stopSynth.portReleased, true);
      handle = null;
    });
  } finally {
    if (handle) {
      await stopIsolatedPilot({ pilotDir }).catch(() => {});
    }
  }
} finally {
  fs.rmSync(tmpBase, { recursive: true, force: true });
}

console.log(`\n=== SUMMARY: ${passed} passed, ${failed} failed ===`);
if (failed > 0) process.exit(1);
