import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createVreconderServer } from './server.mjs';
import { clearAdmissionCache } from './src/server/preflight-router.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = path.join(__dirname, 'fixtures', 'stash-v0.32.1', 'final_findScenes.json');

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

function request(proto, port, { method = 'GET', path: reqPath = '/', headers = {}, body = null } = {}) {
  const client = proto === 'https' ? https : http;
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const reqHeaders = { ...headers };
    if (payload !== null && !reqHeaders['Content-Type']) {
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }

    const req = client.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers: reqHeaders,
        rejectUnauthorized: false
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const buffer = Buffer.concat(chunks);
          const text = buffer.toString('utf8');
          let json = null;
          if ((res.headers['content-type'] || '').includes('application/json')) {
            try {
              json = JSON.parse(text);
            } catch {
              json = null;
            }
          }
          resolve({ status: res.statusCode, headers: res.headers, text, buffer, json });
        });
      }
    );
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function extractSessionCookie(setCookieHeader) {
  const first = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
  assert.ok(typeof first === 'string' && first.includes('vre_session='), 'Expected vre_session Set-Cookie');
  return first.split(';')[0];
}

function createSyntheticMp4(targetPath) {
  execFileSync(
    'ffmpeg',
    [
      '-y',
      '-f', 'lavfi',
      '-i', 'color=c=black:s=64x64:d=0.2:r=24',
      '-f', 'lavfi',
      '-i', 'anullsrc=r=44100:cl=mono',
      '-c:v', 'libx264',
      '-pix_fmt', 'yuv420p',
      '-c:a', 'aac',
      '-shortest',
      '-movflags', '+faststart',
      targetPath
    ],
    { stdio: 'ignore' }
  );
}

