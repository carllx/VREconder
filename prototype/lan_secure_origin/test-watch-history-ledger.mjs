import assert from 'node:assert/strict';
import {
  HISTORY_STATUS,
  WATCH_EVENT_TYPE,
  DEFAULT_TEST_EFFECTIVE_THRESHOLD_MS,
  DEFAULT_TEST_MAX_TICK_MS,
  createWatchHistoryLedger,
  toVerifiedHistoryMap
} from './src/telemetry/watch-history-ledger.mjs';
import { mapStashGraphQLResponse } from './src/catalog/stash-graphql-mapper.mjs';

let passed = 0;
let failed = 0;

function runTest(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed++;
    console.error(`  [FAIL] ${name}`);
    console.error(err);
  }
}

console.log('=== RUNNING TICKET 34.4 WATCH HISTORY LEDGER TEST SUITE ===\n');

runTest('1. Initial state and HISTORY_STATUS enum', () => {
  assert.deepEqual(HISTORY_STATUS, {
    UNKNOWN: 'UNKNOWN',
    CONFIRMED_ZERO: 'CONFIRMED_ZERO',
    PLAYED: 'PLAYED'
  });
  const ledger = createWatchHistoryLedger();
  const snap = ledger.getAssetHistory('asset-1');
  assert.equal(snap.historyStatus, HISTORY_STATUS.UNKNOWN);
  assert.equal(snap.effectivePlayCount, 0);
  assert.equal(snap.totalWatchMs, 0);
  assert.equal(snap.totalWatchSeconds, 0);
  assert.equal(snap.lastPlayedAt, null);
});

runTest('2. OPEN and SELECT never increment play count, add watch time, set lastPlayedAt, or leave UNKNOWN', () => {
  const ledger = createWatchHistoryLedger();
  const r1 = ledger.recordEvent({
    eventId: 'ev-open-1',
    sessionId: 'sess-1',
    generation: 1,
    assetId: 'asset-open',
    type: WATCH_EVENT_TYPE.OPEN,
    seq: 1,
    timestamp: 1700000000000,
    activeDeltaMs: 10000
  });
  const r2 = ledger.recordEvent({
    eventId: 'ev-select-1',
    sessionId: 'sess-1',
    generation: 1,
    assetId: 'asset-open',
    type: WATCH_EVENT_TYPE.SELECT,
    seq: 2,
    timestamp: 1700000005000,
    activeDeltaMs: 10000
  });

  assert.equal(r1.accepted, true);
  assert.equal(r2.accepted, true);
  assert.equal(r1.appliedDeltaMs, 0);
  assert.equal(r2.appliedDeltaMs, 0);

  const hist = ledger.getAssetHistory('asset-open');
  assert.equal(hist.historyStatus, HISTORY_STATUS.UNKNOWN);
  assert.equal(hist.effectivePlayCount, 0);
  assert.equal(hist.totalWatchMs, 0);
  assert.equal(hist.totalWatchSeconds, 0);
  assert.equal(hist.lastPlayedAt, null);
});

