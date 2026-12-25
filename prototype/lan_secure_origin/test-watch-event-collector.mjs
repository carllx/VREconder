// ============================================================================
// Verification Suite for Real Player Watch Events Collector
// ============================================================================
import assert from 'node:assert/strict';
import {
  WatchEventCollector,
  WATCH_EVENT_TYPE,
  TRIAL_EFFECTIVE_THRESHOLD_PARAMS,
  computeTrialEffectiveThresholdMs
} from './src/media/watch-event-collector.js';
import { MediaController } from './src/media/playback.js';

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

class MockVideoElement {
  constructor() {
    this.src = '';
    this.currentTime = 0;
    this.duration = 120;
    this.paused = true;
    this.readyState = 4;
    this.networkState = 1;
    this.videoWidth = 1920;
    this.videoHeight = 1080;
    this.error = null;
    this.listeners = {};
  }
  addEventListener(type, fn) {
    if (!this.listeners[type]) this.listeners[type] = [];
    this.listeners[type].push(fn);
  }
  removeEventListener(type, fn) {
    if (!this.listeners[type]) return;
    this.listeners[type] = this.listeners[type].filter(l => l !== fn);
  }
  emit(type, evt = {}) {
    for (const fn of (this.listeners[type] || [])) {
      fn({ type, ...evt });
    }
  }
  removeAttribute(attr) { if (attr === 'src') this.src = ''; }
  load() { this.currentTime = 0; }
  play() { this.paused = false; return Promise.resolve(); }
  pause() { this.paused = true; }
}

class MockDocument {
  constructor() {
    this.hidden = false;
    this.visibilityState = 'visible';
    this.listeners = {};
  }
  addEventListener(type, fn) {
    if (!this.listeners[type]) this.listeners[type] = [];
    this.listeners[type].push(fn);
  }
  removeEventListener(type, fn) {
    if (!this.listeners[type]) return;
    this.listeners[type] = this.listeners[type].filter(l => l !== fn);
  }
  setHidden(hidden) {
    this.hidden = Boolean(hidden);
    this.visibilityState = this.hidden ? 'hidden' : 'visible';
    for (const fn of (this.listeners.visibilitychange || [])) fn({ type: 'visibilitychange' });
  }
}

class MockWindow {
  constructor(documentObj = null) {
    this.listeners = {};
    this.document = documentObj;
  }
  addEventListener(type, fn) {
    if (!this.listeners[type]) this.listeners[type] = [];
    this.listeners[type].push(fn);
  }
  removeEventListener(type, fn) {
    if (!this.listeners[type]) return;
    this.listeners[type] = this.listeners[type].filter(l => l !== fn);
  }
  emit(type) {
    for (const fn of (this.listeners[type] || [])) fn({ type });
  }
}

function createMockFetch(responder) {
  const calls = [];
  const fetchFn = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, init, body });
    return responder(body, calls.length, init);
  };
  return { fetchFn, calls };
}

console.log('=== RUNNING WATCH EVENT COLLECTOR TEST SUITE ===\n');

await test('1. Inactive by default when enabled is omitted or false', async () => {
  const { fetchFn, calls } = createMockFetch(() => ({ ok: true, status: 200 }));
  const collector = new WatchEventCollector({ fetchFn, windowObj: new MockWindow() });
  assert.equal(collector.enabled, false);

  const video = new MockVideoElement();
  const ctrl = new MediaController(video, null, {
    syncAdmissionBypass: true,
    watchCollector: collector
  });
  await ctrl.selectVideo('4K/sample.mp4');
  video.emit('play');
  video.emit('timeupdate');
  video.emit('pause');
  video.emit('ended');

  assert.equal(calls.length, 0);
  assert.equal(collector.activeWatchMs, 0);
  assert.equal(collector.getQueueLength(), 0);
});

