import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createVreconderServer } from './server.mjs';
import { startIsolatedPilot } from './pilot-launcher.mjs';
import { createControlledDirectoryManager } from './src/server/controlled-directory-router.mjs';
import { initControlledDirectoryBrowser, refreshControlledDirectoryBrowser } from './src/controls/controller-directory-browser.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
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
      { hostname: '127.0.0.1', port, path: reqPath, method, headers: reqHeaders, rejectUnauthorized: false },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          if ((res.headers['content-type'] || '').includes('application/json')) {
            try { json = JSON.parse(text); } catch { json = null; }
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function extractCookie(setCookieHeader) {
  const first = Array.isArray(setCookieHeader) ? setCookieHeader[0] : setCookieHeader;
  assert.ok(typeof first === 'string' && first.includes('vre_session='), 'Expected vre_session cookie');
  return first.split(';')[0];
}

function createTempEnv() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'vre-ctrl-dir-'));
  const rootA = path.join(base, 'auth_root_a');
  const rootB = path.join(base, 'auth_root_b');
  const siblingOutside = path.join(base, 'auth_root_a_outside');
  const missingSubdir = path.join(rootA, 'does_not_exist');
  const storageDir = path.join(base, 'storage');
  const dataDir = path.join(base, 'data');
  const certsDir = path.join(base, 'certs');

  for (const d of [rootA, rootB, siblingOutside, storageDir, dataDir, certsDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const existingCerts = path.join(__dirname, 'certs');
  for (const f of ['ca.crt', 'server.crt', 'server.key']) {
    const src = path.join(existingCerts, f);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(certsDir, f));
  }

  const aPlayable = path.join(rootA, '01-playable.mp4');
  const aPending = path.join(rootA, '02-unverified.mov');
  const aDrifted = path.join(rootA, '03-drifted.mp4');
  const aFailed = path.join(rootA, '04-failed.mkv');
  const aIgnoredTxt = path.join(rootA, 'notes.txt');
  const bClip = path.join(rootB, '05-rootb-clip.webm');

  fs.writeFileSync(aPlayable, 'playable-bytes');
  fs.writeFileSync(aPending, 'pending-bytes');
  fs.writeFileSync(aDrifted, 'drifted-bytes-modified');
  fs.writeFileSync(aFailed, 'failed-bytes');
  fs.writeFileSync(aIgnoredTxt, 'ignore-me');
  fs.writeFileSync(bClip, 'rootb-bytes');

  const playableStat = fs.statSync(aPlayable);
  const admissionsByPath = {
    [aPlayable]: { allowed: true, size: playableStat.size, mtimeMs: playableStat.mtimeMs, reason: 'EXACT_MATCH' },
    [aDrifted]: { allowed: true, size: 5, mtimeMs: 1000, reason: 'STALE_SIZE' }
  };
  const failedByPath = {
    [aFailed]: { failed: true, reason: 'DECODE_ERROR' }
  };

  return {
    base, rootA, rootB, siblingOutside, missingSubdir, storageDir, dataDir, certsDir,
    aPlayable, aPending, aDrifted, aFailed, bClip, admissionsByPath, failedByPath,
    cleanup() { fs.rmSync(base, { recursive: true, force: true }); }
  };
}

function createMockDom() {
  const byId = new Map();
  function makeEl(tag, id = '') {
    const listeners = new Map();
    const el = {
      tagName: String(tag).toUpperCase(),
      id,
      value: '',
      _textContent: '',
      _innerHTML: '',
      style: {},
      children: [],
      options: [],
      appendChild(child) { this.children.push(child); registerTree(child); return child; },
      append(...nodes) { for (const n of nodes) this.appendChild(n); },
      addEventListener(evt, fn) {
        if (!listeners.has(evt)) listeners.set(evt, []);
        listeners.get(evt).push(fn);
      },
      dispatchEvent(evt, payload = {}) {
        for (const fn of listeners.get(evt) || []) fn({ target: el, ...payload });
      },
      click() { this.dispatchEvent('click'); }
    };
    Object.defineProperty(el, 'textContent', {
      get() { return el._textContent; },
      set(v) {
        el._textContent = String(v);
        if (el._textContent === '') el.children.length = 0;
      }
    });
    Object.defineProperty(el, 'innerHTML', {
      get() { return el._innerHTML; },
      set(v) {
        el._innerHTML = String(v);
        const idMatches = el._innerHTML.matchAll(/id="([^"]+)"/g);
        for (const m of idMatches) {
          if (!byId.has(m[1])) byId.set(m[1], makeEl('div', m[1]));
        }
      }
    });
    if (id) byId.set(id, el);
    return el;
  }
  function registerTree(node) {
    if (node && node.id) byId.set(node.id, node);
    for (const c of node?.children || []) registerTree(c);
  }
  const body = makeEl('div', 'pilotControlsBody');
  return {
    byId,
    document: {
      activeElement: null,
      getElementById: (id) => byId.get(id) || null,
      createElement: (tag) => makeEl(tag)
    }
  };
}