runTest('3. PAUSE, SEEK_START/SEEK_END, STALL_START/STALL_END never inflate watch time & exact ms accumulation', () => {
  const ledger = createWatchHistoryLedger({ effectiveThresholdMs: 5000, maxTickMs: 10000 });

  ledger.recordEvent({
    eventId: 'e1', sessionId: 's1', generation: 1, assetId: 'a1',
    type: WATCH_EVENT_TYPE.PLAY, seq: 1, timestamp: 1000
  });
  ledger.recordEvent({
    eventId: 'e2', sessionId: 's1', generation: 1, assetId: 'a1',
    type: WATCH_EVENT_TYPE.WATCH_TICK, seq: 2, timestamp: 1500, activeDeltaMs: 499
  });
  ledger.recordEvent({
    eventId: 'e3', sessionId: 's1', generation: 1, assetId: 'a1',
    type: WATCH_EVENT_TYPE.PAUSE, seq: 3, timestamp: 2000, activeDeltaMs: 9999
  });
  // Tick while paused (seq 4 >= lastBlockedSeq 3) must not add time
  ledger.recordEvent({
    eventId: 'e4', sessionId: 's1', generation: 1, assetId: 'a1',
    type: WATCH_EVENT_TYPE.WATCH_TICK, seq: 4, timestamp: 2500, activeDeltaMs: 3000
  });
  ledger.recordEvent({
    eventId: 'e5', sessionId: 's1', generation: 1, assetId: 'a1',
    type: WATCH_EVENT_TYPE.PLAY, seq: 5, timestamp: 3000
  });
  ledger.recordEvent({
    eventId: 'e6', sessionId: 's1', generation: 1, assetId: 'a1',
    type: WATCH_EVENT_TYPE.SEEK_START, seq: 6, timestamp: 3100, activeDeltaMs: 5000
  });
  ledger.recordEvent({
    eventId: 'e7', sessionId: 's1', generation: 1, assetId: 'a1',
    type: WATCH_EVENT_TYPE.SEEK_END, seq: 7, timestamp: 3200, activeDeltaMs: 5000
  });
  ledger.recordEvent({
    eventId: 'e8', sessionId: 's1', generation: 1, assetId: 'a1',
    type: WATCH_EVENT_TYPE.STALL_START, seq: 8, timestamp: 3300, activeDeltaMs: 5000
  });
  ledger.recordEvent({
    eventId: 'e9', sessionId: 's1', generation: 1, assetId: 'a1',
    type: WATCH_EVENT_TYPE.STALL_END, seq: 9, timestamp: 3400, activeDeltaMs: 5000
  });
  // Add 500ms -> totalWatchMs = 999ms -> totalWatchSeconds = 0
  ledger.recordEvent({
    eventId: 'e10', sessionId: 's1', generation: 1, assetId: 'a1',
    type: WATCH_EVENT_TYPE.WATCH_TICK, seq: 10, timestamp: 3900, activeDeltaMs: 500
  });

  let hist = ledger.getAssetHistory('a1');
  assert.equal(hist.totalWatchMs, 999);
  assert.equal(hist.totalWatchSeconds, 0);
  assert.equal(hist.historyStatus, HISTORY_STATUS.CONFIRMED_ZERO);
  assert.equal(hist.effectivePlayCount, 0);

  // Add 1ms -> totalWatchMs = 1000ms -> totalWatchSeconds = 1
  ledger.recordEvent({
    eventId: 'e11', sessionId: 's1', generation: 1, assetId: 'a1',
    type: WATCH_EVENT_TYPE.WATCH_TICK, seq: 11, timestamp: 3901, activeDeltaMs: 1
  });

  hist = ledger.getAssetHistory('a1');
  assert.equal(hist.totalWatchMs, 1000);
  assert.equal(hist.totalWatchSeconds, 1);
});

runTest('4. eventId idempotency: duplicate eventId is a no-op with deduplicated: true', () => {
  const ledger = createWatchHistoryLedger({ effectiveThresholdMs: 2000 });
  const ev = {
    eventId: 'dup-id-1',
    sessionId: 's1',
    generation: 1,
    assetId: 'a1',
    type: WATCH_EVENT_TYPE.WATCH_TICK,
    seq: 1,
    timestamp: 10000,
    activeDeltaMs: 2500
  };
  const first = ledger.recordEvent(ev);
  const second = ledger.recordEvent(ev);

  assert.equal(first.accepted, true);
  assert.equal(first.deduplicated, false);
  assert.equal(second.accepted, false);
  assert.equal(second.deduplicated, true);
  assert.equal(second.reason, 'DUPLICATE_EVENT_ID');

  const hist = ledger.getAssetHistory('a1');
  assert.equal(hist.totalWatchMs, 2500);
  assert.equal(hist.effectivePlayCount, 1);
  assert.equal(ledger.getStats().deduplicatedEvents, 1);
});

