import assert from 'node:assert/strict';
import fs from 'node:fs';
import https from 'node:https';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PilotDiagnostics, createPilotDiagnostics, sanitizeDiagString, sanitizeFilename } from './src/telemetry/pilot-diagnostics.js';
import { createPilotDiagnosticsHandler } from './src/server/pilot-diagnostics-router.mjs';
import { createVreconderServer } from './server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function createMockTarget() {
  const listeners = new Map();
  return {
    addEventListener(type, fn, capture = false) {
      const k = `${type}:${Boolean(capture)}`;
      if (!listeners.has(k)) listeners.set(k, []);
      listeners.get(k).push(fn);
    },
    removeEventListener(type, fn, capture = false) {
      const arr = listeners.get(`${type}:${Boolean(capture)}`);
      if (arr) { const i = arr.indexOf(fn); if (i !== -1) arr.splice(i, 1); }
    },
    dispatch(type, eventObj, capture = false) {
      for (const fn of (listeners.get(`${type}:${Boolean(capture)}`) || [])) fn(eventObj);
    },
    listenerCount(type, capture = false) {
      return (listeners.get(`${type}:${Boolean(capture)}`) || []).length;
    }
  };
}

function requestJson({ port, isHttps = true, method = 'GET', reqPath = '/', body = null, headers = {} }) {
  return new Promise((resolve, reject) => {
    const rawBody = body !== null ? JSON.stringify(body) : null;
    const req = (isHttps ? https : http).request({
      hostname: '127.0.0.1', port, path: reqPath, method, rejectUnauthorized: false,
      headers: { ...(rawBody ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(rawBody) } : {}), ...headers }
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        try { resolve({ statusCode: res.statusCode, body: data ? JSON.parse(data) : null }); }
        catch (_e) { resolve({ statusCode: res.statusCode, body: data }); }
      });
    });
    req.on('error', reject);
    if (rawBody) req.write(rawBody);
    req.end();
  });
}

console.log('=== RUNNING PILOT DIAGNOSTICS TEST SUITE ===\n');

// 1. Sanitization unit tests
{
  const s1 = sanitizeDiagString('Failed https://192.168.1.50:18443/pair?code=SECRET123&token=ABC at C:\\Users\\alice\\secret\\file.js');
  assert.ok(!s1.includes('192.168.1.50') && !s1.includes('SECRET123') && !s1.includes('ABC') && !s1.includes('alice'));
  assert.strictEqual(sanitizeFilename('https://192.168.1.50:18443/src/main.js?v=20260824_v5&token=xyz#hash'), '/src/main.js');
  console.log('PASS 1: Sanitization strips origins, IPs, tokens/codes, and host paths');
}

// 2. Inactive when Pilot is disabled
{
  const win = createMockTarget(), doc = createMockTarget();
  const diag = createPilotDiagnostics({ enabled: false, windowObj: win, documentObj: doc });
  diag.install();
  assert.strictEqual(win.listenerCount('error', true), 0);
  assert.strictEqual(diag.record('window.error', { message: 'test' }), null);
  assert.strictEqual(await diag.flush(), false);
  console.log('PASS 2: PilotDiagnostics is strictly inert when enabled=false');
}

// 3. Active capture of all required diagnostic events + bounded buffer + fail-open fetch
{
  const win = createMockTarget(), doc = createMockTarget(), video = createMockTarget(), canvas = createMockTarget();
  doc.visibilityState = 'visible';
  video.error = { code: 4, message: 'MEDIA_ERR_SRC_NOT_SUPPORTED' };
  video.readyState = 0;
  video.networkState = 3;

  const sentBatches = [];
  win.fetch = async (url, opts) => {
    if (url === '/api/pilot/diagnostics') { sentBatches.push(JSON.parse(opts.body)); return { ok: true, status: 200 }; }
    if (url === '/api/watch-events') return { ok: false, status: 503 };
    return { ok: true, status: 200 };
  };

  const diag = new PilotDiagnostics({
    enabled: true, windowObj: win, documentObj: doc, videoElement: video, canvasElement: canvas,
    getStage: () => 'B', maxBufferSize: 4, flushDelayMs: 5000
  });
  diag.install();

  let prevented = false;
  win.dispatch('error', { message: 'Script error.', filename: '', lineno: 0, colno: 0, error: null, preventDefault() { prevented = true; } }, true);
  assert.strictEqual(prevented, false, 'Must never suppress/preventDefault errors');
  win.dispatch('error', { target: { tagName: 'SCRIPT', src: 'https://192.168.1.50:18443/src/main.js?v=1' } }, true);
  win.dispatch('unhandledrejection', { reason: new TypeError('Bad value at /Users/bob/app.js') });
  video.dispatch('error', {});
  canvas.dispatch('webglcontextlost', {});
  canvas.dispatch('webglcontextcreationerror', { statusMessage: 'GPU lost' });
  doc.visibilityState = 'hidden';
  doc.dispatch('visibilitychange', {});
  win.dispatch('pagehide', { persisted: false });

  const watchRes = await win.fetch('/api/watch-events', { method: 'POST' });
  assert.strictEqual(watchRes.status, 503);
  await diag.flush();

  const kinds = new Set(sentBatches.flatMap((b) => b.entries).map((e) => e.kind));
  for (const reqKind of ['window.error', 'resource.error', 'unhandledrejection', 'video.error', 'webgl.context', 'lifecycle', 'fetch.error']) {
    assert.ok(kinds.has(reqKind), `Captured ${reqKind}`);
  }
  for (let i = 0; i < 6; i++) diag.record('lifecycle', { message: `ev-${i}` });
  assert.strictEqual(diag.getBufferLength(), 4, 'Buffer must remain bounded at maxBufferSize');
  diag.destroy();
  console.log('PASS 3: Captures all required events, respects bounded buffer, never suppresses errors');
}