await test('2. Full lifecycle via MediaController: OPEN, PLAY, throttled WATCH_TICK, PAUSE, SEEK, STALL, ENDED, pagehide CLOSE', async () => {
  let now = 1_000_000;
  const mockWin = new MockWindow();
  const { fetchFn, calls } = createMockFetch(() => ({ ok: true, status: 200 }));
  const collector = new WatchEventCollector({
    enabled: true,
    sessionId: 'sess-lifecycle',
    tickIntervalMs: 5000,
    nowFn: () => now,
    fetchFn,
    windowObj: mockWin
  });

  const video = new MockVideoElement();
  const ctrl = new MediaController(video, null, { syncAdmissionBypass: true });
  ctrl.attachWatchCollector(collector);

  await ctrl.selectVideo('4K/videoA.mp4');
  now += 100;
  video.emit('play');

  // Below 5000ms throttle -> no WATCH_TICK yet
  now += 3000;
  video.currentTime = 3;
  video.emit('timeupdate');
  assert.equal(calls.filter(c => c.body.type === WATCH_EVENT_TYPE.WATCH_TICK).length, 0);

  // Cross 5000ms throttle -> WATCH_TICK emitted with 5500ms
  now += 2500;
  video.currentTime = 5.5;
  video.emit('timeupdate');

  // Pause after 1000ms more active playback (flushes 1000ms tick then PAUSE)
  now += 1000;
  video.currentTime = 6.5;
  video.emit('pause');

  // Spend 10000ms paused -> must NOT count
  now += 10000;
  video.emit('timeupdate');

  // Resume play
  video.emit('play');
  now += 2000;

  // Seek from 6.5s to 300s (takes 4000ms) -> 2000ms flushed before SEEK_START, 4000ms excluded
  video.currentTime = 8.5;
  video.emit('seeking');
  now += 4000;
  video.currentTime = 300;
  video.emit('seeked');

  // Stall for 6000ms -> excluded
  now += 1500;
  video.currentTime = 301.5;
  video.emit('waiting');
  now += 6000;
  video.emit('canplay');

  // Play 1000ms then ENDED
  now += 1000;
  video.currentTime = 302.5;
  video.emit('ended');

  // Re-open same or new stream and trigger pagehide -> CLOSE with keepalive: true
  now += 100;
  await ctrl.selectVideo('4K/videoB.mp4');
  now += 500;
  video.emit('play');
  now += 1200;
  video.currentTime = 1.2;
  mockWin.emit('pagehide');

  await new Promise(r => setTimeout(r, 10));

  const stream1Events = calls.filter(c => c.body.assetId === '4K/videoA.mp4').map(c => c.body);
  const types1 = stream1Events.map(e => e.type);
  assert.deepEqual(types1, [
    'OPEN', 'PLAY', 'WATCH_TICK', 'WATCH_TICK', 'PAUSE',
    'PLAY', 'WATCH_TICK', 'SEEK_START', 'SEEK_END',
    'WATCH_TICK', 'STALL_START', 'STALL_END', 'ENDED', 'CLOSE'
  ]);

  // Verify monotonic seq on stream 1
  assert.deepEqual(stream1Events.map(e => e.seq), stream1Events.map((_, i) => i));

  // Active watch time for stream 1: 5500 + 1000 + 2000 + 1500 + 1000 = 11000ms
  const totalDelta1 = stream1Events.reduce((sum, e) => sum + (e.activeDeltaMs || 0), 0);
  assert.equal(totalDelta1, 11000);

  // Verify pagehide CLOSE on stream 2 used keepalive: true
  const closeCall = calls.find(c => c.body.assetId === '4K/videoB.mp4' && c.body.type === 'CLOSE');
  assert.ok(closeCall, 'Expected CLOSE event on pagehide');
  assert.equal(closeCall.init.keepalive, true);
  assert.equal(closeCall.body.activeDeltaMs, 1200);

  collector.destroy();
});

await test('3. Seek jumps do NOT inflate activeDeltaMs', async () => {
  let now = 2_000_000;
  const { fetchFn, calls } = createMockFetch(() => ({ ok: true, status: 200 }));
  const collector = new WatchEventCollector({
    enabled: true,
    sessionId: 'sess-seek',
    tickIntervalMs: 5000,
    nowFn: () => now,
    fetchFn,
    windowObj: new MockWindow()
  });

  collector.open('4K/long.mp4', 1, { durationSeconds: 3600 });
  collector.onPlay();
  now += 1000;
  collector.onSeeking();
  // Huge currentTime jump + 30s spent scrubbing
  now += 30_000;
  collector.onTimeUpdate(2500);
  collector.onSeeked();
  now += 5000;
  collector.onTimeUpdate(2505);

  await collector.flush();

  const totalDelta = calls.reduce((sum, c) => sum + (c.body.activeDeltaMs || 0), 0);
  assert.equal(totalDelta, 6000);
  assert.equal(collector.activeWatchMs, 6000);
});