runTest('5. Isolation by (sessionId, generation, assetId)', () => {
  const ledger = createWatchHistoryLedger({ effectiveThresholdMs: 1000 });

  // Same sessionId & generation, different assetId
  ledger.recordEvent({
    eventId: 'iso-1', sessionId: 's1', generation: 1, assetId: 'asset-A',
    type: WATCH_EVENT_TYPE.WATCH_TICK, seq: 1, timestamp: 1000, activeDeltaMs: 600
  });
  ledger.recordEvent({
    eventId: 'iso-2', sessionId: 's1', generation: 1, assetId: 'asset-B',
    type: WATCH_EVENT_TYPE.WATCH_TICK, seq: 1, timestamp: 1000, activeDeltaMs: 1200
  });

  assert.equal(ledger.getAssetHistory('asset-A').effectivePlayCount, 0);
  assert.equal(ledger.getAssetHistory('asset-A').totalWatchMs, 600);
  assert.equal(ledger.getAssetHistory('asset-B').effectivePlayCount, 1);
  assert.equal(ledger.getAssetHistory('asset-B').totalWatchMs, 1200);

  // Same assetId & sessionId, different generation
  ledger.recordEvent({
    eventId: 'iso-3', sessionId: 's1', generation: 2, assetId: 'asset-A',
    type: WATCH_EVENT_TYPE.WATCH_TICK, seq: 1, timestamp: 2000, activeDeltaMs: 600
  });
  assert.equal(ledger.getAssetHistory('asset-A').totalWatchMs, 1200);
  // Neither generation reached 1000ms on its own!
  assert.equal(ledger.getAssetHistory('asset-A').effectivePlayCount, 0);

  // Same assetId & generation, different sessionId
  ledger.recordEvent({
    eventId: 'iso-4', sessionId: 's2', generation: 1, assetId: 'asset-A',
    type: WATCH_EVENT_TYPE.WATCH_TICK, seq: 1, timestamp: 3000, activeDeltaMs: 1000
  });
  assert.equal(ledger.getAssetHistory('asset-A').effectivePlayCount, 1);
  assert.equal(ledger.getAssetHistory('asset-A').totalWatchMs, 2200);
});

runTest('6. Out-of-order / late events across generations and within stream, plus maxTickMs bounding', () => {
  const ledger = createWatchHistoryLedger({ effectiveThresholdMs: 3000, maxTickMs: 2000 });

  // Newer generation arrives first
  ledger.recordEvent({
    eventId: 'g2-s1', sessionId: 's1', generation: 2, assetId: 'a1',
    type: WATCH_EVENT_TYPE.WATCH_TICK, seq: 1, timestamp: 5000, activeDeltaMs: 1500
  });
  // Out-of-order seq=5 arrives before seq=2 in generation 1
  ledger.recordEvent({
    eventId: 'g1-s5', sessionId: 's1', generation: 1, assetId: 'a1',
    type: WATCH_EVENT_TYPE.WATCH_TICK, seq: 5, timestamp: 3000, activeDeltaMs: 1000
  });
  // Late seq=2 from generation 1 arrives after generation 2 and after seq=5
  const late = ledger.recordEvent({
    eventId: 'g1-s2', sessionId: 's1', generation: 1, assetId: 'a1',
    type: WATCH_EVENT_TYPE.WATCH_TICK, seq: 2, timestamp: 2000, activeDeltaMs: 9999 // clamped to 2000
  });

  assert.equal(late.accepted, true);
  assert.equal(late.appliedDeltaMs, 2000);

  // Duplicate seq=2 in same (s1, 1) stream with new eventId is rejected/deduplicated
  const dupSeq = ledger.recordEvent({
    eventId: 'g1-s2-dup', sessionId: 's1', generation: 1, assetId: 'a1',
    type: WATCH_EVENT_TYPE.WATCH_TICK, seq: 2, timestamp: 2000, activeDeltaMs: 1000
  });
  assert.equal(dupSeq.accepted, false);
  assert.equal(dupSeq.deduplicated, true);
  assert.equal(dupSeq.reason, 'DUPLICATE_SEQ');

  const hist = ledger.getAssetHistory('a1');
  assert.equal(hist.totalWatchMs, 1500 + 1000 + 2000);
  assert.equal(hist.effectivePlayCount, 1); // gen 1 reached 3000ms, gen 2 has 1500ms
  assert.equal(hist.lastPlayedAt, 5000); // max timestamp preserved
});

