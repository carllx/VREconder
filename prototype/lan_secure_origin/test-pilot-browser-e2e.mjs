import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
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

async function pairPhoneInContext(cdp, httpsPort, code) {
  const { browserContextId } = await cdp.send('Target.createBrowserContext', {});
  const pairUrl = `https://127.0.0.1:${httpsPort}/pair?code=${encodeURIComponent(code)}`;
  const { targetId, sessionId } = await cdp.openTab(pairUrl, browserContextId);

  await waitFor(async () => {
    const loc = await cdp.eval(
      sessionId,
      '({ pathname: window.location.pathname, readyState: document.readyState })'
    );
    return loc.pathname === '/' && loc.readyState === 'complete' ? loc : null;
  }, { timeoutMs: 15000, label: 'Phone /pair auto-redirect to /' });

  const queue = await waitFor(async () => {
    const q = await cdp.eval(
      sessionId,
      'window.__vrePilot ? window.__vrePilot.getFrozenQueue() : null'
    );
    return Array.isArray(q) && q.length >= 2 ? q : null;
  }, { timeoutMs: 15000, label: 'Phone frozen queue load' });

  return { browserContextId, targetId, sessionId, queue };
}

async function run() {
  const pilotDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vre-browser-e2e-pilot-'));
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vre-browser-e2e-chrome-'));
  const paths = resolvePilotPaths(pilotDir);
  const screenshotPath = process.env.VRECONDER_E2E_SCREENSHOT_PATH || null;

  let proc = null;
  let cdp = null;
  let activeHttpsPort = null;

  try {
    console.log('1. Starting isolated pilot...');
    const pilot1 = await startIsolatedPilot({ pilotDir, httpPort: 0, httpsPort: 0 });
    activeHttpsPort = pilot1.httpsPort;
    assert.equal(pilot1.pilotEnabled, true, 'Pilot must be enabled');
    assert.ok(fs.existsSync(path.join(paths.certsDir, 'server.crt')), 'server.crt must exist');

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

    console.log('4. Pairing phone in isolated browserContextId via /pair?code=... -> /...');
    const phone1 = await pairPhoneInContext(cdp, pilot1.httpsPort, controller1.code);
    const names1 = phone1.queue.map((item) => item.name || item.relPath);
    assert.ok(names1.some((n) => n.includes('synth_alpha.mp4')), `Expected synth_alpha.mp4 in ${JSON.stringify(names1)}`);
    assert.ok(names1.some((n) => n.includes('synth_beta.mp4')), `Expected synth_beta.mp4 in ${JSON.stringify(names1)}`);

    console.log('5. Playing synth_alpha.mp4 for >5.5s on phone...');
    await waitFor(async () => {
      const src = await cdp.eval(phone1.sessionId, "document.getElementById('sourceVideo')?.src || ''");
      return src.includes('synth_alpha.mp4') ? src : null;
    }, { timeoutMs: 10000, label: 'sourceVideo src synth_alpha.mp4' });

    const playStartedAt = Date.now();
    await cdp.eval(phone1.sessionId, "document.getElementById('sourceVideo').play()");
    await sleep(5600);

    const playState = await waitFor(async () => {
      const state = await cdp.eval(
        phone1.sessionId,
        `(() => {
          const v = document.getElementById('sourceVideo');
          const snap = window.__vrePilot?.getCollectorSnapshot() || null;
          return {
            paused: v.paused,
            readyState: v.readyState,
            currentTime: v.currentTime,
            duration: v.duration,
            activeWatchMs: snap ? snap.activeWatchMs : 0
          };
        })()`
      );
      return state.activeWatchMs >= 5000 ? state : null;
    }, { timeoutMs: 8000, intervalMs: 200, label: 'collector activeWatchMs >= 5000ms' });

    const elapsedMs = Date.now() - playStartedAt;
    assert.equal(playState.paused, false, 'sourceVideo should remain playing');
    assert.ok(playState.readyState >= 2, `Expected readyState >= 2, got ${playState.readyState}`);
    if (Number.isFinite(playState.duration) && playState.duration >= 5.5) {
      assert.ok(playState.currentTime > 5.0, `Expected currentTime > 5.0, got ${playState.currentTime}`);
    } else {
      assert.ok(elapsedMs >= 5500, `Expected >= 5500ms active playback, got ${elapsedMs}ms`);
    }
    assert.ok(
      playState.activeWatchMs >= 5000,
      `Expected collector activeWatchMs >= 5000ms, got ${playState.activeWatchMs}`
    );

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

    console.log('7. Verifying queue order places synth_beta.mp4 (UNKNOWN) before synth_alpha.mp4 (PLAYED)...');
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
    assert.ok((reorderedItems[0].relPath || reorderedItems[0].filePath || '').includes('synth_beta.mp4'));
    assert.equal(reorderedItems[0].historyStatus, 'UNKNOWN');
    assert.ok((reorderedItems[1].relPath || reorderedItems[1].filePath || '').includes('synth_alpha.mp4'));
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
    assert.ok(phone2.queue[0].relPath.includes('synth_beta.mp4'), 'synth_beta.mp4 should be first after restart');
    assert.equal(phone2.queue[0].historyStatus, 'UNKNOWN');
    assert.ok(phone2.queue[1].relPath.includes('synth_alpha.mp4'), 'synth_alpha.mp4 should be second after restart');
    assert.equal(phone2.queue[1].historyStatus, 'PLAYED');

    await cdp.send('Target.closeTarget', { targetId: controller2.targetId }).catch(() => {});
    await cdp.send('Target.disposeBrowserContext', { browserContextId: phone2.browserContextId }).catch(() => {});

    console.log('10. Stopping isolated pilot & verifying port release...');
    const finalStop = await stopIsolatedPilot({ pilotDir });
    assert.equal(finalStop.portReleased, true, 'stopIsolatedPilot must report portReleased === true');
    const portCheck = await checkPortAvailable('127.0.0.1', activeHttpsPort);
    assert.equal(portCheck.available, true, `Expected HTTPS port ${activeHttpsPort} to be available`);
    activeHttpsPort = null;

    console.log('\n[PASS] All 10 real-browser HTTPS CDP E2E steps passed!');
  } finally {
    await stopBrowserProcess(proc, cdp);
    if (activeHttpsPort !== null) {
      await stopIsolatedPilot({ pilotDir }).catch(() => {});
    }
    fs.rmSync(pilotDir, { recursive: true, force: true });
    fs.rmSync(profileDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error('\n[FAIL] Browser E2E failed:', err.stack || err.message);
  process.exitCode = 1;
});