await test('4. Generation switching isolates streams and resets seq & activeWatchMs', async () => {
  let now = 3_000_000;
  const { fetchFn, calls } = createMockFetch(() => ({ ok: true, status: 200 }));
  const collector = new WatchEventCollector({
    enabled: true,
    sessionId: 'sess-gen',
    nowFn: () => now,
    fetchFn,
    windowObj: new MockWindow()
  });

  const video = new MockVideoElement();
  const ctrl = new MediaController(video, null, {
    syncAdmissionBypass: true,
    watchCollector: collector
  });

  await ctrl.selectVideo('4K/one.mp4');
  now += 100;
  video.emit('play');
  now += 2000;
  video.currentTime = 2;

  await ctrl.selectVideo('4K/two.mp4');
  now += 100;
  video.emit('play');
  now += 1500;
  video.currentTime = 1.5;
  collector.close();

  await new Promise(r => setTimeout(r, 10));

  const gen1 = calls.filter(c => c.body.generation === 1).map(c => c.body);
  const gen2 = calls.filter(c => c.body.generation === 2).map(c => c.body);

  assert.equal(gen1[0].assetId, '4K/one.mp4');
  assert.equal(gen1[gen1.length - 1].type, 'CLOSE');
  assert.equal(gen1.reduce((s, e) => s + (e.activeDeltaMs || 0), 0), 2000);

  assert.equal(gen2[0].assetId, '4K/two.mp4');
  assert.equal(gen2[0].seq, 0);
  assert.equal(gen2.reduce((s, e) => s + (e.activeDeltaMs || 0), 0), 1500);
});

await test('5. Failed HTTP reporting never throws and retries with the SAME eventId', async () => {
  let now = 4_000_000;
  let shouldFail = true;
  let failMode = 'network';

  const sentBodies = [];
  const fetchFn = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (shouldFail) {
      if (failMode === 'network') throw new Error('ECONNREFUSED');
      return { ok: false, status: 503 };
    }
    sentBodies.push(body);
    return { ok: true, status: 200 };
  };

  const collector = new WatchEventCollector({
    enabled: true,
    sessionId: 'sess-retry',
    maxQueueSize: 5,
    nowFn: () => now,
    fetchFn,
    windowObj: new MockWindow()
  });

  // Network error on OPEN & PLAY -> queued without throwing
  const openEvt = collector.open('4K/retry.mp4', 1);
  now += 1000;
  const playEvt = collector.onPlay();
  await collector.flush();
  assert.equal(collector.getQueueLength(), 2);

  // HTTP 503 on WATCH_TICK -> still queued, never throws
  failMode = 'http503';
  now += 6000;
  const tickEvt = collector.onTimeUpdate(6);
  const flushFail = await collector.flush();
  assert.equal(flushFail.sent, 0);
  assert.equal(collector.getQueueLength(), 3);

  // Recover -> retries with exact same eventIds
  shouldFail = false;
  const flushOk = await collector.flush();
  assert.equal(flushOk.sent, 3);
  assert.equal(collector.getQueueLength(), 0);

  assert.deepEqual(
    sentBodies.map(b => b.eventId),
    [openEvt.eventId, playEvt.eventId, tickEvt.eventId]
  );

  // Verify bounded queue cap
  shouldFail = true;
  for (let i = 0; i < 8; i++) {
    collector.open(`4K/cap-${i}.mp4`, i + 1);
  }
  assert.ok(collector.getQueueLength() <= 5, 'Queue must remain bounded by maxQueueSize');
});

await test('6. Trial threshold helper for >5s, <=5s, and unknown duration (30000ms)', () => {
  assert.equal(TRIAL_EFFECTIVE_THRESHOLD_PARAMS.unknownDurationThresholdMs, 30000);

  // > 5s: clamp(floor(duration * 1000 * 0.25), 5000, 30000)
  assert.equal(computeTrialEffectiveThresholdMs(6), 5000);     // floor(1500) -> clamped to 5000
  assert.equal(computeTrialEffectiveThresholdMs(20), 5000);    // 5000
  assert.equal(computeTrialEffectiveThresholdMs(60), 15000);   // 15000
  assert.equal(computeTrialEffectiveThresholdMs(120), 30000);  // 30000
  assert.equal(computeTrialEffectiveThresholdMs(600), 30000);  // clamped to 30000

  // <= 5s (> 0): floor(duration * 1000 * 0.80)
  assert.equal(computeTrialEffectiveThresholdMs(5), 4000);
  assert.equal(computeTrialEffectiveThresholdMs(3), 2400);
  assert.equal(computeTrialEffectiveThresholdMs(1.25), 1000);

  // Unknown / invalid / <= 0: 30000ms
  assert.equal(computeTrialEffectiveThresholdMs(null), 30000);
  assert.equal(computeTrialEffectiveThresholdMs(undefined), 30000);
  assert.equal(computeTrialEffectiveThresholdMs(0), 30000);
  assert.equal(computeTrialEffectiveThresholdMs(-10), 30000);
  assert.equal(computeTrialEffectiveThresholdMs(NaN), 30000);
  assert.equal(computeTrialEffectiveThresholdMs(Infinity), 30000);
});

