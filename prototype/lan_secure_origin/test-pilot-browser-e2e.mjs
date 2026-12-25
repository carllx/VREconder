import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  checkPortAvailable,
  resolvePilotPaths,
  startIsolatedPilot,
  stopIsolatedPilot
} from './pilot-launcher.mjs';

const BROWSER_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
];

function findBrowserExecutable() {
  for (const candidate of BROWSER_CANDIDATES) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(`No Chrome/Edge executable found at: ${BROWSER_CANDIDATES.join(', ')}`);
}

function getFreePort(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.once('listening', () => {
      const { port } = srv.address();
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
    srv.listen(0, host);
  });
}

function computeCertSpkiBase64(certPath) {
  const pem = fs.readFileSync(certPath);
  const spkiDer = new crypto.X509Certificate(pem).publicKey.export({
    type: 'spki',
    format: 'der'
  });
  return crypto.createHash('sha256').update(spkiDer).digest('base64');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function httpsGetJson(port, reqPath) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      { hostname: '127.0.0.1', port, path: reqPath, rejectUnauthorized: false },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            resolve({ status: res.statusCode, json: JSON.parse(text) });
          } catch (err) {
            reject(new Error(`Invalid JSON from ${reqPath} (${res.statusCode}): ${text.slice(0, 120)}`));
          }
        });
      }
    );
    req.on('error', reject);
  });
}

function captureFrameScreenshots(mediaDir, frameDir) {
  if (!frameDir) return;
  fs.mkdirSync(frameDir, { recursive: true });
  const specs = [
    { file: 'synth_a_warm_v2.mp4', out: 'video_a_warm.png' },
    { file: 'synth_b_cool_v2.mp4', out: 'video_b_cool.png' }
  ];
  for (const { file, out } of specs) {
    const srcPath = path.join(mediaDir, file);
    const outPath = path.join(frameDir, out);
    const res = spawnSync(
      'ffmpeg',
      ['-y', '-ss', '5', '-i', srcPath, '-frames:v', '1', outPath],
      { encoding: 'utf8', timeout: 30000 }
    );
    assert.equal(res.status, 0, `ffmpeg frame capture failed for ${file}: ${res.stderr || ''}`);
    assert.ok(fs.existsSync(outPath) && fs.statSync(outPath).size > 0, `Missing frame screenshot ${outPath}`);
    console.log(`   Captured frame screenshot: ${outPath}`);
  }
}

async function waitFor(fn, { timeoutMs = 15000, intervalMs = 100, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const result = await fn();
      if (result) return result;
    } catch (err) {
      lastErr = err;
    }
    await sleep(intervalMs);
  }
  const suffix = lastErr ? ` (last error: ${lastErr.message})` : '';
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms${suffix}`);
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
  }

  async connect() {
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      ws.addEventListener('open', () => resolve(), { once: true });
      ws.addEventListener('error', (ev) => reject(ev.error || new Error('CDP WebSocket error')), { once: true });
      ws.addEventListener('message', (ev) => this._onMessage(ev.data));
      ws.addEventListener('close', () => {
        for (const { reject: rej } of this.pending.values()) {
          rej(new Error('CDP WebSocket closed'));
        }
        this.pending.clear();
      });
    });
  }

  _onMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'));
    } catch {
      return;
    }
    if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
      const { resolve, reject } = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.error) {
        reject(new Error(`CDP error ${msg.error.code}: ${msg.error.message}`));
      } else {
        resolve(msg.result);
      }
    }
  }

  send(method, params = {}, sessionId = undefined) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`CDP WebSocket not open for ${method}`));
    }
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(payload));
    });
  }

  async openTab(url, browserContextId = undefined) {
    const params = { url: 'about:blank' };
    if (browserContextId) params.browserContextId = browserContextId;
    const { targetId } = await this.send('Target.createTarget', params);
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    await this.send('Page.enable', {}, sessionId);
    await this.send('Runtime.enable', {}, sessionId);
    await this.send('Page.navigate', { url }, sessionId);
    return { targetId, sessionId };
  }

  async eval(sessionId, expression) {
    const res = await this.send(
      'Runtime.evaluate',
      { expression, awaitPromise: true, returnByValue: true },
      sessionId
    );
    if (res.exceptionDetails) {
      const msg = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Runtime.evaluate exception';
      throw new Error(msg);
    }
    return res.result ? res.result.value : undefined;
  }

  async close() {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.close();
    }
  }
}

async function launchHeadlessBrowser({ executablePath, userDataDir, debugPort, spkiB64 }) {
  const args = [
    '--headless=new',
    `--user-data-dir=${userDataDir}`,
    `--remote-debugging-port=${debugPort}`,
    `--ignore-certificate-errors-spki-list=${spkiB64}`,
    '--window-size=1280,960',
    '--autoplay-policy=no-user-gesture-required',
    '--no-first-run',
    '--disable-gpu',
    'about:blank'
  ];
  const proc = spawn(executablePath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  proc.stderr.on('data', (chunk) => {
    if (stderr.length < 4096) stderr += chunk.toString('utf8');
  });

  const versionInfo = await waitFor(async () => {
    if (proc.exitCode !== null) {
      throw new Error(`Browser exited prematurely (${proc.exitCode}): ${stderr}`);
    }
    const res = await fetch(`http://127.0.0.1:${debugPort}/json/version`);
    if (!res.ok) return null;
    return res.json();
  }, { timeoutMs: 15000, intervalMs: 150, label: 'CDP /json/version' });

  const cdp = new CdpClient(versionInfo.webSocketDebuggerUrl);
  await cdp.connect();
  return { proc, cdp };
}

