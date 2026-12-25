import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_PILOT_HOST,
  buildLanPreviewConfig,
  getIsolatedPilotStatus,
  runPilotPreflight,
  startIsolatedPilot,
  stopIsolatedPilot
} from './pilot-launcher.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LAUNCHER_PATH = path.join(__dirname, 'pilot-launcher.mjs');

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

function makeTempPilotDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `vreconder-pilot-test-${label}-`));
}

function httpsRequestJson({ port, method = 'GET', reqPath, ca, headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const reqHeaders = { ...headers };
    if (payload !== null) {
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = https.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        ca,
        rejectUnauthorized: Boolean(ca),
        headers: reqHeaders
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => { raw += chunk; });
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(raw); } catch {}
          resolve({ status: res.statusCode, headers: res.headers, json, text: raw });
        });
      }
    );
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function httpsGetJson(port, reqPath) {
  return httpsRequestJson({ port, method: 'GET', reqPath });
}

function runCliSync(args) {
  const out = execFileSync(process.execPath, [LAUNCHER_PATH, ...args], {
    encoding: 'utf8',
    timeout: 90000
  });
  const match = out.match(/(\r?\n|^)\{[\s\S]*\}\s*$/);
  if (!match) {
    throw new Error(`Expected JSON output from CLI, got:\n${out}`);
  }
  return JSON.parse(match[0].trim());
}

async function waitForFile(filePath, timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      const text = fs.readFileSync(filePath, 'utf8').trim();
      if (text.length > 0) {
        try {
          return JSON.parse(text);
        } catch {}
      }
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

console.log('Running pilot-launcher.mjs tests...\n');

const fixtureCacheDir = makeTempPilotDir('fixture-cache');
function seedCachedFixtures(pilotDir) {
  const targetMediaDir = path.join(pilotDir, 'media');
  fs.mkdirSync(targetMediaDir, { recursive: true });
  for (const name of ['synth_a_warm_v2.mp4', 'synth_b_cool_v2.mp4']) {
    const src = path.join(fixtureCacheDir, name);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(targetMediaDir, name));
    }
  }
}

function probeVideoStream(filePath) {
  const out = execFileSync(
    'ffprobe',
    ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height,codec_name,duration', '-of', 'json', filePath],
    { encoding: 'utf8', timeout: 15000 }
  );
  return JSON.parse(out).streams?.[0] || null;
}