await test('7. Media-time progression: 10s normal play, 10s pause, 30s seek jump, frozen frame = 0ms', async () => {
  let now = 5_000_000;
  const { fetchFn, calls } = createMockFetch(() => ({ ok: true, status: 200 }));
  const collector = new WatchEventCollector({
    enabled: true,
    sessionId: 'sess-media-time',
    tickIntervalMs: 5000,
    nowFn: () => now,
    fetchFn,
    windowObj: new MockWindow()
  });

  collector.open('4K/movie.mp4', 1, { durationSeconds: 600 });
  collector.onPlay();

  // 10s normal play (5s + 5s)
  now += 5000;
  collector.onTimeUpdate(5);
  now += 5000;
  collector.onTimeUpdate(10);
  assert.equal(collector.activeWatchMs, 10000);

  // 10s pause -> 0ms added
  collector.onPause();
  now += 10000;
  collector.onTimeUpdate(10);
  assert.equal(collector.activeWatchMs, 10000);

  // Resume, then 30s seek jump -> 0ms added for the jump
  collector.onPlay();
  collector.onSeeking();
  now += 30000;
  collector.onTimeUpdate(40);
  collector.onSeeked();
  assert.equal(collector.activeWatchMs, 10000);

  // Frozen frame (currentTime stays at 40 for 12s) -> 0ms added
  collector.onTimeUpdate(40);
  now += 6000;
  collector.onTimeUpdate(40);
  now += 6000;
  collector.onTimeUpdate(40);
  assert.equal(collector.activeWatchMs, 10000);

  // Legacy no-arg onTimeUpdate() still works when currentTime === undefined
  now += 5000;
  collector.onTimeUpdate();
  assert.equal(collector.activeWatchMs, 15000);

  await collector.flush();
  const totalDelta = calls.reduce((sum, c) => sum + (c.body.activeDeltaMs || 0), 0);
  assert.equal(totalDelta, 15000);
});

await test('8. Continuous loop across durationSeconds (0.5s synthetic clip) & frozen loop guard', async () => {
  let now = 6_000_000;
  const { fetchFn, calls } = createMockFetch(() => ({ ok: true, status: 200 }));
  const collector = new WatchEventCollector({
    enabled: true,
    sessionId: 'sess-loop',
    tickIntervalMs: 500,
    nowFn: () => now,
    fetchFn,
    windowObj: new MockWindow()
  });

  collector.open('pilot-file-1', 1, { durationSeconds: 0.5 });
  collector.onPlay();

  // Play 0.0 -> 0.4s (400ms)
  now += 400;
  collector.onTimeUpdate(0.4);
  // Wrap across 0.5s boundary: 0.4 -> 0.5 -> 0.2s = 0.3s (300ms)
  now += 300;
  collector.onTimeUpdate(0.2);
  assert.equal(collector.activeWatchMs, 700);

  // Frozen at 0.2s for 60s (simulating stalled iPhone loop) -> 0ms added
  for (let i = 0; i < 6; i++) {
    now += 10000;
    collector.onTimeUpdate(0.2);
  }
  assert.equal(collector.activeWatchMs, 700);

  collector.close();
  await collector.flush();
  const totalDelta = calls.reduce((sum, c) => sum + (c.body.activeDeltaMs || 0), 0);
  assert.equal(totalDelta, 700);
});