runTest('7. Single play cap per (sessionId, generation) and configurable thresholdResolver', () => {
  const ledger = createWatchHistoryLedger({
    thresholdResolver: (durationSeconds) => {
      if (typeof durationSeconds === 'number' && durationSeconds < 10) return 1000;
      return 3000;
    },
    maxTickMs: 5000
  });

  // Multiple ticks in same (s1, 1) for short video -> cap at 1 play
  ledger.recordEvent({
    eventId: 'cap-1', sessionId: 's1', generation: 1, assetId: 'short-vid',
    durationSeconds: 5, type: WATCH_EVENT_TYPE.WATCH_TICK, seq: 1, timestamp: 1000, activeDeltaMs: 1000
  });
  ledger.recordEvent({
    eventId: 'cap-2', sessionId: 's1', generation: 1, assetId: 'short-vid',
    durationSeconds: 5, type: WATCH_EVENT_TYPE.WATCH_TICK, seq: 2, timestamp: 2000, activeDeltaMs: 5000
  });
  assert.equal(ledger.getAssetHistory('short-vid').effectivePlayCount, 1);
  assert.equal(ledger.getAssetHistory('short-vid').totalWatchMs, 6000);

  // New generation increments play count to 2
  ledger.recordEvent({
    eventId: 'cap-3', sessionId: 's1', generation: 2, assetId: 'short-vid',
    durationSeconds: 5, type: WATCH_EVENT_TYPE.WATCH_TICK, seq: 1, timestamp: 3000, activeDeltaMs: 1000
  });
  assert.equal(ledger.getAssetHistory('short-vid').effectivePlayCount, 2);
});

runTest('8. No auto-inheritance across files sharing filename, size, duration, or oshash', () => {
  const ledger = createWatchHistoryLedger({ effectiveThresholdMs: 1000 });
  ledger.recordEvent({
    eventId: 'id-1',
    sessionId: 's1',
    generation: 1,
    assetId: 'stash:inst1:file:100',
    filename: 'same_name.mp4',
    size: 12345678,
    durationSeconds: 600,
    oshash: 'deadbeef12345678',
    type: WATCH_EVENT_TYPE.WATCH_TICK,
    seq: 1,
    timestamp: 1000,
    activeDeltaMs: 2000
  });

  // Different assetId with identical filename/size/duration/oshash must remain UNKNOWN
  ledger.recordEvent({
    eventId: 'id-2',
    sessionId: 's1',
    generation: 2,
    assetId: 'stash:inst1:file:200',
    filename: 'same_name.mp4',
    size: 12345678,
    durationSeconds: 600,
    oshash: 'deadbeef12345678',
    type: WATCH_EVENT_TYPE.OPEN,
    seq: 1,
    timestamp: 2000
  });

  const h1 = ledger.getAssetHistory('stash:inst1:file:100');
  const h2 = ledger.getAssetHistory('stash:inst1:file:200');
  assert.equal(h1.historyStatus, HISTORY_STATUS.PLAYED);
  assert.equal(h1.effectivePlayCount, 1);
  assert.equal(h2.historyStatus, HISTORY_STATUS.UNKNOWN);
  assert.equal(h2.effectivePlayCount, 0);
  assert.equal(h2.totalWatchMs, 0);
  assert.equal(h2.lastPlayedAt, null);
});