await test('runPilotPreflight prepares isolated certs, 1280x720 30s synthetic MP4s, cleans stale v1 files, and writes diagnostics', async () => {
  const pilotDir = makeTempPilotDir('preflight');
  try {
    const mediaDir = path.join(pilotDir, 'media');
    fs.mkdirSync(mediaDir, { recursive: true });
    fs.writeFileSync(path.join(mediaDir, 'synth_alpha.mp4'), 'stale-v1');
    fs.writeFileSync(path.join(mediaDir, 'synth_beta.mp4'), 'stale-v1');

    const preflight = await runPilotPreflight({
      pilotDir,
      httpPort: 0,
      httpsPort: 0
    });

    assert.equal(preflight.ok, true, `Expected preflight ok, got errors: ${preflight.errors.join(', ')}`);
    assert.equal(preflight.host, '127.0.0.1');
    assert.equal(preflight.pilotEnabled, true);
    assert.equal(preflight.checks.ports.ok, true);
    assert.equal(preflight.checks.ffmpeg.ok, true);
    assert.equal(preflight.checks.certs.ok, true);
    assert.equal(preflight.checks.storage.ok, true);
    assert.equal(preflight.checks.syntheticMedia.ok, true);

    assert.ok(fs.existsSync(path.join(pilotDir, 'certs', 'ca.crt')));
    assert.ok(fs.existsSync(path.join(pilotDir, 'certs', 'server.crt')));
    assert.ok(fs.existsSync(path.join(pilotDir, 'certs', 'server.key')));

    assert.equal(fs.existsSync(path.join(mediaDir, 'synth_alpha.mp4')), false, 'stale synth_alpha.mp4 should be removed');
    assert.equal(fs.existsSync(path.join(mediaDir, 'synth_beta.mp4')), false, 'stale synth_beta.mp4 should be removed');

    const warm = path.join(mediaDir, 'synth_a_warm_v2.mp4');
    const cool = path.join(mediaDir, 'synth_b_cool_v2.mp4');
    assert.ok(fs.existsSync(warm) && fs.statSync(warm).size > 0, 'synth_a_warm_v2.mp4 should exist and be non-empty');
    assert.ok(fs.existsSync(cool) && fs.statSync(cool).size > 0, 'synth_b_cool_v2.mp4 should exist and be non-empty');

    for (const filePath of [warm, cool]) {
      const stream = probeVideoStream(filePath);
      assert.equal(stream?.codec_name, 'h264');
      assert.equal(stream?.width, 1280);
      assert.equal(stream?.height, 720);
      assert.ok(Math.abs(Number(stream?.duration) - 30) < 0.5, `Expected 30s duration, got ${stream?.duration}`);
    }

    fs.copyFileSync(warm, path.join(fixtureCacheDir, 'synth_a_warm_v2.mp4'));
    fs.copyFileSync(cool, path.join(fixtureCacheDir, 'synth_b_cool_v2.mp4'));

    assert.ok(fs.existsSync(preflight.diagnosticsFile));
    const diag = JSON.parse(fs.readFileSync(preflight.diagnosticsFile, 'utf8'));
    assert.equal(diag.host, '127.0.0.1');
    assert.equal(diag.mode, 'pilot');
    assert.equal(diag.pilotEnabled, true);
    assert.equal(diag.checks.syntheticMedia.fixtures.length, 2);
    assert.deepEqual(
      diag.checks.syntheticMedia.fixtures.map((f) => f.name),
      ['synth_a_warm_v2.mp4', 'synth_b_cool_v2.mp4']
    );
  } finally {
    fs.rmSync(pilotDir, { recursive: true, force: true });
  }
});

await test('port-conflict detection catches occupied 127.0.0.1 port', async () => {
  const pilotDir = makeTempPilotDir('conflict');
  seedCachedFixtures(pilotDir);
  const blocker = net.createServer();
  try {
    await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
    const occupiedPort = blocker.address().port;

    const preflight = await runPilotPreflight({
      pilotDir,
      httpPort: occupiedPort,
      httpsPort: 0
    });

    assert.equal(preflight.ok, false);
    assert.equal(preflight.checks.ports.ok, false);
    assert.equal(preflight.checks.ports.http.available, false);
    assert.equal(preflight.checks.ports.http.port, occupiedPort);

    await assert.rejects(
      () => startIsolatedPilot({ pilotDir, httpPort: occupiedPort, httpsPort: 0 }),
      /preflight failed/i
    );
  } finally {
    await new Promise((resolve) => blocker.close(resolve));
    fs.rmSync(pilotDir, { recursive: true, force: true });
  }
});

await test('startIsolatedPilot starts on 127.0.0.1:0, serves /api/pilot/status, and stops cleanly', async () => {
  const pilotDir = makeTempPilotDir('programmatic');
  seedCachedFixtures(pilotDir);
  let started = null;
  try {
    started = await startIsolatedPilot({
      pilotDir,
      httpPort: 0,
      httpsPort: 0
    });

    assert.equal(started.host, '127.0.0.1');
    assert.ok(started.httpPort > 0);
    assert.ok(started.httpsPort > 0);
    assert.equal(started.pilotEnabled, true);
    assert.ok(fs.existsSync(started.pidFile));

    const status = await getIsolatedPilotStatus({ pilotDir });
    assert.equal(status.running, true);
    assert.equal(status.host, '127.0.0.1');
    assert.equal(status.endpointReachable, true);
    assert.deepEqual(status.pilotStatusEndpoint, { pilotEnabled: true });

    const apiStatus = await httpsGetJson(started.httpsPort, '/api/pilot/status');
    assert.equal(apiStatus.status, 200);
    assert.deepEqual(apiStatus.json, { pilotEnabled: true });

    const stopRes = await stopIsolatedPilot({ pilotDir });
    started = null;
    assert.equal(stopRes.stopped, true);
    assert.equal(stopRes.portReleased, true);
    assert.equal(fs.existsSync(path.join(pilotDir, 'pilot.pid.json')), false);

    const afterStop = await getIsolatedPilotStatus({ pilotDir });
    assert.equal(afterStop.running, false);
  } finally {
    if (started) await stopIsolatedPilot({ pilotDir }).catch(() => {});
    fs.rmSync(pilotDir, { recursive: true, force: true });
  }
});