async function stopBrowserProcess(proc, cdp) {
  try {
    if (cdp) {
      await cdp.send('Browser.close').catch(() => {});
      await cdp.close();
    }
  } catch {}
  if (!proc || proc.exitCode !== null) return;
  const exitPromise = new Promise((resolve) => proc.once('exit', resolve));
  try {
    proc.kill('SIGTERM');
  } catch {}
  await Promise.race([exitPromise, sleep(2000)]);
  if (proc.exitCode === null) {
    try {
      proc.kill('SIGKILL');
    } catch {}
    await Promise.race([exitPromise, sleep(2000)]);
  }
}

async function openControllerAndCreateCode(cdp, httpsPort, { screenshotPath = null } = {}) {
  const { targetId, sessionId } = await cdp.openTab(`https://127.0.0.1:${httpsPort}/controller.html`);

  await waitFor(async () => {
    const text = await cdp.eval(sessionId, "document.getElementById('badgePilotStatus')?.textContent || ''");
    return text.includes('Pilot: ON') ? text : null;
  }, { timeoutMs: 15000, label: 'Controller #badgePilotStatus Pilot: ON' });

  await cdp.eval(sessionId, "document.getElementById('btnCreatePairingCode').click()");
  const code = await waitFor(async () => {
    const text = await cdp.eval(sessionId, "document.getElementById('txtPairingCode')?.textContent || ''");
    const match = text.match(/Code:\s*([A-Z0-9-]+)/i);
    return match ? match[1].trim() : null;
  }, { timeoutMs: 10000, label: 'Controller #txtPairingCode' });

  if (screenshotPath) {
    await cdp.eval(
      sessionId,
      "document.getElementById('cardPilotPanel').scrollIntoView({ behavior: 'instant', block: 'center' })"
    );
    await sleep(200);
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
    fs.mkdirSync(path.dirname(screenshotPath), { recursive: true });
    fs.writeFileSync(screenshotPath, Buffer.from(data, 'base64'));
  }

  return { targetId, sessionId, code };
}