runTest('9. toVerifiedHistoryMap(ledger) compatibility with Ticket 34.3 Mapper', () => {
  const ledger = createWatchHistoryLedger({ effectiveThresholdMs: 1000 });
  ledger.recordEvents([
    {
      eventId: 'm1', sessionId: 's1', generation: 1, assetId: 'stash:instA:file:1',
      type: WATCH_EVENT_TYPE.WATCH_TICK, seq: 1, timestamp: 1700000001000, activeDeltaMs: 2500
    },
    {
      eventId: 'm2', sessionId: 's1', generation: 1, assetId: 'stash:instA:file:2',
      type: WATCH_EVENT_TYPE.OPEN, seq: 1, timestamp: 1700000002000
    }
  ]);

  const verifiedMap = toVerifiedHistoryMap(ledger);
  assert.deepEqual(verifiedMap['stash:instA:file:1'], {
    hasVerifiedAssetHistory: true,
    historyStatus: HISTORY_STATUS.PLAYED,
    effectivePlayCount: 1,
    totalWatchSeconds: 2,
    lastPlayedAt: 1700000001000
  });
  assert.deepEqual(verifiedMap['stash:instA:file:2'], {
    hasVerifiedAssetHistory: true,
    historyStatus: HISTORY_STATUS.UNKNOWN,
    effectivePlayCount: 0,
    totalWatchSeconds: 0,
    lastPlayedAt: null
  });

  // Verify direct injection into mapStashGraphQLResponse
  const gqlPayload = {
    data: {
      findScenes: {
        scenes: [
          {
            id: 'scene-1',
            play_count: 99, // Must be ignored in favor of verifiedMap
            files: [
              { id: '1', path: '/media/vr/a.mp4', size: 1000, duration: 120 },
              { id: '2', path: '/media/vr/b.mp4', size: 2000, duration: 180 }
            ]
          }
        ]
      }
    }
  };
  const mapped = mapStashGraphQLResponse(gqlPayload, {
    instanceId: 'instA',
    rootAvailability: { root1: { basePath: '/media/vr', accessible: true } },
    verifiedHistoryByAssetId: verifiedMap
  });

  assert.equal(mapped.ok, true);
  assert.equal(mapped.items.length, 2);
  const item1 = mapped.items.find(i => i.assetId === 'stash:instA:file:1');
  const item2 = mapped.items.find(i => i.assetId === 'stash:instA:file:2');
  assert.equal(item1.historyStatus, HISTORY_STATUS.PLAYED);
  assert.equal(item1.effectivePlayCount, 1);
  assert.equal(item1.totalWatchSeconds, 2);
  assert.equal(item1.lastPlayedAt, 1700000001000);
  assert.equal(item2.historyStatus, HISTORY_STATUS.UNKNOWN);
  assert.equal(item2.effectivePlayCount, 0);
  assert.equal(item2.lastPlayedAt, null);
});

runTest('10. Deterministic replay across event permutations', () => {
  const events = [
    { eventId: 'r1', sessionId: 's1', generation: 1, assetId: 'a1', type: WATCH_EVENT_TYPE.WATCH_TICK, seq: 1, timestamp: 1000, activeDeltaMs: 1200 },
    { eventId: 'r2', sessionId: 's1', generation: 1, assetId: 'a1', type: WATCH_EVENT_TYPE.WATCH_TICK, seq: 2, timestamp: 2000, activeDeltaMs: 1300 },
    { eventId: 'r3', sessionId: 's1', generation: 2, assetId: 'a1', type: WATCH_EVENT_TYPE.WATCH_TICK, seq: 1, timestamp: 3000, activeDeltaMs: 2500 }
  ];

  const l1 = createWatchHistoryLedger({ effectiveThresholdMs: 2000 });
  const l2 = createWatchHistoryLedger({ effectiveThresholdMs: 2000 });

  l1.recordEvents(events);
  l2.recordEvents([events[2], events[0], events[1]]);

  assert.deepEqual(l1.getAllAssetHistories(), l2.getAllAssetHistories());
  assert.deepEqual(toVerifiedHistoryMap(l1), toVerifiedHistoryMap(l2));
  assert.equal(DEFAULT_TEST_EFFECTIVE_THRESHOLD_MS, 30000);
  assert.equal(DEFAULT_TEST_MAX_TICK_MS, 15000);
});

