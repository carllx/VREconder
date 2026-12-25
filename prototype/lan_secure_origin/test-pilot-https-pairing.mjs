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
const PHONE_HEADERS = { 'x-test-remote-addr': '192.168.1.50' };
const CLIP_NAME = 'synthetic-pilot-clip.mp4';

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

function createSyntheticMp4(targetPath) {
  execFileSync(
    'ffmpeg',
    [
      '-y',
      '-f', 'lavfi',
      '-i', 'testsrc=duration=0.8:size=128x128:rate=24',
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
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vre-pilot-https-'));
  const mediaDir = path.join(rootDir, 'media');
  const dataDir = path.join(rootDir, 'data');
  const storageDir = path.join(rootDir, 'storage');
  const certsDir = path.join(rootDir, 'certs');
  fs.mkdirSync(mediaDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(storageDir, { recursive: true });
  fs.mkdirSync(certsDir, { recursive: true });

  const existingCerts = path.join(__dirname, 'certs');
  if (fs.existsSync(path.join(existingCerts, 'ca.crt')) && fs.existsSync(path.join(existingCerts, 'server.crt'))) {
    for (const f of ['ca.crt', 'server.crt', 'server.key']) {
      const src = path.join(existingCerts, f);
      if (fs.existsSync(src)) fs.copyFileSync(src, path.join(certsDir, f));
    }
  }

  const mp4Path = path.join(mediaDir, CLIP_NAME);
  createSyntheticMp4(mp4Path);
  const mp4Size = fs.statSync(mp4Path).size;
  assert.ok(mp4Size > 1024, `Synthetic MP4 must be > 1024 bytes, got ${mp4Size}`);

  return {
    rootDir,
    mediaDir,
    dataDir,
    storageDir,
    certsDir,
    mp4Path,
    mp4Size,
    cleanup() {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  };
}

function makeServerOptions(env, stashFixture, nowFn = () => Date.now()) {
  return {
    host: '127.0.0.1',
    httpPort: 0,
    httpsPort: 0,
    certsDir: env.certsDir,
    dataDir: env.dataDir,
    mediaRoot: env.mediaDir,
    autoScan: true,
    disableHeartbeat: true,
    quiet: true,
    pilot: {
      enabled: true,
      enableTestHeaders: true,
      storageDir: env.storageDir,
      instanceId: 'pilot-https-test',
      authOptions: { codeTtlMs: 5000, nowFn },
      stashSnapshotProvider: () => stashFixture,
      rootAvailability: {
        root_a: { basePath: '<EXP_ROOT>\\media_root_a', accessible: true },
        root_b: { basePath: '<EXP_ROOT>\\media_root_b', accessible: true }
      }
    }
  };
}

async function pairDevice(httpsPort) {
  const createRes = await request('https', httpsPort, { method: 'POST', path: '/api/pairing/create' });
  assert.equal(createRes.status, 200);
  assert.ok(typeof createRes.json?.code === 'string' && createRes.json.code.length >= 8);

  const exchangeRes = await request('https', httpsPort, {
    method: 'POST',
    path: '/api/pairing/exchange',
    headers: PHONE_HEADERS,
    body: { code: createRes.json.code }
  });
  assert.equal(exchangeRes.status, 200);
  assert.equal(exchangeRes.json?.paired, true);

  const setCookie = Array.isArray(exchangeRes.headers['set-cookie'])
    ? exchangeRes.headers['set-cookie'][0]
    : exchangeRes.headers['set-cookie'];
  assert.ok(typeof setCookie === 'string', 'Expected Set-Cookie header');
  const cookiePair = setCookie.split(';')[0];
  return {
    code: createRes.json.code,
    sessionId: exchangeRes.json.sessionId,
    setCookie,
    cookiePair,
    pairedHeaders: { ...PHONE_HEADERS, Cookie: cookiePair }
  };
}

console.log('=== PILOT REAL HTTPS & PAIRING VERIFICATION ===\n');

const env = prepareTempEnv();
const stashFixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8'));
clearAdmissionCache();

try {
  let fakeNow = 1_700_000_000_000;
  let srv = await createVreconderServer(makeServerOptions(env, stashFixture, () => fakeNow));
  let activeSession = null;

  try {
    await test('1. Pairing code generation (loopback), single-use enforcement (401 on reuse), and TTL expiration', async () => {
      // Non-loopback unpaired device cannot create pairing codes (401)
      const nonLoopbackCreate = await request('https', srv.httpsPort, {
        method: 'POST',
        path: '/api/pairing/create',
        headers: PHONE_HEADERS
      });
      assert.equal(nonLoopbackCreate.status, 401);

      // Loopback creates code -> device exchanges once
      activeSession = await pairDevice(srv.httpsPort);

      // Reuse same code -> 401
      const reuseRes = await request('https', srv.httpsPort, {
        method: 'POST',
        path: '/api/pairing/exchange',
        headers: PHONE_HEADERS,
        body: { code: activeSession.code }
      });
      assert.equal(reuseRes.status, 401);
      assert.equal(reuseRes.json?.error, 'PAIRING_CODE_ALREADY_USED');

      // TTL expiration: create code, advance clock past codeTtlMs (5000ms), exchange -> 401
      const ttlCreate = await request('https', srv.httpsPort, { method: 'POST', path: '/api/pairing/create' });
      assert.equal(ttlCreate.status, 200);
      fakeNow += 6000;
      const expiredRes = await request('https', srv.httpsPort, {
        method: 'POST',
        path: '/api/pairing/exchange',
        headers: PHONE_HEADERS,
        body: { code: ttlCreate.json.code }
      });
      assert.equal(expiredRes.status, 401);
      assert.equal(expiredRes.json?.error, 'PAIRING_CODE_EXPIRED');
    });

    await test('2. HTTPS Set-Cookie attributes (vre_session=...; HttpOnly; SameSite=Strict; Secure)', async () => {
      const sc = activeSession.setCookie;
      assert.ok(sc.startsWith('vre_session='), `Expected vre_session= prefix, got: ${sc}`);
      assert.ok(/;\s*HttpOnly\b/i.test(sc), `Expected HttpOnly in Set-Cookie: ${sc}`);
      assert.ok(/;\s*SameSite=Strict\b/i.test(sc), `Expected SameSite=Strict in Set-Cookie: ${sc}`);
      assert.ok(/;\s*Secure\b/i.test(sc), `Expected Secure in Set-Cookie: ${sc}`);
    });

    await test('3. Paired media requests (/api/videos, /video?path=... Range bytes=0-1023 -> 206 + Content-Range)', async () => {
      const videosRes = await request('https', srv.httpsPort, {
        path: '/api/videos',
        headers: activeSession.pairedHeaders
      });
      assert.equal(videosRes.status, 200);
      assert.equal(videosRes.json?.count, 1);
      assert.equal(videosRes.json?.videos?.[0]?.name, CLIP_NAME);

      const rangeRes = await request('https', srv.httpsPort, {
        path: `/video?path=${encodeURIComponent(CLIP_NAME)}`,
        headers: { ...activeSession.pairedHeaders, Range: 'bytes=0-1023' }
      });
      assert.equal(rangeRes.status, 206);
      assert.equal(rangeRes.buffer.length, 1024);
      assert.equal(
        rangeRes.headers['content-range'],
        `bytes 0-1023/${env.mp4Size}`,
        `Unexpected Content-Range: ${rangeRes.headers['content-range']}`
      );
    });

    await test('4. Session revocation (POST /api/pairing/revoke -> subsequent paired request returns 401)', async () => {
      const revokeRes = await request('https', srv.httpsPort, {
        method: 'POST',
        path: '/api/pairing/revoke',
        body: { sessionId: activeSession.sessionId }
      });
      assert.equal(revokeRes.status, 200);
      assert.equal(revokeRes.json?.revoked, true);

      const afterRevokeVideos = await request('https', srv.httpsPort, {
        path: '/api/videos',
        headers: activeSession.pairedHeaders
      });
      assert.equal(afterRevokeVideos.status, 401);

      const afterRevokeRange = await request('https', srv.httpsPort, {
        path: `/video?path=${encodeURIComponent(CLIP_NAME)}`,
        headers: { ...activeSession.pairedHeaders, Range: 'bytes=0-1023' }
      });
      assert.equal(afterRevokeRange.status, 401);
    });

    await test('5. Unpaired device rejection (401 over HTTPS without cookie; 403 on HTTP non-onboarding)', async () => {
      const httpsEndpoints = [
        { method: 'GET', path: '/api/videos' },
        { method: 'GET', path: `/video?path=${encodeURIComponent(CLIP_NAME)}` },
        {
          method: 'POST',
          path: '/api/watch-events',
          body: {
            eventId: 'unpaired-ev-1',
            assetId: 'stash:pilot-https-test:file:7',
            sessionId: 'sess-unpaired',
            generation: 1,
            seq: 0,
            type: 'CONFIRM_ZERO',
            timestamp: fakeNow
          }
        },
        { method: 'GET', path: '/api/queue' }
      ];

      for (const ep of httpsEndpoints) {
        const res = await request('https', srv.httpsPort, { ...ep, headers: PHONE_HEADERS });
        assert.equal(res.status, 401, `Expected 401 for HTTPS ${ep.method} ${ep.path}, got ${res.status}`);
      }

      // HTTP onboarding /ca.crt allowed (200)
      const caRes = await request('http', srv.httpPort, { path: '/ca.crt', headers: PHONE_HEADERS });
      assert.equal(caRes.status, 200);

      // HTTP non-onboarding denied (403)
      for (const ep of httpsEndpoints) {
        const res = await request('http', srv.httpPort, { ...ep, headers: PHONE_HEADERS });
        assert.equal(res.status, 403, `Expected 403 for HTTP ${ep.method} ${ep.path}, got ${res.status}`);
      }
    });

    await test('6. Server restart -> prior in-memory session rejected (401), must re-pair, persisted watch history survives', async () => {
      // Pair a fresh session and record watch history before restart
      const preRestartSession = await pairDevice(srv.httpsPort);
      const evRes = await request('https', srv.httpsPort, {
        method: 'POST',
        path: '/api/watch-events',
        headers: preRestartSession.pairedHeaders,
        body: {
          eventId: 'persist-ev-1',
          assetId: 'stash:pilot-https-test:file:7',
          sessionId: 'sess-persist-1',
          generation: 1,
          seq: 0,
          type: 'CONFIRM_ZERO',
          timestamp: fakeNow
        }
      });
      assert.equal(evRes.status, 200);
      assert.equal(evRes.json?.accepted, true);

      const preQueue = await request('https', srv.httpsPort, {
        path: '/api/queue',
        headers: preRestartSession.pairedHeaders
      });
      assert.equal(preQueue.status, 200);
      const preItem7 = preQueue.json?.queue?.frozenItems?.find((it) => it.assetId === 'stash:pilot-https-test:file:7');
      assert.equal(preItem7?.historyStatus, 'CONFIRMED_ZERO');

      // Restart server on the same storageDir and certsDir
      await srv.close();
      srv = await createVreconderServer(makeServerOptions(env, stashFixture, () => fakeNow));

      // Prior in-memory session must be rejected (401)
      const staleVideos = await request('https', srv.httpsPort, {
        path: '/api/videos',
        headers: preRestartSession.pairedHeaders
      });
      assert.equal(staleVideos.status, 401);

      const staleQueue = await request('https', srv.httpsPort, {
        path: '/api/queue',
        headers: preRestartSession.pairedHeaders
      });
      assert.equal(staleQueue.status, 401);

      // Re-pair on restarted server -> persisted watch history survives
      const postRestartSession = await pairDevice(srv.httpsPort);
      const postQueue = await request('https', srv.httpsPort, {
        path: '/api/queue',
        headers: postRestartSession.pairedHeaders
      });
      assert.equal(postQueue.status, 200);
      const postItem7 = postQueue.json?.queue?.frozenItems?.find((it) => it.assetId === 'stash:pilot-https-test:file:7');
      assert.ok(postItem7, 'Expected file:7 in queue after restart');
      assert.equal(postItem7.historyStatus, 'CONFIRMED_ZERO');
    });
  } finally {
    await srv.close();
  }
} finally {
  env.cleanup();
}

console.log(`\n=== SUMMARY: ${passed} passed, ${failed} failed ===`);
if (failed > 0) process.exit(1);