async function pairPhoneInContext(cdp, httpsPort, code, { checkReloadAndZeroSessions = false } = {}) {
  const { browserContextId } = await cdp.send('Target.createBrowserContext', {});
  const pairUrl = `https://127.0.0.1:${httpsPort}/pair?code=${encodeURIComponent(code)}`;
  const { targetId, sessionId } = await cdp.openTab(pairUrl, browserContextId);

  const waitPairPage = () => waitFor(async () => {
    const state = await cdp.eval(
      sessionId,
      `(() => {
        const btn = document.getElementById('btnPair');
        const rect = btn ? btn.getBoundingClientRect() : null;
        const style = btn ? getComputedStyle(btn) : null;
        return {
          pathname: window.location.pathname,
          readyState: document.readyState,
          hasBtn: Boolean(btn),
          btnVisible: Boolean(rect && rect.width > 0 && rect.height > 0 && style && style.display !== 'none' && style.visibility !== 'hidden')
        };
      })()`
    );
    return state.pathname === '/pair' && state.readyState === 'complete' && state.hasBtn ? state : null;
  }, { timeoutMs: 15000, label: 'Phone /pair page load' });

  await waitPairPage();

  if (checkReloadAndZeroSessions) {
    await cdp.send('Page.reload', {}, sessionId);
    const reloaded = await waitPairPage();
    assert.equal(reloaded.pathname, '/pair', 'Reloading /pair?code=... must not auto-redirect to /');
    assert.equal(reloaded.btnVisible, true, '#btnPair must be visible after reload');
    const summaryBefore = await httpsGetJson(httpsPort, '/api/pilot/summary');
    assert.equal(summaryBefore.status, 200);
    assert.equal(summaryBefore.json.activeSessionsCount, 0, 'GET/reload of /pair must not consume pairing code');
  }

  await cdp.eval(sessionId, "document.getElementById('btnPair').click()");

  await waitFor(async () => {
    const loc = await cdp.eval(
      sessionId,
      '({ pathname: window.location.pathname, readyState: document.readyState })'
    );
    return loc.pathname === '/' && loc.readyState === 'complete' ? loc : null;
  }, { timeoutMs: 15000, label: 'Phone /pair button click -> redirect to /' });

  const queue = await waitFor(async () => {
    const q = await cdp.eval(
      sessionId,
      'window.__vrePilot ? window.__vrePilot.getFrozenQueue() : null'
    );
    return Array.isArray(q) && q.length >= 2 ? q : null;
  }, { timeoutMs: 15000, label: 'Phone frozen queue load' });

  return { browserContextId, targetId, sessionId, queue };
}

async function getPlayerState(cdp, sessionId) {
  return cdp.eval(
    sessionId,
    `(() => {
      const v = document.getElementById('sourceVideo');
      const snap = window.__vrePilot?.getCollectorSnapshot() || null;
      return {
        src: v ? v.src : '',
        paused: v ? v.paused : true,
        readyState: v ? v.readyState : 0,
        videoWidth: v ? v.videoWidth : 0,
        videoHeight: v ? v.videoHeight : 0,
        currentTime: v ? v.currentTime : 0,
        duration: v ? v.duration : 0,
        activeWatchMs: snap ? snap.activeWatchMs : 0
      };
    })()`
  );
}

async function verifyVideoMetadata(cdp, sessionId, expectedFilename) {
  let lastState = null;
  try {
    return await waitFor(async () => {
      const st = await getPlayerState(cdp, sessionId);
      lastState = st;
      if (
        st.src.includes(expectedFilename) &&
        st.readyState >= 1 &&
        st.videoWidth === 1280 &&
        st.videoHeight === 720 &&
        Number.isFinite(st.duration) &&
        st.duration >= 29
      ) {
        return st;
      }
      return null;
    }, { timeoutMs: 15000, label: `video metadata 1280x720 >=29s for ${expectedFilename}` });
  } catch (err) {
    const diag = await cdp.eval(
      sessionId,
      `(async () => {
        const banner = document.getElementById('errorBanner')?.textContent || '';
        let adm = null;
        try {
          const r = await fetch('/api/playback-admission?path=' + encodeURIComponent(${JSON.stringify(expectedFilename)}));
          adm = { status: r.status, body: await r.text() };
        } catch (e) { adm = { error: e.message }; }
        return { banner, adm, queue: window.__vrePilot?.getFrozenQueue?.() || null };
      })()`
    ).catch((e) => ({ evalError: e.message }));
    throw new Error(`${err.message}; lastState=${JSON.stringify(lastState)}; diag=${JSON.stringify(diag)}`);
  }
}