runTest('11. Browser [1,2,3,4] vs [1,3,2,4] permutation equivalence (PLAY/PAUSE/PLAY/WATCH_TICK)', () => {
  const events = {
    1: { eventId: 'b1', sessionId: 's1', generation: 1, seq: 1, assetId: 'a1', type: WATCH_EVENT_TYPE.PLAY, activeDeltaMs: 0, timestamp: 1001 },
    2: { eventId: 'b2', sessionId: 's1', generation: 1, seq: 2, assetId: 'a1', type: WATCH_EVENT_TYPE.PAUSE, activeDeltaMs: 0, timestamp: 1002 },
    3: { eventId: 'b3', sessionId: 's1', generation: 1, seq: 3, assetId: 'a1', type: WATCH_EVENT_TYPE.PLAY, activeDeltaMs: 0, timestamp: 1003 },
    4: { eventId: 'b4', sessionId: 's1', generation: 1, seq: 4, assetId: 'a1', type: WATCH_EVENT_TYPE.WATCH_TICK, activeDeltaMs: 1000, timestamp: 2003 }
  };
  const l1 = createWatchHistoryLedger({ effectiveThresholdMs: 1000 });
  const l2 = createWatchHistoryLedger({ effectiveThresholdMs: 1000 });
  for (const k of [1, 2, 3, 4]) l1.recordEvent(events[k]);
  for (const k of [1, 3, 2, 4]) l2.recordEvent(events[k]);

  const expected = {
    assetId: 'a1',
    historyStatus: HISTORY_STATUS.PLAYED,
    effectivePlayCount: 1,
    totalWatchMs: 1000,
    totalWatchSeconds: 1,
    lastPlayedAt: 2003
  };
  assert.deepEqual(l1.getAssetHistory('a1'), expected);
  assert.deepEqual(l2.getAssetHistory('a1'), expected);
});

runTest('12. PLAY 0ms does not set lastPlayedAt or turn UNKNOWN into CONFIRMED_ZERO', () => {
  const ledger = createWatchHistoryLedger({ effectiveThresholdMs: 1000 });
  const r1 = ledger.recordEvent({
    eventId: 'p0-1', sessionId: 's1', generation: 1, seq: 1, assetId: 'a-zero',
    type: WATCH_EVENT_TYPE.PLAY, activeDeltaMs: 0, timestamp: 5000
  });
  assert.equal(r1.accepted, true);
  assert.equal(r1.appliedDeltaMs, 0);

  let hist = ledger.getAssetHistory('a-zero');
  assert.equal(hist.historyStatus, HISTORY_STATUS.UNKNOWN);
  assert.equal(hist.lastPlayedAt, null);
  assert.equal(hist.totalWatchMs, 0);

  // Explicit CONFIRM_ZERO transitions UNKNOWN -> CONFIRMED_ZERO without setting lastPlayedAt
  ledger.recordEvent({
    eventId: 'p0-2', sessionId: 's1', generation: 1, seq: 2, assetId: 'a-zero',
    type: WATCH_EVENT_TYPE.CONFIRM_ZERO, timestamp: 6000
  });
  hist = ledger.getAssetHistory('a-zero');
  assert.equal(hist.historyStatus, HISTORY_STATUS.CONFIRMED_ZERO);
  assert.equal(hist.lastPlayedAt, null);
});