console.log('=== CONTROLLED DIRECTORY BROWSER TESTS (127.0.0.1:0) ===\n');
const env = createTempEnv();

try {
  await test('1. Manager classification, filtering, containment, and persistence across restart', async () => {
    let changedTo = null;
    const mgr1 = createControlledDirectoryManager({
      storageDir: env.storageDir,
      authorizedRoots: [env.rootA, env.rootB],
      initialActiveRoot: env.rootA,
      admissionsByPath: env.admissionsByPath,
      failedByPath: env.failedByPath,
      onActiveRootChanged: (r) => { changedTo = r; }
    });

    const allState = mgr1.listDirectoryMedia({ statusFilter: 'ALL' });
    assert.equal(allState.activeRoot, path.resolve(env.rootA));
    assert.deepEqual(allState.counts, { total: 4, playable: 1, pendingVerify: 2, failed: 1 });
    assert.equal(allState.items.length, 4);

    // Never auto-admit unverified or drifted files
    const pending = mgr1.listDirectoryMedia({ statusFilter: 'PENDING_VERIFY' });
    assert.equal(pending.items.length, 2);
    assert.ok(pending.items.every((i) => i.status === 'PENDING_VERIFY'));
    assert.equal(mgr1.listDirectoryMedia({ statusFilter: 'PLAYABLE' }).items.length, 1);
    assert.equal(mgr1.listDirectoryMedia({ statusFilter: 'FAILED' }).items.length, 1);

    // Component-boundary containment rejects sibling prefix outside authorized roots
    const outside = mgr1.selectActiveRoot(env.siblingOutside);
    assert.equal(outside.ok, false);
    assert.equal(outside.statusCode, 403);
    assert.equal(outside.error, 'OUTSIDE_AUTHORIZED_ROOT');

    // Missing directory rejected
    const missing = mgr1.selectActiveRoot(env.missingSubdir);
    assert.equal(missing.ok, false);
    assert.equal(missing.statusCode, 400);
    assert.equal(missing.error, 'DIRECTORY_NOT_FOUND');

    // Switch to rootB and verify persistence across restart
    const switched = mgr1.selectActiveRoot(env.rootB, { selectionMode: 'TRIAL_5_FILE' });
    assert.equal(switched.ok, true);
    assert.equal(changedTo, path.resolve(env.rootB));

    const mgr2 = createControlledDirectoryManager({
      storageDir: env.storageDir,
      authorizedRoots: [env.rootA, env.rootB],
      initialActiveRoot: env.rootA,
      admissionsByPath: env.admissionsByPath,
      failedByPath: env.failedByPath
    });
    assert.equal(mgr2.activeRoot, path.resolve(env.rootB));
    assert.equal(mgr2.selectionMode, 'TRIAL_5_FILE');
    assert.equal(mgr2.listDirectoryMedia().counts.total, 1);

    // Restore back to rootA for HTTP integration test
    mgr2.selectActiveRoot(env.rootA, { selectionMode: 'CONTROLLED_DIRECTORY' });
  });

  await test('2. Server integration: loopback select, LAN 403 PC_LOOPBACK_ONLY, paired HTTPS state read', async () => {
    const srv = await createVreconderServer({
      host: '127.0.0.1',
      httpPort: 0,
      httpsPort: 0,
      mediaRoot: env.rootA,
      dataDir: env.dataDir,
      certsDir: env.certsDir,
      disableHeartbeat: true,
      quiet: true,
      pilot: {
        enabled: true,
        enableTestHeaders: true,
        storageDir: env.storageDir,
        authorizedRoots: [env.rootA, env.rootB],
        admissionsByPath: env.admissionsByPath,
        failedByPath: env.failedByPath
      }
    });
    const phoneHeaders = { 'x-test-remote-addr': '192.168.1.77' };

    try {
      const stateRes = await request('https', srv.httpsPort, { path: '/api/controlled-directory/state?status=PLAYABLE' });
      assert.equal(stateRes.status, 200);
      assert.equal(stateRes.json.items.length, 1);
      assert.equal(stateRes.json.counts.total, 4);

      const outsideRes = await request('https', srv.httpsPort, {
        method: 'POST', path: '/api/controlled-directory/select', body: { activeRoot: env.siblingOutside }
      });
      assert.equal(outsideRes.status, 403);
      assert.equal(outsideRes.json.error, 'OUTSIDE_AUTHORIZED_ROOT');

      const lanSelect = await request('https', srv.httpsPort, {
        method: 'POST', path: '/api/controlled-directory/select', headers: phoneHeaders, body: { activeRoot: env.rootB }
      });
      assert.equal(lanSelect.status, 403);
      assert.equal(lanSelect.json.error, 'PC_LOOPBACK_ONLY');

      // Unpaired phone denied GET state; paired HTTPS phone allowed
      const unpairedState = await request('https', srv.httpsPort, { path: '/api/controlled-directory/state', headers: phoneHeaders });
      assert.equal(unpairedState.status, 401);

      const pairCreate = await request('https', srv.httpsPort, { method: 'POST', path: '/api/pairing/create' });
      const pairEx = await request('https', srv.httpsPort, {
        method: 'POST', path: '/api/pairing/exchange', headers: phoneHeaders, body: { code: pairCreate.json.code }
      });
      const cookie = extractCookie(pairEx.headers['set-cookie']);

      const pairedState = await request('https', srv.httpsPort, {
        path: '/api/controlled-directory/state', headers: { ...phoneHeaders, Cookie: cookie }
      });
      assert.equal(pairedState.status, 200);
      assert.equal(pairedState.json.counts.total, 4);

      // Loopback switches to rootB
      const okSelect = await request('https', srv.httpsPort, {
        method: 'POST', path: '/api/controlled-directory/select', body: { activeRoot: env.rootB }
      });
      assert.equal(okSelect.status, 200);
      assert.equal(okSelect.json.activeRoot, path.resolve(env.rootB));
    } finally {
      await srv.close();
    }
  });

  await test('3. UI Browser allows switching to another video after a failed video without blocking', async () => {
    const dom = createMockDom();
    const prevDoc = globalThis.document;
    const prevFetch = globalThis.fetch;
    const switchedMedia = [];

    globalThis.document = dom.document;
    globalThis.fetch = async (url) => {
      if (String(url).startsWith('/api/controlled-directory/state')) {
        return {
          ok: true, status: 200,
          json: async () => ({
            activeRoot: env.rootA, selectionMode: 'CONTROLLED_DIRECTORY',
            counts: { total: 2, playable: 1, pendingVerify: 0, failed: 1 },
            items: [
              { name: '04-failed.mkv', relPath: '04-failed.mkv', status: 'FAILED', reason: 'DECODE_ERROR' },
              { name: '01-playable.mp4', relPath: '01-playable.mp4', status: 'PLAYABLE', reason: 'EXACT_MATCH' }
            ]
          })
        };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    };

    try {
      initControlledDirectoryBrowser({ onSelectMedia: (relPath) => switchedMedia.push(relPath) });
      await refreshControlledDirectoryBrowser();

      assert.equal(dom.byId.get('txtActiveEffectiveDir').textContent, env.rootA);
      assert.ok(dom.byId.get('txtControlledDirCounts').textContent.includes('Total: 2'));
      const listEl = dom.byId.get('listControlledDirMedia');
      assert.equal(listEl.children.length, 2);

      // Click failed video first, then switch to playable video (must NOT be blocked)
      listEl.children[0].children[2].click();
      listEl.children[1].children[2].click();
      assert.deepEqual(switchedMedia, ['04-failed.mkv', '01-playable.mp4']);
    } finally {
      globalThis.document = prevDoc;
      globalThis.fetch = prevFetch;
    }
  });

  await test('4. Full controlledDir pilot loop: startIsolatedPilot -> /api/videos -> /video Range 206 -> directory switch -> /api/videos', async () => {
    const pilotDir = path.join(env.base, 'pilot-loop');
    const root1 = path.join(env.base, 'loop_root1');
    const root2 = path.join(env.base, 'loop_root2');
    fs.mkdirSync(root1, { recursive: true });
    fs.mkdirSync(root2, { recursive: true });
    const clipA1 = path.join(root1, 'loop_a1.mp4');
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-t', '1', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=24', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', '-shortest', clipA1], { timeout: 30000 });
    fs.copyFileSync(clipA1, path.join(root1, 'loop_a2.mp4'));
    fs.copyFileSync(clipA1, path.join(root2, 'loop_b1.mp4'));
    const handle = await startIsolatedPilot({ pilotDir, httpPort: 0, httpsPort: 0, controlledDir: true, authorizedRoots: [root1, root2], quiet: true });
    try {
      const list1 = await request('https', handle.httpsPort, { path: '/api/videos' });
      assert.equal(list1.status, 200);
      assert.equal(list1.json.count, 2);
      assert.deepEqual(list1.json.videos.map((v) => v.name).sort(), ['loop_a1.mp4', 'loop_a2.mp4']);
      const range1 = await request('https', handle.httpsPort, { path: '/video?path=loop_a1.mp4', headers: { Range: 'bytes=0-511' } });
      assert.equal(range1.status, 206);
      assert.ok(String(range1.headers['content-range'] || '').startsWith('bytes 0-511/'));
      const sel = await request('https', handle.httpsPort, { method: 'POST', path: '/api/controlled-directory/select', body: { activeRoot: root2 } });
      assert.equal(sel.status, 200);
      assert.equal(sel.json.activeRoot, path.resolve(root2));
      const list2 = await request('https', handle.httpsPort, { path: '/api/videos' });
      assert.equal(list2.status, 200);
      assert.equal(list2.json.count, 1);
      assert.equal(list2.json.videos[0].name, 'loop_b1.mp4');
      const range2 = await request('https', handle.httpsPort, { path: '/video?path=loop_b1.mp4', headers: { Range: 'bytes=0-511' } });
      assert.equal(range2.status, 206);
    } finally {
      await handle.stop();
    }
  });
} finally {
  env.cleanup();
}

console.log(`\n=== SUMMARY: ${passed} passed, ${failed} failed ===`);
if (failed > 0) process.exit(1);