await test('CLI --start, --status, and --stop manage external PID lifecycle and release ports', async () => {
  const pilotDir = makeTempPilotDir('cli-lifecycle');
  seedCachedFixtures(pilotDir);
  const child = spawn(
    process.execPath,
    [LAUNCHER_PATH, '--start', '--pilot-dir', pilotDir, '--http-port', '0', '--https-port', '0', '--json'],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  try {
    const pidRecord = await waitForFile(path.join(pilotDir, 'pilot.pid.json'));
    assert.equal(pidRecord.host, '127.0.0.1');
    assert.equal(pidRecord.pid, child.pid);
    assert.ok(pidRecord.httpsPort > 0);

    const status = runCliSync(['--status', '--pilot-dir', pilotDir]);
    assert.equal(status.running, true);
    assert.equal(status.host, '127.0.0.1');
    assert.equal(status.endpointReachable, true);
    assert.deepEqual(status.pilotStatusEndpoint, { pilotEnabled: true });

    const exitPromise = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
    const stopped = runCliSync(['--stop', '--pilot-dir', pilotDir]);
    await exitPromise;

    assert.equal(stopped.stopped, true);
    assert.equal(stopped.portReleased, true);
    assert.equal(fs.existsSync(path.join(pilotDir, 'pilot.pid.json')), false);
  } finally {
    if (!child.killed) {
      try { child.kill('SIGTERM'); } catch {}
    }
    fs.rmSync(pilotDir, { recursive: true, force: true });
  }
});

await test('--legacy fallback mode sets pilot.enabled = false', async () => {
  const pilotDir = makeTempPilotDir('legacy');
  seedCachedFixtures(pilotDir);
  let started = null;
  try {
    const cliDiag = runCliSync(['--prepare-only', '--legacy', '--pilot-dir', pilotDir, '--http-port', '0', '--https-port', '0']);
    assert.equal(cliDiag.mode, 'legacy');
    assert.equal(cliDiag.pilotEnabled, false);
    assert.equal(cliDiag.host, '127.0.0.1');

    started = await startIsolatedPilot({
      pilotDir,
      httpPort: 0,
      httpsPort: 0,
      legacy: true
    });
    assert.equal(started.legacy, true);
    assert.equal(started.pilotEnabled, false);

    const apiStatus = await httpsGetJson(started.httpsPort, '/api/pilot/status');
    assert.equal(apiStatus.status, 200);
    assert.deepEqual(apiStatus.json, { pilotEnabled: false });

    await stopIsolatedPilot({ pilotDir });
    started = null;
  } finally {
    if (started) await stopIsolatedPilot({ pilotDir }).catch(() => {});
    fs.rmSync(pilotDir, { recursive: true, force: true });
  }
});

await test('--lan-preview reports sanitized LAN config while keeping host === 127.0.0.1', async () => {
  const pilotDir = makeTempPilotDir('lan-preview');
  seedCachedFixtures(pilotDir);
  try {
    const preview = buildLanPreviewConfig({ httpPort: 8080, httpsPort: 8443 });
    assert.equal(preview.actualBoundHost, '127.0.0.1');
    assert.equal(preview.wouldBindHost, '0.0.0.0');
    assert.equal(preview.lanSocketsOpened, false);
    assert.equal(DEFAULT_PILOT_HOST, '127.0.0.1');

    const cliPreview = runCliSync(['--lan-preview', '--pilot-dir', pilotDir, '--http-port', '0', '--https-port', '0']);
    assert.equal(cliPreview.actualBoundHost, '127.0.0.1');
    assert.equal(cliPreview.wouldBindHost, '0.0.0.0');
    assert.equal(cliPreview.lanSocketsOpened, false);
    assert.equal(cliPreview.preflightOk, true);

    const diag = JSON.parse(fs.readFileSync(cliPreview.diagnosticsFile, 'utf8'));
    assert.equal(diag.host, '127.0.0.1');
    assert.equal(diag.lanPreview.actualBoundHost, '127.0.0.1');
  } finally {
    fs.rmSync(pilotDir, { recursive: true, force: true });
  }
});

await test('cold start populates smart queue with 2 synthetic scenes and stable assetIds across restarts', async () => {
  const pilotDir = makeTempPilotDir('cold-start-queue');
  seedCachedFixtures(pilotDir);
  let started = null;

  async function pairAndFetchQueue(httpsPort, ca) {
    const createRes = await httpsRequestJson({
      port: httpsPort,
      method: 'POST',
      reqPath: '/api/pairing/create',
      ca
    });
    assert.equal(createRes.status, 200);
    assert.ok(typeof createRes.json?.code === 'string' && createRes.json.code.length >= 8);

    const exchangeRes = await httpsRequestJson({
      port: httpsPort,
      method: 'POST',
      reqPath: '/api/pairing/exchange',
      ca,
      body: { code: createRes.json.code }
    });
    assert.equal(exchangeRes.status, 200);
    assert.equal(exchangeRes.json?.paired, true);

    const rawSetCookie = Array.isArray(exchangeRes.headers['set-cookie'])
      ? exchangeRes.headers['set-cookie'][0]
      : exchangeRes.headers['set-cookie'];
    assert.ok(typeof rawSetCookie === 'string', 'Expected Set-Cookie header');
    const sessionCookie = rawSetCookie.split(';')[0];

    const queueRes = await httpsRequestJson({
      port: httpsPort,
      method: 'GET',
      reqPath: '/api/queue',
      ca,
      headers: { Cookie: sessionCookie }
    });
    assert.equal(queueRes.status, 200);
    assert.equal(queueRes.json?.ok, true);
    assert.equal(queueRes.json?.counts?.inputScenes, 2);
    assert.equal(queueRes.json?.counts?.uniqueAssets, 2);
    assert.equal(queueRes.json?.queue?.diagnostics?.totalQueued, 2);
    assert.equal(queueRes.json?.queue?.frozenItems?.length, 2);

    const refreshRes = await httpsRequestJson({
      port: httpsPort,
      method: 'POST',
      reqPath: '/api/queue/refresh',
      ca,
      headers: { Cookie: sessionCookie },
      body: { mode: 'DEFAULT' }
    });
    assert.equal(refreshRes.status, 200);
    assert.equal(refreshRes.json?.refreshed, true);
    assert.equal(refreshRes.json?.counts?.inputScenes, 2);
    assert.equal(refreshRes.json?.counts?.uniqueAssets, 2);
    assert.equal(refreshRes.json?.queue?.diagnostics?.totalQueued, 2);
    assert.equal(refreshRes.json?.queue?.frozenItems?.length, 2);

    return refreshRes.json.queue.frozenItems.map((item) => item.assetId);
  }

  try {
    started = await startIsolatedPilot({
      pilotDir,
      httpPort: 0,
      httpsPort: 0
    });
    const ca = fs.readFileSync(path.join(pilotDir, 'certs', 'ca.crt'));
    const firstAssetIds = await pairAndFetchQueue(started.httpsPort, ca);

    await stopIsolatedPilot({ pilotDir });
    started = null;

    started = await startIsolatedPilot({
      pilotDir,
      httpPort: 0,
      httpsPort: 0
    });
    const secondAssetIds = await pairAndFetchQueue(started.httpsPort, ca);

    assert.deepEqual(secondAssetIds, firstAssetIds);
    assert.equal(new Set(firstAssetIds).size, 2);

    await stopIsolatedPilot({ pilotDir });
    started = null;
  } finally {
    if (started) await stopIsolatedPilot({ pilotDir }).catch(() => {});
    fs.rmSync(pilotDir, { recursive: true, force: true });
  }
});

console.log(`\nResults: ${passed} passed, ${failed} failed`);
fs.rmSync(fixtureCacheDir, { recursive: true, force: true });
if (failed > 0) {
  process.exit(1);
}
