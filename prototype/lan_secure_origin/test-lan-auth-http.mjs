// ============================================================
// Issue #29: LAN Auth Middleware & Isolated HTTP Integration Tests
// Tests real 127.0.0.1 ephemeral-port HTTP requests against
// createLanAuthService and createIsolatedTestServer.
// ============================================================

import assert from 'node:assert/strict';
import http from 'node:http';
import {
  createLanAuthService,
  createIsolatedTestServer
} from './src/server/lan-auth-middleware.mjs';
import { createPilotRouter } from './src/server/pilot-router.mjs';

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

function httpRequest(port, { method = 'GET', path = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const reqHeaders = { ...headers };
    if (payload !== null && !reqHeaders['Content-Type']) {
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        headers: reqHeaders
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const rawBuf = Buffer.concat(chunks);
          const text = rawBuf.toString('utf8');
          let json = null;
          if ((res.headers['content-type'] || '').includes('application/json')) {
            try {
              json = JSON.parse(text);
            } catch {
              json = null;
            }
          }
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text,
            buffer: rawBuf,
            json
          });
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

async function withServer(options, fn) {
  const server = createIsolatedTestServer(options);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    await fn(port);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

console.log('=== RUNNING ISSUE #29 LAN AUTH HTTP INTEGRATION TESTS ===\n');

const SYNTHETIC_CATALOG = [
  {
    name: 'clip-alpha.mp4',
    relPath: 'studio/clip-alpha.mp4',
    fullPath: 'C:\\SyntheticMedia\\VR\\studio\\clip-alpha.mp4',
    internalServiceUrl: 'http://127.0.0.1:9999/graphql',
    stashUrl: 'http://127.0.0.1:9999/graphql',
    stashApiKey: 'secret-stash-key-123',
    admitted: true,
    data: Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ')
  },
  {
    name: 'clip-blocked.mp4',
    relPath: 'studio/clip-blocked.mp4',
    fullPath: 'C:\\SyntheticMedia\\VR\\studio\\clip-blocked.mp4',
    admitted: false,
    denyReason: 'HEVC_MAIN10_UNSUPPORTED',
    data: Buffer.from('BLOCKED_DATA')
  }
];

await test('1. PC loopback admin can access /api/media-root, /api/pairing/create, /api/pairing/revoke', async () => {
  const authService = createLanAuthService();
  await withServer({ authService, mediaCatalog: SYNTHETIC_CATALOG }, async (port) => {
    const rootGet = await httpRequest(port, { path: '/api/media-root' });
    assert.equal(rootGet.status, 200);
    assert.equal(rootGet.json.videoCount, 2);

    const rootPost = await httpRequest(port, {
      method: 'POST',
      path: '/api/media-root',
      body: { root: 'D:\\SyntheticVR\\NewRoot' }
    });
    assert.equal(rootPost.status, 200);
    assert.equal(rootPost.json.root, 'D:\\SyntheticVR\\NewRoot');

    const pairCreate = await httpRequest(port, { method: 'POST', path: '/api/pairing/create' });
    assert.equal(pairCreate.status, 200);
    assert.ok(typeof pairCreate.json.code === 'string' && pairCreate.json.code.length >= 8);

    const revoke = await httpRequest(port, {
      method: 'POST',
      path: '/api/pairing/revoke',
      body: { all: true }
    });
    assert.equal(revoke.status, 200);
    assert.equal(revoke.json.revoked, true);
  });
});

await test('2. Pairing code expiration, single-use enforcement, and rate limiting', async () => {
  let now = 1_750_000_000_000;
  const authService = createLanAuthService({
    codeTtlMs: 30_000,
    maxFailedAttemptsPerIp: 3,
    nowFn: () => now
  });

  await withServer({ authService, mediaCatalog: SYNTHETIC_CATALOG }, async (port) => {
    const phoneHeaders = { 'x-test-remote-addr': '192.168.1.50' };

    // Create code 1 and exchange it once
    const c1 = await httpRequest(port, { method: 'POST', path: '/api/pairing/create' });
    assert.equal(c1.status, 200);

    const ex1 = await httpRequest(port, {
      method: 'POST',
      path: '/api/pairing/exchange',
      headers: phoneHeaders,
      body: { code: c1.json.code }
    });
    assert.equal(ex1.status, 200);
    assert.equal(ex1.json.paired, true);

    // Single-use: second exchange with same code fails with 401 PAIRING_CODE_USED
    const ex1Replay = await httpRequest(port, {
      method: 'POST',
      path: '/api/pairing/exchange',
      headers: phoneHeaders,
      body: { code: c1.json.code }
    });
    assert.equal(ex1Replay.status, 401);
    assert.equal(ex1Replay.json.error, 'PAIRING_CODE_USED');

    // Expiration: create code 2, advance clock past TTL
    const c2 = await httpRequest(port, { method: 'POST', path: '/api/pairing/create' });
    assert.equal(c2.status, 200);
    now += 31_000;
    const ex2Expired = await httpRequest(port, {
      method: 'POST',
      path: '/api/pairing/exchange',
      headers: { 'x-test-remote-addr': '192.168.1.51' },
      body: { code: c2.json.code }
    });
    assert.equal(ex2Expired.status, 401);
    assert.equal(ex2Expired.json.error, 'PAIRING_CODE_EXPIRED');

    // Rate limiting after 3 failed attempts from same IP
    const bruteHeaders = { 'x-test-remote-addr': '192.168.1.77' };
    for (let i = 0; i < 3; i++) {
      const bad = await httpRequest(port, {
        method: 'POST',
        path: '/api/pairing/exchange',
        headers: bruteHeaders,
        body: { code: 'WRONG-CODE' }
      });
      assert.equal(bad.status, 401);
      assert.equal(bad.json.error, 'PAIRING_CODE_INVALID');
    }
    const rateLimited = await httpRequest(port, {
      method: 'POST',
      path: '/api/pairing/exchange',
      headers: bruteHeaders,
      body: { code: 'WRONG-CODE' }
    });
    assert.equal(rateLimited.status, 429);
    assert.equal(rateLimited.json.error, 'PAIRING_RATE_LIMITED');
  });
});

await test('3. Session Set-Cookie attributes & immediate revocation on /api/pairing/revoke', async () => {
  const authService = createLanAuthService({ secureCookie: true });
  await withServer({ authService, mediaCatalog: SYNTHETIC_CATALOG }, async (port) => {
    const phoneIp = { 'x-test-remote-addr': '192.168.1.60' };
    const created = await httpRequest(port, { method: 'POST', path: '/api/pairing/create' });
    const exchanged = await httpRequest(port, {
      method: 'POST',
      path: '/api/pairing/exchange',
      headers: phoneIp,
      body: { code: created.json.code }
    });
    assert.equal(exchanged.status, 200);

    const rawSetCookie = Array.isArray(exchanged.headers['set-cookie'])
      ? exchanged.headers['set-cookie'][0]
      : exchanged.headers['set-cookie'];
    assert.ok(rawSetCookie.includes('HttpOnly'));
    assert.ok(rawSetCookie.includes('SameSite=Strict'));
    assert.ok(rawSetCookie.includes('Secure'));

    const cookie = extractSessionCookie(rawSetCookie);

    const beforeRevoke = await httpRequest(port, {
      path: '/api/videos',
      headers: { ...phoneIp, Cookie: cookie }
    });
    assert.equal(beforeRevoke.status, 200);

    const revoked = await httpRequest(port, {
      method: 'POST',
      path: '/api/pairing/revoke',
      body: { sessionId: exchanged.json.sessionId }
    });
    assert.equal(revoked.status, 200);
    assert.equal(revoked.json.revokedCount, 1);

    const afterRevoke = await httpRequest(port, {
      path: '/api/videos',
      headers: { ...phoneIp, Cookie: cookie }
    });
    assert.equal(afterRevoke.status, 401);
  });
});

await test('4. Unpaired device rejected with 401 on /api/videos, /video, /api/watch-events (even with spoofed X-Forwarded-For)', async () => {
  const authService = createLanAuthService();
  await withServer({ authService, mediaCatalog: SYNTHETIC_CATALOG }, async (port) => {
    const unpairedHeaders = {
      'x-test-remote-addr': '192.168.1.99',
      'x-forwarded-for': '127.0.0.1',
      host: '127.0.0.1:8443'
    };

    const rVideos = await httpRequest(port, { path: '/api/videos', headers: unpairedHeaders });
    assert.equal(rVideos.status, 401);

    const rStream = await httpRequest(port, { path: '/video', headers: unpairedHeaders });
    assert.equal(rStream.status, 401);

    const rWatch = await httpRequest(port, {
      method: 'POST',
      path: '/api/watch-events',
      headers: unpairedHeaders,
      body: { mediaId: 'clip-alpha.mp4', positionSec: 12 }
    });
    assert.equal(rWatch.status, 401);
  });
});

await test('5. Media vs admin separation & forced isCalibrated=false on /api/profiles/viewer', async () => {
  const authService = createLanAuthService();
  let savedViewerProfile = null;
  await withServer(
    {
      authService,
      mediaCatalog: SYNTHETIC_CATALOG,
      onViewerProfileWrite: (profile) => {
        savedViewerProfile = profile;
      }
    },
    async (port) => {
      const phoneIp = { 'x-test-remote-addr': '192.168.1.88' };
      const created = await httpRequest(port, { method: 'POST', path: '/api/pairing/create' });
      const exchanged = await httpRequest(port, {
        method: 'POST',
        path: '/api/pairing/exchange',
        headers: phoneIp,
        body: { code: created.json.code }
      });
      const cookie = extractSessionCookie(exchanged.headers['set-cookie']);
      const phoneAuthHeaders = { ...phoneIp, Cookie: cookie };

      const videos = await httpRequest(port, { path: '/api/videos', headers: phoneAuthHeaders });
      assert.equal(videos.status, 200);

      const mediaRootGet = await httpRequest(port, { path: '/api/media-root', headers: phoneAuthHeaders });
      assert.equal(mediaRootGet.status, 403);

      const mediaRootPost = await httpRequest(port, {
        method: 'POST',
        path: '/api/media-root',
        headers: phoneAuthHeaders,
        body: { root: 'C:\\Hack' }
      });
      assert.equal(mediaRootPost.status, 403);

      const pairCreateFromPhone = await httpRequest(port, {
        method: 'POST',
        path: '/api/pairing/create',
        headers: phoneAuthHeaders
      });
      assert.equal(pairCreateFromPhone.status, 403);

      const profileResp = await httpRequest(port, {
        method: 'POST',
        path: '/api/profiles/viewer',
        headers: phoneAuthHeaders,
        body: { viewerProfileId: 'viewer:iphone', ipdMm: 64, isCalibrated: true }
      });
      assert.equal(profileResp.status, 200);
      assert.equal(profileResp.json.profile.isCalibrated, false);
      assert.equal(savedViewerProfile.isCalibrated, false);
    }
  );
});

await test('6. Response sanitization strips internal URLs, host paths, and sensitive keys for paired phone', async () => {
  const authService = createLanAuthService();
  await withServer({ authService, mediaCatalog: SYNTHETIC_CATALOG }, async (port) => {
    const phoneIp = { 'x-test-remote-addr': '192.168.1.42' };
    const created = await httpRequest(port, { method: 'POST', path: '/api/pairing/create' });
    const exchanged = await httpRequest(port, {
      method: 'POST',
      path: '/api/pairing/exchange',
      headers: phoneIp,
      body: { code: created.json.code }
    });
    const cookie = extractSessionCookie(exchanged.headers['set-cookie']);

    const phoneResp = await httpRequest(port, {
      path: '/api/videos',
      headers: { ...phoneIp, Cookie: cookie }
    });
    assert.equal(phoneResp.status, 200);
    assert.equal(phoneResp.json.mediaRoot, '[REDACTED_PATH]');
    assert.equal(phoneResp.json.videos[0].fullPath, '[REDACTED_PATH]');
    assert.equal(phoneResp.json.videos[0].internalServiceUrl, '[REDACTED_URL]');
    assert.equal('stashUrl' in phoneResp.json.videos[0], false);
    assert.equal('stashApiKey' in phoneResp.json.videos[0], false);

    // PC loopback admin still sees unredacted catalog
    const pcResp = await httpRequest(port, { path: '/api/videos' });
    assert.equal(pcResp.status, 200);
    assert.equal(pcResp.json.mediaRoot, 'C:\\SyntheticMedia\\VR');
    assert.equal(pcResp.json.videos[0].stashApiKey, 'secret-stash-key-123');
  });
});

await test('7. Watch-event reporting returns 200 for paired phone and 401 for unpaired', async () => {
  const authService = createLanAuthService();
  const recordedEvents = [];
  await withServer(
    {
      authService,
      mediaCatalog: SYNTHETIC_CATALOG,
      onWatchEvent: (evt, auth) => recordedEvents.push({ evt, actorRole: auth.actorRole })
    },
    async (port) => {
      const phoneIp = { 'x-test-remote-addr': '192.168.1.45' };
      const unpaired = await httpRequest(port, {
        method: 'POST',
        path: '/api/watch-events',
        headers: phoneIp,
        body: { mediaId: 'clip-alpha.mp4', positionSec: 5 }
      });
      assert.equal(unpaired.status, 401);

      const created = await httpRequest(port, { method: 'POST', path: '/api/pairing/create' });
      const exchanged = await httpRequest(port, {
        method: 'POST',
        path: '/api/pairing/exchange',
        headers: phoneIp,
        body: { code: created.json.code }
      });
      const cookie = extractSessionCookie(exchanged.headers['set-cookie']);

      const paired = await httpRequest(port, {
        method: 'POST',
        path: '/api/watch-events',
        headers: { ...phoneIp, Cookie: cookie },
        body: { mediaId: 'clip-alpha.mp4', positionSec: 42 }
      });
      assert.equal(paired.status, 200);
      assert.equal(paired.json.recorded, true);
      assert.equal(recordedEvents.length, 1);
      assert.equal(recordedEvents[0].evt.positionSec, 42);
    }
  );
});

await test('8. Legacy route compatibility: /ca.crt allowed without pairing on HTTP, /video range & admission preserved', async () => {
  const authService = createLanAuthService();
  await withServer({ authService, mediaCatalog: SYNTHETIC_CATALOG }, async (port) => {
    const phoneIp = { 'x-test-remote-addr': '192.168.1.33' };

    // Unpaired phone on HTTP can fetch /ca.crt
    const caResp = await httpRequest(port, {
      path: '/ca.crt',
      headers: { ...phoneIp, 'x-test-transport': 'http' }
    });
    assert.equal(caResp.status, 200);
    assert.ok(caResp.text.includes('SYNTHETIC_TEST_CA'));

    // Unpaired phone on HTTP cannot fetch /api/videos (403 HTTP_NON_ONBOARDING_DENIED)
    const httpVideos = await httpRequest(port, {
      path: '/api/videos',
      headers: { ...phoneIp, 'x-test-transport': 'http' }
    });
    assert.equal(httpVideos.status, 403);

    // Pair phone over HTTPS, then test /video Range and admission gate
    const created = await httpRequest(port, { method: 'POST', path: '/api/pairing/create' });
    const exchanged = await httpRequest(port, {
      method: 'POST',
      path: '/api/pairing/exchange',
      headers: phoneIp,
      body: { code: created.json.code }
    });
    const cookie = extractSessionCookie(exchanged.headers['set-cookie']);
    const authHeaders = { ...phoneIp, Cookie: cookie };

    const rangeResp = await httpRequest(port, {
      path: '/video?path=studio/clip-alpha.mp4',
      headers: { ...authHeaders, Range: 'bytes=0-9' }
    });
    assert.equal(rangeResp.status, 206);
    assert.equal(rangeResp.headers['content-range'], 'bytes 0-9/36');
    assert.equal(rangeResp.text, '0123456789');

    const deniedResp = await httpRequest(port, {
      path: '/video?path=studio/clip-blocked.mp4',
      headers: authHeaders
    });
    assert.equal(deniedResp.status, 403);
    assert.equal(deniedResp.json.reason, 'HEVC_MAIN10_UNSUPPORTED');
  });
});

await test('9. GET /pair?code=... never auto-consumes code; explicit exchange enforces USED/EXPIRED/RATE_LIMITED', async () => {
  let now = 1_760_000_000_000;
  const authService = createLanAuthService({
    codeTtlMs: 10_000,
    maxFailedAttemptsPerIp: 2,
    nowFn: () => now
  });
  const router = createPilotRouter({
    enabled: true,
    enableTestHeaders: true,
    testTransport: 'https',
    authService,
    historyStore: { recordEvent: () => ({}), toVerifiedHistoryMap: () => ({}), close: () => {} }
  });
  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url, 'http://127.0.0.1');
    const handled = await router.handlePilotRoutes(req, res, urlObj.pathname, urlObj, true, process.cwd());
    if (!handled) {
      res.writeHead(404);
      res.end('Not Found');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const phoneIp = { 'x-test-remote-addr': '192.168.1.91', 'x-test-transport': 'https' };
    const created = await httpRequest(port, { method: 'POST', path: '/api/pairing/create' });
    assert.equal(created.status, 200);
    const code = created.json.code;

    // Repeated GET /pair?code=... (preview / refresh) must NOT consume the code
    for (let i = 0; i < 3; i++) {
      const page = await httpRequest(port, {
        path: `/pair?code=${encodeURIComponent(code)}`,
        headers: phoneIp
      });
      assert.equal(page.status, 200);
      assert.ok(page.text.includes('id="btnPair"'), 'Expected #btnPair button');
      assert.ok(page.text.includes('Confirm Pairing / 确认配对'), 'Expected Confirm Pairing button label');
      assert.equal(/if\s*\(\s*urlCode[\s\S]*?submitCode\s*\(/.test(page.text), false, 'Must not auto-submit on load');
    }

    // Explicit POST /api/pairing/exchange succeeds once
    const ex1 = await httpRequest(port, {
      method: 'POST',
      path: '/api/pairing/exchange',
      headers: phoneIp,
      body: { code }
    });
    assert.equal(ex1.status, 200);
    assert.equal(ex1.json.paired, true);

    // Second attempt returns PAIRING_CODE_USED
    const ex2 = await httpRequest(port, {
      method: 'POST',
      path: '/api/pairing/exchange',
      headers: phoneIp,
      body: { code }
    });
    assert.equal(ex2.status, 401);
    assert.equal(ex2.json.error, 'PAIRING_CODE_USED');
  } finally {
    router.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

console.log(`\n=== SUMMARY: ${passed} passed, ${failed} failed ===`);
if (failed > 0) {
  process.exitCode = 1;
}