runTest('13. PAUSE/SEEK/STALL out-of-order permutations & missing seq gaps', () => {
  const events = [
    { eventId: 'o1', sessionId: 's1', generation: 1, seq: 1, assetId: 'a1', type: WATCH_EVENT_TYPE.PLAY, activeDeltaMs: 0, timestamp: 100 },
    { eventId: 'o2', sessionId: 's1', generation: 1, seq: 3, assetId: 'a1', type: WATCH_EVENT_TYPE.SEEK_START, timestamp: 200 },
    { eventId: 'o3', sessionId: 's1', generation: 1, seq: 5, assetId: 'a1', type: WATCH_EVENT_TYPE.WATCH_TICK, activeDeltaMs: 5000, timestamp: 300 }, // blocked by seek
    { eventId: 'o4', sessionId: 's1', generation: 1, seq: 7, assetId: 'a1', type: WATCH_EVENT_TYPE.SEEK_END, timestamp: 400 },
    { eventId: 'o5', sessionId: 's1', generation: 1, seq: 10, assetId: 'a1', type: WATCH_EVENT_TYPE.WATCH_TICK, activeDeltaMs: 800, timestamp: 500 },
    { eventId: 'o6', sessionId: 's1', generation: 1, seq: 12, assetId: 'a1', type: WATCH_EVENT_TYPE.STALL_START, timestamp: 600 },
    { eventId: 'o7', sessionId: 's1', generation: 1, seq: 14, assetId: 'a1', type: WATCH_EVENT_TYPE.WATCH_TICK, activeDeltaMs: 4000, timestamp: 700 }, // blocked by stall
    { eventId: 'o8', sessionId: 's1', generation: 1, seq: 15, assetId: 'a1', type: WATCH_EVENT_TYPE.STALL_END, timestamp: 800 },
    { eventId: 'o9', sessionId: 's1', generation: 1, seq: 20, assetId: 'a1', type: WATCH_EVENT_TYPE.WATCH_TICK, activeDeltaMs: 700, timestamp: 900 }
  ];

  const orders = [
    events,
    [...events].reverse(),
    [events[4], events[1], events[8], events[0], events[6], events[3], events[2], events[7], events[5]]
  ];

  for (const order of orders) {
    const ledger = createWatchHistoryLedger({ effectiveThresholdMs: 1200 });
    ledger.recordEvents(order);
    const hist = ledger.getAssetHistory('a1');
    assert.equal(hist.totalWatchMs, 1500);
    assert.equal(hist.effectivePlayCount, 1);
    assert.equal(hist.historyStatus, HISTORY_STATUS.PLAYED);
    assert.equal(hist.lastPlayedAt, 900);
  }
});

runTest('14. Bounded resource limits (maxSeenEventIds, maxEventsPerStream, maxStreams)', () => {
  const ledger = createWatchHistoryLedger({
    effectiveThresholdMs: 1000,
    maxSeenEventIds: 3,
    maxEventsPerStream: 3,
    maxStreams: 2
  });

  // 4 events in stream 1: seq 1 compacted into base, 3 retained in stream, 3 in seenEventIds
  for (let i = 1; i <= 4; i++) {
    ledger.recordEvent({
      eventId: `lim-${i}`, sessionId: 's1', generation: 1, seq: i, assetId: 'a1',
      type: WATCH_EVENT_TYPE.WATCH_TICK, activeDeltaMs: 400, timestamp: 1000 + i
    });
  }
  assert.equal(ledger.getStats().processedEvents, 3);
  assert.equal(ledger.hasProcessedEvent('lim-1'), false);
  assert.equal(ledger.hasProcessedEvent('lim-4'), true);
  assert.equal(ledger.getAssetHistory('a1').totalWatchMs, 1600);
  assert.equal(ledger.getAssetHistory('a1').effectivePlayCount, 1);

  // Replay of compacted seq 1 with new eventId is deduplicated, not double-counted
  const dupCompacted = ledger.recordEvent({
    eventId: 'lim-1-replay', sessionId: 's1', generation: 1, seq: 1, assetId: 'a1',
    type: WATCH_EVENT_TYPE.WATCH_TICK, activeDeltaMs: 400, timestamp: 1001
  });
  assert.equal(dupCompacted.deduplicated, true);
  assert.equal(dupCompacted.reason, 'DUPLICATE_SEQ');

  // Exceed maxStreams (2) -> oldest stream evicted while asset history is preserved
  ledger.recordEvent({
    eventId: 'st-2', sessionId: 's2', generation: 1, seq: 1, assetId: 'a2',
    type: WATCH_EVENT_TYPE.WATCH_TICK, activeDeltaMs: 1000, timestamp: 2000
  });
  ledger.recordEvent({
    eventId: 'st-3', sessionId: 's3', generation: 1, seq: 1, assetId: 'a3',
    type: WATCH_EVENT_TYPE.WATCH_TICK, activeDeltaMs: 1000, timestamp: 3000
  });
  assert.equal(ledger.getStats().activeStreams, 2);
  assert.equal(ledger.getStreamState('s1', 1, 'a1'), null);
  assert.equal(ledger.getAssetHistory('a1').totalWatchMs, 1600);
});

console.log('\n------------------------------------------------------------');
console.log(`WATCH HISTORY LEDGER TEST SUITE: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  process.exit(1);
}