async function run() {
  const pilotDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vre-browser-e2e-pilot-'));
  const legacyPilotDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vre-browser-e2e-legacy-'));
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vre-browser-e2e-chrome-'));
  const paths = resolvePilotPaths(pilotDir);
  const screenshotPath = process.env.VRECONDER_E2E_SCREENSHOT_PATH || null;
  const frameDir = process.env.VRECONDER_FRAME_DIR || null;

  let proc = null;
  let cdp = null;
  let activeHttpsPort = null;
  let legacyActiveDir = null;

  try {
    console.log('1. Starting isolated pilot...');
    const pilot1 = await startIsolatedPilot({ pilotDir, httpPort: 0, httpsPort: 0 });
    activeHttpsPort = pilot1.httpsPort;
    assert.equal(pilot1.pilotEnabled, true, 'Pilot must be enabled');
    assert.ok(fs.existsSync(path.join(paths.certsDir, 'server.crt')), 'server.crt must exist');
    captureFrameScreenshots(paths.mediaDir, frameDir);

    const spkiB64 = computeCertSpkiBase64(path.join(paths.certsDir, 'server.crt'));
    const debugPort = await getFreePort('127.0.0.1');
    const executablePath = findBrowserExecutable();
    console.log(`2. Launching headless browser (${path.basename(executablePath)}) with SPKI pin...`);
    ({ proc, cdp } = await launchHeadlessBrowser({
      executablePath,
      userDataDir: profileDir,
      debugPort,
      spkiB64
    }));

    console.log('3. Opening normal PC Controller & generating pairing code...');
    const controller1 = await openControllerAndCreateCode(cdp, pilot1.httpsPort, { screenshotPath });
    if (screenshotPath) {
      assert.ok(fs.existsSync(screenshotPath) && fs.statSync(screenshotPath).size > 0, 'Screenshot must be saved');
      console.log(`   Saved screenshot: ${screenshotPath}`);
    }

    console.log('4. Pairing phone in isolated browserContextId via /pair?code=... (reload + #btnPair click)...');
    const phone1 = await pairPhoneInContext(cdp, pilot1.httpsPort, controller1.code, {
      checkReloadAndZeroSessions: true
    });
    const names1 = phone1.queue.map((item) => item.name || item.relPath);
    assert.ok(names1.some((n) => n.includes('synth_a_warm_v2.mp4')), `Expected synth_a_warm_v2.mp4 in ${JSON.stringify(names1)}`);
    assert.ok(names1.some((n) => n.includes('synth_b_cool_v2.mp4')), `Expected synth_b_cool_v2.mp4 in ${JSON.stringify(names1)}`);

    console.log('5. Verifying synth_a_warm_v2.mp4 metadata + play/pause timing + >7.5s trial threshold...');
    const metaA = await verifyVideoMetadata(cdp, phone1.sessionId, 'synth_a_warm_v2.mp4');
    assert.equal(metaA.videoWidth, 1280);
    assert.equal(metaA.videoHeight, 720);
    assert.ok(metaA.duration >= 29, `Expected duration >= 29s, got ${metaA.duration}`);

    await cdp.eval(phone1.sessionId, "document.getElementById('sourceVideo').play()");
    await sleep(2500);

    await cdp.eval(phone1.sessionId, "document.getElementById('sourceVideo').pause()");
    const pausedStart = await getPlayerState(cdp, phone1.sessionId);
    assert.equal(pausedStart.paused, true, 'sourceVideo should be paused');
    await sleep(2500);
    const pausedEnd = await getPlayerState(cdp, phone1.sessionId);
    assert.equal(pausedEnd.paused, true, 'sourceVideo should remain paused');
    const pauseDeltaMs = pausedEnd.activeWatchMs - pausedStart.activeWatchMs;
    assert.ok(pauseDeltaMs <= 300, `activeWatchMs must not inflate during pause (delta=${pauseDeltaMs}ms)`);

    await cdp.eval(phone1.sessionId, "document.getElementById('sourceVideo').play()");
    const playState = await waitFor(async () => {
      const state = await getPlayerState(cdp, phone1.sessionId);
      return state.activeWatchMs >= 7500 && state.currentTime >= 7.5 && !state.paused ? state : null;
    }, { timeoutMs: 12000, intervalMs: 200, label: 'activeWatchMs >= 7500ms & currentTime >= 7.5s' });

    assert.equal(playState.paused, false, 'sourceVideo should remain playing');
    assert.ok(playState.readyState >= 2, `Expected readyState >= 2, got ${playState.readyState}`);
    assert.ok(playState.currentTime >= 7.5, `Expected currentTime >= 7.5, got ${playState.currentTime}`);
    assert.ok(playState.activeWatchMs >= 7500, `Expected activeWatchMs >= 7500ms, got ${playState.activeWatchMs}`);

    console.log('6. Refreshing PC Controller queue & verifying PLAYED: 1...');
    await cdp.eval(controller1.sessionId, "document.getElementById('btnRefreshPilotQueue').click()");
    const watchSummary = await waitFor(async () => {
      const text = await cdp.eval(
        controller1.sessionId,
        "document.getElementById('txtWatchHistorySummary')?.textContent || ''"
      );
      return text.includes('PLAYED: 1') ? text : null;
    }, { timeoutMs: 10000, label: 'Controller #txtWatchHistorySummary PLAYED: 1' });
    assert.ok(watchSummary.includes('PLAYED: 1'), `Unexpected watch summary: ${watchSummary}`);

    console.log('7. Verifying queue order places synth_b_cool_v2.mp4 (UNKNOWN) before synth_a_warm_v2.mp4 (PLAYED)...');
    const reorderedQueue = await cdp.eval(
      controller1.sessionId,
      "fetch('/api/queue?mode=UNWATCHED_FIRST&seed=1').then(r => r.json())"
    );
    const reorderedItems = Array.isArray(reorderedQueue?.items)
      ? reorderedQueue.items
      : (Array.isArray(reorderedQueue?.queue?.frozenItems)
        ? reorderedQueue.queue.frozenItems
        : (Array.isArray(reorderedQueue?.queue) ? reorderedQueue.queue : null));
    assert.ok(
      Array.isArray(reorderedItems) && reorderedItems.length >= 2,
      `Expected >= 2 queue items, got: ${JSON.stringify(reorderedQueue)}`
    );
    assert.ok((reorderedItems[0].relPath || reorderedItems[0].filePath || '').includes('synth_b_cool_v2.mp4'));
    assert.equal(reorderedItems[0].historyStatus, 'UNKNOWN');
    assert.ok((reorderedItems[1].relPath || reorderedItems[1].filePath || '').includes('synth_a_warm_v2.mp4'));
    assert.equal(reorderedItems[1].historyStatus, 'PLAYED');

    console.log('8. Stopping & restarting isolated pilot (persistence check)...');
    await cdp.send('Target.closeTarget', { targetId: controller1.targetId }).catch(() => {});
    await cdp.send('Target.disposeBrowserContext', { browserContextId: phone1.browserContextId }).catch(() => {});

    const midStop = await stopIsolatedPilot({ pilotDir });
    assert.equal(midStop.portReleased, true, 'Ports should release on stop');

    const pilot2 = await startIsolatedPilot({ pilotDir, httpPort: 0, httpsPort: 0 });
    activeHttpsPort = pilot2.httpsPort;

    console.log('9. Re-opening Controller & pairing fresh phone context after restart...');
    const controller2 = await openControllerAndCreateCode(cdp, pilot2.httpsPort);
    const persistedSummary = await waitFor(async () => {
      const text = await cdp.eval(
        controller2.sessionId,
        "document.getElementById('txtWatchHistorySummary')?.textContent || ''"
      );
      return text.includes('PLAYED: 1') ? text : null;
    }, { timeoutMs: 10000, label: 'Persisted #txtWatchHistorySummary PLAYED: 1' });
    assert.ok(persistedSummary.includes('PLAYED: 1'));

    const phone2 = await pairPhoneInContext(cdp, pilot2.httpsPort, controller2.code);
    assert.ok(phone2.queue[0].relPath.includes('synth_b_cool_v2.mp4'), 'synth_b_cool_v2.mp4 should be first after restart');
    assert.equal(phone2.queue[0].historyStatus, 'UNKNOWN');
    assert.ok(phone2.queue[1].relPath.includes('synth_a_warm_v2.mp4'), 'synth_a_warm_v2.mp4 should be second after restart');
    assert.equal(phone2.queue[1].historyStatus, 'PLAYED');
    const metaB = await verifyVideoMetadata(cdp, phone2.sessionId, 'synth_b_cool_v2.mp4');
    assert.equal(metaB.videoWidth, 1280);
    assert.equal(metaB.videoHeight, 720);
    assert.ok(metaB.duration >= 29, `Expected synth_b_cool_v2.mp4 duration >= 29s, got ${metaB.duration}`);

    console.log('9b. Playing synth_b_cool_v2.mp4 < 7.5s (~3.0s -> pause) & verifying UNKNOWN stays ahead of PLAYED...');
    await cdp.eval(phone2.sessionId, "document.getElementById('sourceVideo').play()");
    const clipBPlay = await waitFor(async () => {
      const st = await getPlayerState(cdp, phone2.sessionId);
      return st.activeWatchMs >= 2500 && !st.paused ? st : null;
    }, { timeoutMs: 10000, intervalMs: 150, label: 'Clip B activeWatchMs >= 2500ms' });
    await cdp.eval(phone2.sessionId, "document.getElementById('sourceVideo').pause()");
    const clipBPaused = await getPlayerState(cdp, phone2.sessionId);
    assert.equal(clipBPaused.paused, true, 'Clip B should be paused');
    assert.ok(clipBPlay.activeWatchMs < 7500 && clipBPaused.activeWatchMs < 7500, `Clip B must stay < 7500ms (got ${clipBPaused.activeWatchMs}ms)`);
    await cdp.eval(controller2.sessionId, "document.getElementById('btnRefreshPilotQueue').click()");
    await sleep(400);
    const summaryAfterB = await cdp.eval(controller2.sessionId, "document.getElementById('txtWatchHistorySummary')?.textContent || ''");
    assert.ok(summaryAfterB.includes('PLAYED: 1'), `Clip B < 7.5s must keep PLAYED: 1, got: ${summaryAfterB}`);
    const queueAfterB = await cdp.eval(controller2.sessionId, "fetch('/api/queue?mode=UNWATCHED_FIRST&seed=1').then(r => r.json())");
    const itemsAfterB = queueAfterB?.items || queueAfterB?.queue?.frozenItems || queueAfterB?.queue || [];
    assert.ok((itemsAfterB[0]?.relPath || itemsAfterB[0]?.filePath || '').includes('synth_b_cool_v2.mp4'), 'Clip B must remain first');
    assert.ok(['CONFIRMED_ZERO', 'UNKNOWN'].includes(itemsAfterB[0]?.historyStatus), `Clip B must stay unwatched, got ${itemsAfterB[0]?.historyStatus}`);
    assert.equal(itemsAfterB[0]?.effectivePlayCount, 0);
    assert.ok((itemsAfterB[1]?.relPath || itemsAfterB[1]?.filePath || '').includes('synth_a_warm_v2.mp4'), 'Clip A must remain second');
    assert.equal(itemsAfterB[1]?.historyStatus, 'PLAYED');

    await cdp.send('Target.closeTarget', { targetId: controller2.targetId }).catch(() => {});
    await cdp.send('Target.disposeBrowserContext', { browserContextId: phone2.browserContextId }).catch(() => {});

    console.log('10. Stopping isolated pilot & verifying port release...');
    const finalStop = await stopIsolatedPilot({ pilotDir });
    assert.equal(finalStop.portReleased, true, 'stopIsolatedPilot must report portReleased === true');
    const portCheck = await checkPortAvailable('127.0.0.1', activeHttpsPort);
    assert.equal(portCheck.available, true, `Expected HTTPS port ${activeHttpsPort} to be available`);
    activeHttpsPort = null;

    console.log('11. Verifying legacy fallback (pilotEnabled: false) & port release...');
    legacyActiveDir = legacyPilotDir;
    const legacyPilot = await startIsolatedPilot({ pilotDir: legacyPilotDir, httpPort: 0, httpsPort: 0, legacy: true });
    assert.equal(legacyPilot.pilotEnabled, false, 'Legacy mode must report pilotEnabled === false');
    const legacyStatus = await httpsGetJson(legacyPilot.httpsPort, '/api/pilot/status');
    assert.equal(legacyStatus.status, 200);
    assert.deepEqual(legacyStatus.json, { pilotEnabled: false });
    const legacyStop = await stopIsolatedPilot({ pilotDir: legacyPilotDir });
    assert.equal(legacyStop.portReleased, true, 'Legacy stopIsolatedPilot must report portReleased === true');
    const legacyPortCheck = await checkPortAvailable('127.0.0.1', legacyPilot.httpsPort);
    assert.equal(legacyPortCheck.available, true, `Expected legacy HTTPS port ${legacyPilot.httpsPort} to be available`);
    legacyActiveDir = null;

    console.log('\n[PASS] All 11 real-browser HTTPS CDP E2E steps passed!');
  } finally {
    await stopBrowserProcess(proc, cdp);
    if (activeHttpsPort !== null) {
      await stopIsolatedPilot({ pilotDir }).catch(() => {});
    }
    if (legacyActiveDir !== null) {
      await stopIsolatedPilot({ pilotDir: legacyActiveDir }).catch(() => {});
    }
    for (const dir of [pilotDir, legacyPilotDir, profileDir]) {
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
    }
  }
}

run().catch((err) => {
  console.error('\n[FAIL] Browser E2E failed:', err.stack || err.message);
  process.exitCode = 1;
});
