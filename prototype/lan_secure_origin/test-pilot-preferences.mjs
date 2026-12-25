// ============================================================
// Favorites & Dislikes Minimal Feature Tests (Issue #34)
// Tests preference-store.mjs, watch-history-service-adapter.mjs,
// and pilot-router.mjs integration with PlaybackQueuePolicy.
// ============================================================

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createLanAuthService } from './src/server/lan-auth-middleware.mjs';
import { createPreferenceStore } from './src/telemetry/preference-store.mjs';
import { createPersistentWatchHistoryStore } from './src/telemetry/watch-history-persistence.mjs';
import { createIsolatedWatchHistoryHttpServer } from './src/telemetry/watch-history-service-adapter.mjs';
import { createVreconderServer } from './server.mjs';
import { clearAdmissionCache } from './src/server/preflight-router.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = path.join(__dirname, 'fixtures', 'stash-v0.32.1', 'final_findScenes.json');
const PHONE_ADDR = '192.168.1.77';
const ROOT_AVAILABILITY = {
  root_a: { basePath: '<EXP_ROOT>\\media_root_a', accessible: true },
  root_b: { basePath: '<EXP_ROOT>\\media_root_b', accessible: true }
};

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
      { hostname: '127.0.0.1', port, path: reqPath, method, headers: reqHeaders, rejectUnauthorized: false, agent: false },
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

function extractCookie(setCookie) {
  const first = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  assert.ok(typeof first === 'string' && first.includes('vre_session='));
  return first.split(';')[0];
}

console.log('=== RUNNING PILOT PREFERENCES TESTS (Issue #34) ===\n');

