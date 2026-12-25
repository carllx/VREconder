import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getMediaFingerprint } from './src/normalization/fingerprint.mjs';
import { importReadOnlyAdmissions } from './src/server/real-media-admission-importer.mjs';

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

function generateSyntheticH264Mp4(targetPath, color) {
  execFileSync(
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
}

function trustedHttpsRequest(port, { method = 'GET', reqPath, headers = {}, body = null, ca }) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const reqHeaders = { ...headers };
    if (payload !== null) {
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = https.request(
      { hostname: '127.0.0.1', port, path: reqPath, method, ca, rejectUnauthorized: true, headers: reqHeaders },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buffer = Buffer.concat(chunks);
          const text = buffer.toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch {}
          resolve({ status: res.statusCode, headers: res.headers, json, text, buffer });
        });
      }
    );
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function pairTrustedHttps(httpsPort, ca) {
  const createRes = await trustedHttpsRequest(httpsPort, { method: 'POST', reqPath: '/api/pairing/create', ca });
  assert.equal(createRes.status, 200);
  const exchangeRes = await trustedHttpsRequest(httpsPort, {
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
  assert.ok(typeof rawSetCookie === 'string');
  return { Cookie: rawSetCookie.split(';')[0] };
}

function runCliSync(args) {
  const out = execFileSync(process.execPath, [LAUNCHER_PATH, ...args], { encoding: 'utf8', timeout: 60000 });
  const match = out.match(/(\r?\n|^)\{[\s\S]*\}\s*$/);
  if (!match) throw new Error(`Expected JSON output from CLI, got:\n${out}`);
  return JSON.parse(match[0].trim());
}

async function waitForFile(filePath, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(filePath)) {
      const text = fs.readFileSync(filePath, 'utf8').trim();
      if (text.length > 0) {
        try { return JSON.parse(text); } catch {}
      }
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}

async function startCliDaemon(args, pilotDir) {
  const child = spawn(process.execPath, [LAUNCHER_PATH, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d.toString(); });
  const exitPromise = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
  const pidFile = path.join(pilotDir, 'pilot.pid.json');
  const race = await Promise.race([
    waitForFile(pidFile).then((rec) => ({ ok: true, rec })),
    exitPromise.then((code) => ({ ok: false, code }))
  ]);
  if (!race.ok) {
    throw new Error(`CLI exited prematurely with code ${race.code}: ${stderr}`);
  }
  return { child, pidRecord: race.rec, exitPromise };
}

console.log('Running Real-Media CLI Real-Start E2E Tests...\n');

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vreconder-cli-real-start-'));
const pilotDir = path.join(tempRoot, 'blank-pilot-dir');
const rootA = path.join(tempRoot, 'rootA');
const rootB = path.join(tempRoot, 'rootB');
const cacheDir = path.join(tempRoot, 'caches');
fs.mkdirSync(rootA, { recursive: true });
fs.mkdirSync(rootB, { recursive: true });
fs.mkdirSync(cacheDir, { recursive: true });

const admittedSpecs = [
  { dir: rootA, name: 'clip_a1.mp4', color: 'red' },
  { dir: rootA, name: 'clip_a2.mp4', color: 'green' },
  { dir: rootA, name: 'clip_a3.mp4', color: 'blue' },
  { dir: rootB, name: 'clip_b1.mp4', color: 'yellow' },
  { dir: rootB, name: 'clip_b2.mp4', color: 'cyan' }
];
const excludedPath = path.join(rootA, 'clip_a4_missing_dur.mp4');

const factsCache = {};
const registryLines = [];

for (const spec of admittedSpecs) {
  const filePath = path.join(spec.dir, spec.name);
  generateSyntheticH264Mp4(filePath, spec.color);
  const fp = getMediaFingerprint(filePath);
  assert.ok(fp, `Fingerprint failed for ${filePath}`);
  factsCache[fp.fingerprintId] = {
    fingerprint: { canonicalPath: fp.canonicalPath, size: fp.sizeBytes, mtimeMs: fp.mtimeMs, fingerprintId: fp.fingerprintId },
    videoCount: 1,
    audioCount: 1,
    chapterCount: 0,
    subtitleCount: 0,
    chapters: [],
    otherStreams: [],
    video: { codec: 'h264', codecTag: 'avc1', bitDepth: 8, durationSec: 5 },
    durationSec: 5
  };
  registryLines.push(JSON.stringify({
    fingerprintId: fp.fingerprintId,
    filePath: fp.canonicalPath,
    verdict: 'PASS'
  }));
}

generateSyntheticH264Mp4(excludedPath, 'magenta');
const excludedFp = getMediaFingerprint(excludedPath);
factsCache[excludedFp.fingerprintId] = {
  fingerprint: { canonicalPath: excludedFp.canonicalPath, size: excludedFp.sizeBytes, mtimeMs: excludedFp.mtimeMs, fingerprintId: excludedFp.fingerprintId },
  videoCount: 1,
  audioCount: 1,
  chapterCount: 0,
  subtitleCount: 0,
  chapters: [],
  otherStreams: [],
  video: { codec: 'h264', codecTag: 'avc1', bitDepth: 8 }
};

const admissionCachePath = path.join(cacheDir, 'media_health_facts_cache.json');
const healthRegistryPath = path.join(cacheDir, 'media_health_registry.jsonl');
fs.writeFileSync(admissionCachePath, JSON.stringify(factsCache, null, 2), 'utf8');
fs.writeFileSync(healthRegistryPath, `${registryLines.join('\n')}\n`, 'utf8');

let activeDaemon = null;

try {
  await test('1. Importer skips missing-duration entry and never fabricates allowed: true', async () => {
    const imported = importReadOnlyAdmissions({
      admissionCachePath,
      healthRegistryPath,
      allowedRoots: [rootA, rootB]
    });
    assert.equal(imported.diagnostics.importedCount, 5);
    assert.equal(imported.diagnostics.skippedMissingDuration.length, 1);
    assert.equal(imported.diagnostics.skippedUnadmitted.length, 0);
    const normExcluded = excludedPath.replace(/\\/g, '/');
    assert.equal(imported.admissionsByPath[normExcluded], undefined);
  });

  await test('2. Blank --pilot-dir CLI --start --real-media serves 5 files, 206 Range, and 403 on 6th file', async () => {
    assert.equal(fs.existsSync(pilotDir), false, 'pilotDir must start completely blank');
    activeDaemon = await startCliDaemon([
      '--start', '--real-media',
      '--pilot-dir', pilotDir,
      '--http-port', '0',
      '--https-port', '0',
      '--real-roots', `${rootA},${rootB}`,
      '--admission-cache', admissionCachePath,
      '--health-registry', healthRegistryPath,
      '--max-trial-items', '5',
      '--json'
    ], pilotDir);

    const { httpsPort } = activeDaemon.pidRecord;
    assert.ok(httpsPort > 0);
    const ca = fs.readFileSync(path.join(pilotDir, 'certs', 'ca.crt'), 'utf8');
    const authHeaders = await pairTrustedHttps(httpsPort, ca);

    const videosRes = await trustedHttpsRequest(httpsPort, { reqPath: '/api/videos', headers: authHeaders, ca });
    assert.equal(videosRes.status, 200);
    assert.equal(videosRes.json?.count, 5);
    assert.equal(videosRes.json?.videos?.length, 5);

    const targetVideo = videosRes.json.videos[0];
    const rangeRes = await trustedHttpsRequest(httpsPort, {
      reqPath: `/video?path=${encodeURIComponent(targetVideo.fullPath)}`,
      headers: { ...authHeaders, Range: 'bytes=0-1023' },
      ca
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.buffer.length, 1024);

    const denyRes = await trustedHttpsRequest(httpsPort, {
      reqPath: `/video?path=${encodeURIComponent(excludedPath)}`,
      headers: authHeaders,
      ca
    });
    assert.equal(denyRes.status, 403);
    assert.equal(denyRes.json?.error, 'REAL_MEDIA_WHITELIST_DENIED');
  });

  let clip1Id = null;
  let clip2Id = null;

  await test('3. Smart queue, favorites/dislikes, watch history, and CLI --stop/--start restart persistence', async () => {
    const ca = fs.readFileSync(path.join(pilotDir, 'certs', 'ca.crt'), 'utf8');
    const httpsPort1 = activeDaemon.pidRecord.httpsPort;
    const auth1 = await pairTrustedHttps(httpsPort1, ca);

    const qInit = await trustedHttpsRequest(httpsPort1, { reqPath: '/api/queue?mode=UNWATCHED_FIRST', headers: auth1, ca });
    assert.equal(qInit.status, 200);
    assert.equal(qInit.json?.queue?.frozenItems?.length, 5);
    clip1Id = qInit.json.queue.frozenItems[0].assetId;
    clip2Id = qInit.json.queue.frozenItems[1].assetId;

    const favRes = await trustedHttpsRequest(httpsPort1, {
      method: 'POST', reqPath: '/api/preferences', headers: auth1,
      body: { assetId: clip1Id, isFavorite: true }, ca
    });
    assert.equal(favRes.status, 200);
    assert.equal(favRes.json?.preference?.isFavorite, true);

    const conflictRes = await trustedHttpsRequest(httpsPort1, {
      method: 'POST', reqPath: '/api/preferences', headers: auth1,
      body: { assetId: clip1Id, isDisliked: true }, ca
    });
    assert.equal(conflictRes.status, 200);
    assert.equal(conflictRes.json?.preference?.hasConflict, true);

    const restoreRes = await trustedHttpsRequest(httpsPort1, {
      method: 'POST', reqPath: '/api/preferences', headers: auth1,
      body: { assetId: clip1Id, isDisliked: false }, ca
    });
    assert.equal(restoreRes.status, 200);
    assert.equal(restoreRes.json?.preference?.isFavorite, true);

    const openRes = await trustedHttpsRequest(httpsPort1, {
      method: 'POST', reqPath: '/api/watch-events', headers: auth1,
      body: { eventId: 'cli-open-1', assetId: clip2Id, sessionId: 'cli-sess-1', generation: 1, seq: 1, type: 'OPEN', durationSeconds: 5, timestamp: 1000 }, ca
    });
    assert.equal(openRes.status, 200);

    const tickRes = await trustedHttpsRequest(httpsPort1, {
      method: 'POST', reqPath: '/api/watch-events', headers: auth1,
      body: { eventId: 'cli-tick-1', assetId: clip2Id, sessionId: 'cli-sess-1', generation: 1, seq: 2, type: 'WATCH_TICK', activeDeltaMs: 12000, durationSeconds: 5, timestamp: 13000 }, ca
    });
    assert.equal(tickRes.status, 200);
    assert.equal(tickRes.json?.history?.historyStatus, 'PLAYED');
    assert.equal(tickRes.json?.history?.effectivePlayCount, 1);

    const stop1 = runCliSync(['--stop', '--pilot-dir', pilotDir]);
    await activeDaemon.exitPromise;
    activeDaemon = null;
    assert.equal(stop1.stopped, true);
    assert.equal(stop1.portReleased, true);

    activeDaemon = await startCliDaemon([
      '--start', '--real-media',
      '--pilot-dir', pilotDir,
      '--http-port', '0',
      '--https-port', '0',
      '--json'
    ], pilotDir);

    const httpsPort2 = activeDaemon.pidRecord.httpsPort;
    const auth2 = await pairTrustedHttps(httpsPort2, ca);

    const videosRes2 = await trustedHttpsRequest(httpsPort2, { reqPath: '/api/videos', headers: auth2, ca });
    assert.equal(videosRes2.status, 200);
    assert.equal(videosRes2.json?.count, 5);

    const prefsRes2 = await trustedHttpsRequest(httpsPort2, { reqPath: '/api/preferences', headers: auth2, ca });
    assert.equal(prefsRes2.status, 200);
    assert.equal(prefsRes2.json?.byAssetId?.[clip1Id]?.isFavorite, true);

    const qRes2 = await trustedHttpsRequest(httpsPort2, { reqPath: '/api/queue?mode=UNWATCHED_FIRST', headers: auth2, ca });
    assert.equal(qRes2.status, 200);
    const items2 = qRes2.json.queue.frozenItems;
    assert.equal(items2.length, 5);
    assert.equal(items2[items2.length - 1].assetId, clip2Id);
    assert.equal(items2[items2.length - 1].effectivePlayCount, 1);

    const stop2 = runCliSync(['--stop', '--pilot-dir', pilotDir]);
    await activeDaemon.exitPromise;
    activeDaemon = null;
    assert.equal(stop2.stopped, true);
    assert.equal(stop2.portReleased, true);
  });
} finally {
  if (activeDaemon) {
    try { runCliSync(['--stop', '--pilot-dir', pilotDir]); } catch {}
    if (!activeDaemon.child.killed) {
      try { activeDaemon.child.kill('SIGTERM'); } catch {}
    }
  }
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

console.log(`\nResults: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