await test('9. Background / lock screen (visibilitychange hidden -> 0ms) & pagehide / reopen restore', async () => {
  let now = 7_000_000;
  const mockDoc = new MockDocument();
  const mockWin = new MockWindow(mockDoc);
  const { fetchFn, calls } = createMockFetch(() => ({ ok: true, status: 200 }));
  const collector = new WatchEventCollector({
    enabled: true,
    sessionId: 'sess-vis',
    tickIntervalMs: 5000,
    nowFn: () => now,
    fetchFn,
    windowObj: mockWin
  });

  collector.open('pilot-file-2', 1, { durationSeconds: 120 });
  collector.onPlay();

  // 2s active play before screen lock
  now += 2000;
  collector.onTimeUpdate(2);

  // Screen locked / tab backgrounded -> flushes 2000ms, ignores 600s hidden time
  mockDoc.setHidden(true);
  assert.equal(collector.activeWatchMs, 2000);
  now += 600_000;
  collector.onTimeUpdate(2);
  assert.equal(collector.activeWatchMs, 2000);

  // Unlock / return visible -> resets baseline, 3s more play
  mockDoc.setHidden(false);
  now += 3000;
  collector.onTimeUpdate(5);
  now += 2000;
  collector.onTimeUpdate(7);
  assert.equal(collector.activeWatchMs, 7000);

  // Pagehide closes stream, then page restore reopens new generation cleanly
  mockWin.emit('pagehide');
  assert.equal(collector.isOpen, false);

  now += 5000;
  collector.open('pilot-file-2', 2, { durationSeconds: 120 });
  assert.equal(collector.activeWatchMs, 0);
  assert.equal(collector.seq, 1); // OPEN is seq 0
  collector.onPlay();
  now += 1500;
  collector.onTimeUpdate(1.5);
  collector.close();

  await collector.flush();
  const gen1Total = calls.filter(c => c.body.generation === 1).reduce((s, c) => s + (c.body.activeDeltaMs || 0), 0);
  const gen2Total = calls.filter(c => c.body.generation === 2).reduce((s, c) => s + (c.body.activeDeltaMs || 0), 0);
  assert.equal(gen1Total, 7000);
  assert.equal(gen2Total, 1500);

  collector.destroy();
});

await test('10. Regression: frozen/zero media time never credits wall-clock tail across all settlement points', async () => {
  let now = 8_000_000;
  const mockDoc = new MockDocument();
  const mockWin = new MockWindow(mockDoc);
  const { fetchFn } = createMockFetch(() => ({ ok: true, status: 200 }));

  // 10a. Exact bug repro: 30s video OPEN -> PLAY -> onTimeUpdate(0) -> +8000ms -> onPause() === 0
  const c1 = new WatchEventCollector({ enabled: true, nowFn: () => now, fetchFn, windowObj: mockWin });
  c1.open('30s-stuck.mp4', 1, { durationSeconds: 30 });
  c1.onPlay();
  c1.onTimeUpdate(0);
  now += 8000;
  c1.onPause();
  assert.equal(c1.activeWatchMs, 0);

  // 10b. Settlement points with stuck media time (0s, and frozen 4s via getMediaTimeFn) credit 0 tail
  let mediaTime = 0;
  const c2 = new WatchEventCollector({
    enabled: true, nowFn: () => now, fetchFn, windowObj: mockWin, getMediaTimeFn: () => mediaTime
  });
  for (const settle of [
    () => c2.onSeeking(),
    () => c2.onStallStart(),
    () => c2.onEnded(),
    () => mockDoc.setHidden(true),
    () => mockWin.emit('pagehide'),
    () => c2.close()
  ]) {
    mockDoc.hidden = false;
    mockDoc.visibilityState = 'visible';
    c2.open('30s-settle.mp4', 1, { durationSeconds: 30 });
    c2.onPlay();
    c2.onTimeUpdate(0);
    now += 8000;
    settle();
    assert.equal(c2.activeWatchMs, 0);
  }

  // 10c. Genuine progression 0 -> 4 -> 8 -> onPause(10) credits 10000ms; frozen +8000ms after resume credits 0
  c2.open('30s-advance.mp4', 2, { durationSeconds: 30 });
  c2.onPlay();
  now += 4000; mediaTime = 4; c2.onTimeUpdate(4);
  now += 4000; mediaTime = 8; c2.onTimeUpdate(8);
  now += 2000; mediaTime = 10; c2.onPause(10);
  assert.equal(c2.activeWatchMs, 10000);
  c2.onPlay();
  now += 8000; // mediaTime still 10
  c2.onPause();
  assert.equal(c2.activeWatchMs, 10000);

  c1.destroy();
  c2.destroy();
});

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
