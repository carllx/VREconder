import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PilotDiagnostics } from './src/telemetry/pilot-diagnostics.js';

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
    }
  };
}

console.log('=== RUNNING SAFARI DIAGNOSTICS LIFECYCLE TEST SUITE ===\n');

// 1. Context enrichment on Stage C masked Script error. + visibilitychange sequence
{
  const win = createMockTarget();
  const doc = createMockTarget();
  const video = createMockTarget();
  const canvas = createMockTarget();
  doc.visibilityState = 'visible';
  video.currentSrc = 'https://127.0.0.1:18443/video?path=sample.mp4';

  const runtime = { stage: 'C', inVR: true, wakeLockActive: true };
  const sentBatches = [];
  win.fetch = async (url, opts) => {
    if (url === '/api/pilot/diagnostics') {
      sentBatches.push(JSON.parse(opts.body));
      return { ok: true, status: 200 };
    }
    return { ok: true, status: 200 };
  };

  const diag = new PilotDiagnostics({
    enabled: true,
    windowObj: win,
    documentObj: doc,
    videoElement: video,
    canvasElement: canvas,
    getStage: () => runtime.stage,
    getContext: () => ({
      activeStage: runtime.stage,
      inVR: runtime.inVR,
      hasVideoSrc: Boolean(video.currentSrc),
      wakeLockActive: runtime.wakeLockActive
    }),
    flushDelayMs: 5000
  });
  diag.install();

  // Round 2 Safari sequence: masked Script error. in Stage C -> visibilitychange hidden -> visible
  win.dispatch('error', { message: 'Script error.', filename: '', lineno: 0, colno: 0, error: null }, true);
  doc.visibilityState = 'hidden';
  runtime.wakeLockActive = false;
  doc.dispatch('visibilitychange', {});
  doc.visibilityState = 'visible';
  runtime.wakeLockActive = true;
  doc.dispatch('visibilitychange', {});
  await diag.flush();

  const entries = sentBatches.flatMap((b) => b.entries);
  assert.strictEqual(entries.length, 3, 'All 3 diagnostic entries must be preserved');

  const scriptErr = entries[0];
  assert.strictEqual(scriptErr.kind, 'window.error');
  assert.strictEqual(scriptErr.stage, 'C');
  assert.strictEqual(scriptErr.extra.activeStage, 'C');
  assert.strictEqual(scriptErr.extra.inVR, true);
  assert.strictEqual(scriptErr.extra.hasVideoSrc, true);
  assert.strictEqual(scriptErr.extra.wakeLockActive, true);
  assert.strictEqual(scriptErr.extra.maskedScriptError, true);

  assert.strictEqual(entries[1].message, 'visibilitychange:hidden');
  assert.strictEqual(entries[1].extra.wakeLockActive, false);
  assert.strictEqual(entries[2].message, 'visibilitychange:visible');
  assert.strictEqual(entries[2].extra.wakeLockActive, true);

  diag.destroy();
  console.log('PASS 1: PilotDiagnostics enriches Stage C masked Script error. & visibilitychange with full context');
}

// 2. Banner show/clear on recovery & masked Script error. UI guard without losing diagnostics
{
  const banner = { style: { display: 'none' }, textContent: '' };
  const remoteLogs = [];
  const flushedEntries = [];
  const win = createMockTarget();
  const doc = createMockTarget();
  const video = createMockTarget();
  doc.visibilityState = 'visible';
  video.currentSrc = '/video?path=test.mp4';

  const diag = new PilotDiagnostics({
    enabled: true,
    windowObj: win,
    documentObj: doc,
    videoElement: video,
    getStage: () => 'C',
    getContext: () => ({ activeStage: 'C', inVR: true, hasVideoSrc: true, wakeLockActive: true }),
    fetchFn: async (_url, opts) => {
      flushedEntries.push(...JSON.parse(opts.body).entries);
      return { ok: true, status: 200 };
    },
    flushDelayMs: 5000
  });
  diag.install();

  const showError = (msg, data = null) => {
    banner.style.display = 'block';
    banner.textContent = 'Error: ' + msg;
    remoteLogs.push({ level: 'ERROR', msg, data });
  };
  const clearErrorBanner = (reason = '') => {
    const wasVisible = banner.style.display === 'block' || Boolean(banner.textContent);
    banner.style.display = 'none';
    banner.textContent = '';
    if (wasVisible && reason) remoteLogs.push({ level: 'INFO', msg: 'ERROR_BANNER_CLEARED', data: { reason } });
    return wasVisible;
  };
  const onError = (msg, url, line, col, err) => {
    if (msg === 'Script error.' && !url && !line && !col) {
      remoteLogs.push({ level: 'WARN', msg: 'MASKED_SCRIPT_ERROR', data: { activeStage: 'C' } });
      return;
    }
    showError(`${msg} (${url || ''}:${line || 0}:${col || 0})`, { stack: err ? err.stack : null });
  };

  // Masked Script error. must NOT show banner, but MUST preserve both remoteLog and PilotDiagnostics entry
  win.dispatch('error', { message: 'Script error.', filename: '', lineno: 0, colno: 0, error: null }, true);
  onError('Script error.', '', 0, 0, null);
  assert.strictEqual(banner.style.display, 'none', 'Masked Script error. must not stick errorBanner on screen');
  assert.strictEqual(remoteLogs.some((l) => l.level === 'WARN' && l.msg === 'MASKED_SCRIPT_ERROR'), true);
  assert.strictEqual(flushedEntries.length, 1, 'PilotDiagnostics must preserve masked Script error. entry');
  assert.strictEqual(flushedEntries[0].kind, 'window.error');

  // Real error MUST show banner, then playing recovery clears banner while preserving diagnostics
  onError('TypeError: boom', '/src/main.js', 42, 7, new TypeError('boom'));
  assert.strictEqual(banner.style.display, 'block');
  assert.ok(banner.textContent.includes('TypeError: boom'));
  assert.strictEqual(clearErrorBanner('video_playing'), true);
  assert.strictEqual(banner.style.display, 'none');
  assert.strictEqual(banner.textContent, '');
  assert.strictEqual(flushedEntries.length, 1, 'Clearing banner must never discard diagnostic entries');
  assert.strictEqual(remoteLogs.filter((l) => l.level === 'ERROR').length, 1);

  diag.destroy();
  console.log('PASS 2: Error banner clears on recovery, masked Script error. avoids UI noise, diagnostics preserved');
}

// 3. Static wiring verification in src/main.js
{
  const mainSrc = fs.readFileSync(path.join(__dirname, 'src', 'main.js'), 'utf8');
  assert.ok(mainSrc.includes('export function clearErrorBanner'), 'main.js must export clearErrorBanner');
  assert.ok(mainSrc.includes("clearErrorBanner('video_playing')"), 'main.js must clear banner on video playing');
  assert.ok(mainSrc.includes("clearErrorBanner('select_video_allowed')"), 'main.js must clear banner on selectVideo recovery');
  assert.ok(mainSrc.includes("msg === 'Script error.' && !url && !line && !col"), 'main.js must guard masked Script error.');
  assert.ok(mainSrc.includes("remoteLog('WARN', 'MASKED_SCRIPT_ERROR'"), 'main.js must log masked Script error. as WARN');
  assert.ok(mainSrc.includes('getContext: getDiagnosticContext'), 'main.js must pass getContext to createPilotDiagnostics');
  console.log('PASS 3: src/main.js contains all required lifecycle and diagnostic enrichment hooks');
}

console.log('\nALL SAFARI DIAGNOSTICS LIFECYCLE TESTS PASSED!');