// 4. Router unit test: strict loopback GET & authService POST
{
  const handler = createPilotDiagnosticsHandler({ maxEntries: 3, quiet: true });
  const mockPilotRouter = {
    pilotEnabled: true,
    authService: { authorizeRequest: (rv) => rv.headers['x-test-paired'] === '1' ? { allowed: true } : { allowed: false, statusCode: 401, reason: 'UNPAIRED' } }
  };
  const makeRes = () => {
    const out = { statusCode: 0, body: null };
    return { writeHead(c) { out.statusCode = c; }, end(raw) { out.body = JSON.parse(raw); }, out };
  };
  const r1 = makeRes();
  await handler({ method: 'GET', socket: { remoteAddress: '192.168.1.99' }, headers: {} }, r1, '/api/pilot/diagnostics', true, mockPilotRouter);
  assert.strictEqual(r1.out.statusCode, 403);
  assert.strictEqual(r1.out.body.error, 'PC_LOOPBACK_ONLY');

  const r2 = makeRes();
  await handler({ method: 'POST', socket: { remoteAddress: '192.168.1.99' }, headers: {}, on() {} }, r2, '/api/pilot/diagnostics', true, mockPilotRouter);
  assert.strictEqual(r2.out.statusCode, 401);
  console.log('PASS 4: Router enforces strict loopback on GET and authService on POST');
}

// 5. Server integration tests: pilot OFF vs pilot ON
{
  const tempDir = fs.mkdtempSync(path.join(__dirname, 'test_pilot_diag_'));
  try {
    const srvOff = await createVreconderServer({
      disableHttp: true, httpsPort: 0, dataDir: tempDir, certsDir: path.join(tempDir, 'certs'),
      autoScan: false, disableHeartbeat: true, quiet: true, pilot: { enabled: false }
    });
    const offRes = await requestJson({ port: srvOff.httpsPort, method: 'GET', reqPath: '/api/pilot/diagnostics' });
    assert.strictEqual(offRes.statusCode, 404);
    await srvOff.close();

    const srvOn = await createVreconderServer({
      disableHttp: true, httpsPort: 0, dataDir: tempDir, certsDir: path.join(tempDir, 'certs'),
      autoScan: false, disableHeartbeat: true, quiet: true, pilot: { enabled: true }
    });
    const postRes = await requestJson({
      port: srvOn.httpsPort, method: 'POST', reqPath: '/api/pilot/diagnostics',
      body: { entries: [{ kind: 'window.error', message: 'Script error. from https://192.168.1.50:18443/?code=ABC', filename: '/src/main.js', lineno: 0, colno: 0, stage: 'A' }] }
    });
    assert.strictEqual(postRes.statusCode, 200);
    assert.strictEqual(postRes.body.accepted, 1);

    const getRes = await requestJson({ port: srvOn.httpsPort, method: 'GET', reqPath: '/api/pilot/diagnostics' });
    assert.strictEqual(getRes.statusCode, 200);
    assert.strictEqual(getRes.body.count, 1);
    assert.ok(!getRes.body.entries[0].message.includes('192.168.1.50') && !getRes.body.entries[0].message.includes('ABC'));
    await srvOn.close();
    console.log('PASS 5: Live server integration (pilot OFF=404, pilot ON=200 sanitized)');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

console.log('\nALL PILOT DIAGNOSTICS TESTS PASSED!');