function prepareTempEnv() {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vre-server-pilot-'));
  const mediaDir = path.join(rootDir, 'media');
  const dataDir = path.join(rootDir, 'data');
  const historyDir = path.join(rootDir, 'history');
  const certsDir = path.join(rootDir, 'certs');
  fs.mkdirSync(mediaDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(historyDir, { recursive: true });
  fs.mkdirSync(certsDir, { recursive: true });

  const existingCerts = path.join(__dirname, 'certs');
  if (fs.existsSync(path.join(existingCerts, 'ca.crt')) && fs.existsSync(path.join(existingCerts, 'server.crt'))) {
    for (const f of ['ca.crt', 'server.crt', 'server.key']) {
      const src = path.join(existingCerts, f);
      if (fs.existsSync(src)) fs.copyFileSync(src, path.join(certsDir, f));
    }
  }

  const mp4Path = path.join(mediaDir, 'synthetic-pilot-clip.mp4');
  createSyntheticMp4(mp4Path);

  return {
    rootDir,
    mediaDir,
    dataDir,
    historyDir,
    certsDir,
    mp4Path,
    cleanup() {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  };
}

console.log('=== SERVER PILOT INTEGRATION TESTS (127.0.0.1:0) ===\n');

const env = prepareTempEnv();
clearAdmissionCache();

try {
  await test('1. Pilot OFF (default): /api/pilot/status false, legacy /api/videos, /video Range 206, /controller.html work', async () => {
    const srv = await createVreconderServer({
      host: '127.0.0.1',
      httpPort: 0,
      httpsPort: 0,
      mediaRoot: env.mediaDir,
      dataDir: env.dataDir,
      certsDir: env.certsDir,
      disableHeartbeat: true,
      quiet: true
    });

    try {
      const statusRes = await request('https', srv.httpsPort, { path: '/api/pilot/status' });
      assert.equal(statusRes.status, 200);
      assert.deepEqual(statusRes.json, { pilotEnabled: false });

      const videosRes = await request('https', srv.httpsPort, { path: '/api/videos' });
      assert.equal(videosRes.status, 200);
      assert.equal(videosRes.json.count, 1);
      assert.equal(videosRes.json.videos[0].name, 'synthetic-pilot-clip.mp4');

      const rangeRes = await request('https', srv.httpsPort, {
        path: '/video?path=synthetic-pilot-clip.mp4',
        headers: { Range: 'bytes=0-63' }
      });
      assert.equal(rangeRes.status, 206);
      assert.equal(rangeRes.buffer.length, 64);

      const ctrlRes = await request('https', srv.httpsPort, { path: '/controller.html' });
      assert.equal(ctrlRes.status, 200);
      assert.ok(ctrlRes.text.includes('<html') || ctrlRes.text.includes('<!DOCTYPE'));

      // Non-loopback LAN requests must still be denied when Pilot is OFF (fail-closed LAN)
      const srvLanCheck = await createVreconderServer({
        host: '127.0.0.1',
        httpPort: 0,
        httpsPort: 0,
        mediaRoot: env.mediaDir,
        dataDir: env.dataDir,
        certsDir: env.certsDir,
        disableHeartbeat: true,
        quiet: true,
        pilot: { enabled: false, enableTestHeaders: true }
      });
      try {
        const lanHeaders = { 'x-test-remote-addr': '192.168.1.50' };
        for (const p of ['/api/videos', '/video?path=synthetic-pilot-clip.mp4', '/controller.html']) {
          const denied = await request('https', srvLanCheck.httpsPort, { path: p, headers: lanHeaders });
          assert.equal(denied.status, 403, `Expected 403 for LAN ${p} when Pilot OFF`);
          assert.equal(denied.json?.error, 'PILOT_DISABLED_LAN_DENIED');
        }
      } finally {
        await srvLanCheck.close();
      }
    } finally {
      await srv.close();
    }
  });

  await test('2. Pilot ON: pairing, auth enforcement, Range 206, 403 admin block, isCalibrated=false, watch-events -> queue, revocation', async () => {
    const stashFixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8'));
    const srv = await createVreconderServer({
      host: '127.0.0.1',
      httpPort: 0,
      httpsPort: 0,
      mediaRoot: env.mediaDir,
      dataDir: env.dataDir,
      certsDir: env.certsDir,
      disableHeartbeat: true,
      quiet: true,
      pilot: {
        enabled: true,
        enableTestHeaders: true,
        storageDir: env.historyDir,
        instanceId: 'stash-pilot-int',
        stashSnapshotProvider: () => stashFixture,
        rootAvailability: {
          root_a: { basePath: '<EXP_ROOT>\\media_root_a', accessible: true },
          root_b: { basePath: '<EXP_ROOT>\\media_root_b', accessible: true }
        }
      }
    });

    const phoneHeaders = { 'x-test-remote-addr': '192.168.1.50' };

    try {
      const statusRes = await request('https', srv.httpsPort, { path: '/api/pilot/status', headers: phoneHeaders });
      assert.equal(statusRes.status, 200);
      assert.deepEqual(statusRes.json, { pilotEnabled: true });

      // HTTP onboarding /ca.crt preserved; non-onboarding on HTTP denied 403
      const caRes = await request('http', srv.httpPort, { path: '/ca.crt', headers: phoneHeaders });
      assert.equal(caRes.status, 200);

      const httpApiRes = await request('http', srv.httpPort, { path: '/api/videos', headers: phoneHeaders });
      assert.equal(httpApiRes.status, 403);

      // Unpaired phone rejected 401
      const unpairedVideos = await request('https', srv.httpsPort, { path: '/api/videos', headers: phoneHeaders });
      assert.equal(unpairedVideos.status, 401);

      // PC loopback admin creates pairing code
      const pairCreate = await request('https', srv.httpsPort, { method: 'POST', path: '/api/pairing/create' });
      assert.equal(pairCreate.status, 200);
      assert.ok(typeof pairCreate.json.code === 'string' && pairCreate.json.code.length >= 8);

      // Phone exchanges pairing code
      const pairExchange = await request('https', srv.httpsPort, {
        method: 'POST',
        path: '/api/pairing/exchange',
        headers: phoneHeaders,
        body: { code: pairCreate.json.code }
      });
      assert.equal(pairExchange.status, 200);
      assert.equal(pairExchange.json.paired, true);
      const sessionCookie = extractSessionCookie(pairExchange.headers['set-cookie']);
      const pairedHeaders = { ...phoneHeaders, Cookie: sessionCookie };

      // Paired phone gets 200 on /api/videos (sanitized) and Range 206 on /video
      const pairedVideos = await request('https', srv.httpsPort, { path: '/api/videos', headers: pairedHeaders });
      assert.equal(pairedVideos.status, 200);
      assert.equal(pairedVideos.json.count, 1);
      assert.equal(pairedVideos.json.mediaRoot, '[REDACTED_PATH]');

      const pairedRange = await request('https', srv.httpsPort, {
        path: '/video?path=synthetic-pilot-clip.mp4',
        headers: { ...pairedHeaders, Range: 'bytes=0-63' }
      });
      assert.equal(pairedRange.status, 206);
      assert.equal(pairedRange.buffer.length, 64);

      // Paired phone gets 403 on /api/media-root
      const pairedRootGet = await request('https', srv.httpsPort, { path: '/api/media-root', headers: pairedHeaders });
      assert.equal(pairedRootGet.status, 403);

      // Paired phone profile write forces isCalibrated = false
      const profileWrite = await request('https', srv.httpsPort, {
        method: 'POST',
        path: '/api/profiles/viewer',
        headers: pairedHeaders,
        body: { viewerProfileId: 'viewer:phone-test', isCalibrated: true }
      });
      assert.equal(profileWrite.status, 200);
      assert.equal(profileWrite.json.profile.isCalibrated, false);

      // Paired phone posts watch-event -> reflected in /api/queue & /api/queue/refresh
      const watchEvent = await request('https', srv.httpsPort, {
        method: 'POST',
        path: '/api/watch-events',
        headers: pairedHeaders,
        body: {
          eventId: 'pilot-srv-ev-1',
          assetId: 'stash:stash-pilot-int:file:7',
          sessionId: 'sess-pilot-1',
          generation: 1,
          seq: 0,
          type: 'CONFIRM_ZERO',
          timestamp: 1700000000000
        }
      });
      assert.equal(watchEvent.status, 200);
      assert.equal(watchEvent.json.ok, true);
      assert.equal(watchEvent.json.accepted, true);

      const queueRes = await request('https', srv.httpsPort, { path: '/api/queue', headers: pairedHeaders });
      assert.equal(queueRes.status, 200);
      assert.equal(queueRes.json.ok, true);
      assert.ok(Array.isArray(queueRes.json.queue.frozenItems));
      const item7 = queueRes.json.queue.frozenItems.find((it) => it.assetId === 'stash:stash-pilot-int:file:7');
      assert.ok(item7, 'Expected file:7 in queue');
      assert.equal(item7.historyStatus, 'CONFIRMED_ZERO');

      const refreshRes = await request('https', srv.httpsPort, {
        method: 'POST',
        path: '/api/queue/refresh',
        headers: pairedHeaders,
        body: { mode: 'UNWATCHED_FIRST' }
      });
      assert.equal(refreshRes.status, 200);
      assert.equal(refreshRes.json.refreshed, true);

      // Revoke session -> 401 on subsequent request
      const revokeRes = await request('https', srv.httpsPort, {
        method: 'POST',
        path: '/api/pairing/revoke',
        body: { sessionId: pairExchange.json.sessionId }
      });
      assert.equal(revokeRes.status, 200);
      assert.equal(revokeRes.json.revoked, true);

      const afterRevoke = await request('https', srv.httpsPort, { path: '/api/videos', headers: pairedHeaders });
      assert.equal(afterRevoke.status, 401);
    } finally {
      await srv.close();
    }
  });
} finally {
  env.cleanup();
}

console.log(`\n=== SUMMARY: ${passed} passed, ${failed} failed ===`);
if (failed > 0) process.exit(1);