await test('1. PreferenceStore: atomic persistence, independent Favorite/Disliked, hasConflict, strict types, media safety', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vre-pref-store-'));
  const dummyMedia = path.join(dir, 'sample.mp4');
  fs.writeFileSync(dummyMedia, 'media-bytes', 'utf8');

  try {
    const store1 = createPreferenceStore({ storageDir: dir });
    const idA = 'stash:inst:file:1';
    const idB = 'stash:inst:file:2';

    assert.throws(() => store1.setFavorite('', true), TypeError);
    assert.throws(() => store1.setFavorite(idA, 'true'), TypeError);
    assert.throws(() => store1.setDisliked(idA, 1), TypeError);

    const favA = store1.setFavorite(idA, true);
    assert.equal(favA.isFavorite, true);
    assert.equal(favA.isDisliked, false);
    assert.equal(favA.hasConflict, false);

    // Setting disliked=true preserves favorite=true and sets hasConflict=true
    const conflictA = store1.setDisliked(idA, true);
    assert.equal(conflictA.isFavorite, true);
    assert.equal(conflictA.isDisliked, true);
    assert.equal(conflictA.hasConflict, true);

    // Restoring (disliked=false) preserves favorite=true and clears hasConflict
    const restoredA = store1.setDisliked(idA, false);
    assert.equal(restoredA.isFavorite, true);
    assert.equal(restoredA.isDisliked, false);
    assert.equal(restoredA.hasConflict, false);

    // Re-mark disliked=true on idA and idB for restart persistence of both flags together
    store1.setDisliked(idA, true);
    store1.setDisliked(idB, true);
    assert.equal(store1.listPreferences().length, 2);

    // Atomic write leaves no .tmp files
    const files = fs.readdirSync(dir);
    assert.ok(files.includes('pilot_preferences.json'));
    assert.equal(files.some((f) => f.includes('.tmp.')), false);

    // Reload from disk preserves both isFavorite and isDisliked together and does not touch media
    const store2 = createPreferenceStore({ storageDir: dir });
    assert.deepEqual(store2.toExternalPreferencesByAssetId(), {
      [idA]: { isFavorite: true, isDisliked: true },
      [idB]: { isFavorite: false, isDisliked: true }
    });
    assert.equal(store2.getPreference(idA).hasConflict, true);
    assert.equal(fs.readFileSync(dummyMedia, 'utf8'), 'media-bytes');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test('2. WatchHistoryServiceAdapter HTTP: auth gate, Dislike exclusion, FAVORITES_FIRST / FAVORITES_ONLY, restart persistence', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vre-pref-e2e-'));
  const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8'));
  const instanceId = 'stash-pref-e2e';
  const idFav = `stash:${instanceId}:file:7`;
  const idDis = `stash:${instanceId}:file:1`;

  try {
    const startIsolated = async () => {
      const server = createIsolatedWatchHistoryHttpServer({
        authService: createLanAuthService({ secureCookie: false }),
        historyStore: createPersistentWatchHistoryStore({ storageDir: dir }),
        preferenceStore: createPreferenceStore({ storageDir: dir }),
        stashSnapshotProvider: () => fixture,
        rootAvailability: ROOT_AVAILABILITY,
        instanceId
      });
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      return server;
    };

    const s1 = await startIsolated();
    try {
      const { port } = s1.address();
      const unauth = await request('http', port, {
        method: 'POST',
        path: '/api/preferences',
        headers: { 'x-test-remote-addr': PHONE_ADDR },
        body: { assetId: idFav, isFavorite: true }
      });
      assert.equal(unauth.status, 401);

      const pairCreate = await request('http', port, { method: 'POST', path: '/api/pairing/create' });
      const pairEx = await request('http', port, {
        method: 'POST',
        path: '/api/pairing/exchange',
        headers: { 'x-test-remote-addr': PHONE_ADDR },
        body: { code: pairCreate.json.code }
      });
      const phoneHeaders = { 'x-test-remote-addr': PHONE_ADDR, Cookie: extractCookie(pairEx.headers['set-cookie']) };

      const favRes = await request('http', port, {
        method: 'POST',
        path: '/api/preferences',
        headers: phoneHeaders,
        body: { assetId: idFav, isFavorite: true }
      });
      assert.equal(favRes.status, 200);
      assert.equal(favRes.json.preference.isFavorite, true);

      const disRes = await request('http', port, {
        method: 'POST',
        path: '/api/preferences',
        headers: phoneHeaders,
        body: { assetId: idDis, isDisliked: true }
      });
      assert.equal(disRes.status, 200);
      assert.equal(disRes.json.preference.isDisliked, true);

      const favFirst = await request('http', port, {
        path: '/api/queue?mode=FAVORITES_FIRST',
        headers: phoneHeaders
      });
      assert.equal(favFirst.status, 200);
      const idsFirst = favFirst.json.queue.frozenItems.map((i) => i.assetId);
      assert.equal(idsFirst[0], idFav, 'Favorited item must be first in FAVORITES_FIRST');
      assert.equal(idsFirst.includes(idDis), false, 'Disliked item must exit auto-play queue');
      assert.ok(idsFirst.length > 1, 'Non-disliked non-favorites remain in FAVORITES_FIRST');

      const favOnly = await request('http', port, {
        path: '/api/queue?mode=FAVORITES_ONLY',
        headers: phoneHeaders
      });
      assert.equal(favOnly.status, 200);
      assert.deepEqual(favOnly.json.queue.frozenItems.map((i) => i.assetId), [idFav]);
    } finally {
      await new Promise((r) => s1.close(r));
    }

    // Restart on same storageDir preserves preferences
    const s2 = await startIsolated();
    try {
      const { port } = s2.address();
      const listRes = await request('http', port, { path: '/api/preferences' });
      assert.equal(listRes.status, 200);
      assert.equal(listRes.json.byAssetId[idFav].isFavorite, true);
      assert.equal(listRes.json.byAssetId[idDis].isDisliked, true);

      const qRes = await request('http', port, { path: '/api/queue?mode=FAVORITES_ONLY' });
      assert.equal(qRes.status, 200);
      assert.deepEqual(qRes.json.queue.frozenItems.map((i) => i.assetId), [idFav]);

      // Conflict semantics: Favorite -> mark Disliked -> excluded from all queues, then Restore -> re-enters FAVORITES_FIRST/ONLY
      const conflictRes = await request('http', port, {
        method: 'POST', path: '/api/preferences',
        body: { assetId: idFav, isDisliked: true }
      });
      assert.equal(conflictRes.status, 200);
      assert.equal(conflictRes.json.preference.isFavorite, true);
      assert.equal(conflictRes.json.preference.isDisliked, true);
      assert.equal(conflictRes.json.preference.hasConflict, true);

      const listConflict = await request('http', port, { path: '/api/preferences' });
      assert.equal(listConflict.json.conflictsCount, 1);

      for (const mode of ['BALANCED', 'UNWATCHED_FIRST', 'FAVORITES_FIRST', 'FAVORITES_ONLY']) {
        const mRes = await request('http', port, { path: `/api/queue?mode=${mode}` });
        assert.equal(mRes.status, 200);
        const ids = mRes.json.queue.frozenItems.map((i) => i.assetId);
        assert.equal(ids.includes(idFav), false, `Disliked+Favorite item must exit ${mode}`);
      }

      const restoreRes = await request('http', port, {
        method: 'POST', path: '/api/preferences',
        body: { assetId: idFav, isDisliked: false }
      });
      assert.equal(restoreRes.status, 200);
      assert.equal(restoreRes.json.preference.isDisliked, false);
      assert.equal(restoreRes.json.preference.isFavorite, true);
      assert.equal(restoreRes.json.preference.hasConflict, false);

      const restoredFirst = await request('http', port, { path: '/api/queue?mode=FAVORITES_FIRST' });
      assert.equal(restoredFirst.json.queue.frozenItems[0].assetId, idFav);
      const restoredOnly = await request('http', port, { path: '/api/queue?mode=FAVORITES_ONLY' });
      assert.deepEqual(restoredOnly.json.queue.frozenItems.map((i) => i.assetId), [idFav]);
    } finally {
      await new Promise((r) => s2.close(r));
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test('3. PilotRouter integration: /api/preferences and /api/pilot/summary preferences summary', async () => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vre-pref-srv-'));
  const certsDir = path.join(rootDir, 'certs');
  const dataDir = path.join(rootDir, 'data');
  const historyDir = path.join(rootDir, 'history');
  const mediaDir = path.join(rootDir, 'media');
  [certsDir, dataDir, historyDir, mediaDir].forEach((d) => fs.mkdirSync(d, { recursive: true }));
  const existingCerts = path.join(__dirname, 'certs');
  if (fs.existsSync(path.join(existingCerts, 'ca.crt')) && fs.existsSync(path.join(existingCerts, 'server.crt'))) {
    for (const f of ['ca.crt', 'server.crt', 'server.key']) {
      const src = path.join(existingCerts, f);
      if (fs.existsSync(src)) fs.copyFileSync(src, path.join(certsDir, f));
    }
  }
  clearAdmissionCache();

  const fixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8'));
  const srv = await createVreconderServer({
    host: '127.0.0.1',
    httpPort: 0,
    httpsPort: 0,
    mediaRoot: mediaDir,
    dataDir,
    certsDir,
    disableHeartbeat: true,
    quiet: true,
    pilot: {
      enabled: true,
      enableTestHeaders: true,
      storageDir: historyDir,
      instanceId: 'stash-pref-srv',
      stashSnapshotProvider: () => fixture,
      rootAvailability: ROOT_AVAILABILITY
    }
  });

  try {
    const postRes = await request('https', srv.httpsPort, {
      method: 'POST',
      path: '/api/preferences',
      body: { assetId: 'stash:stash-pref-srv:file:7', isFavorite: true }
    });
    assert.equal(postRes.status, 200);
    assert.equal(postRes.json.preference.isFavorite, true);

    const summaryRes = await request('https', srv.httpsPort, { path: '/api/pilot/summary' });
    assert.equal(summaryRes.status, 200);
    assert.equal(summaryRes.json.preferences.favoritesCount, 1);
    assert.equal(summaryRes.json.preferences.dislikedCount, 0);
    assert.equal(summaryRes.json.preferences.byAssetId['stash:stash-pref-srv:file:7'].isFavorite, true);
  } finally {
    await srv.close();
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

console.log(`\n=== SUMMARY: ${passed} passed, ${failed} failed ===`);
if (failed > 0) process.exit(1);
