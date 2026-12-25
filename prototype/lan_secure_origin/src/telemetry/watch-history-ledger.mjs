/**
 * In-Memory File-Level Watch History Ledger Core
 * Ticket 34.4
 *
 * Pure, deterministic, in-memory ledger for tracking verified file-level
 * watch history keyed strictly by `assetId` and isolated by
 * `(sessionId, generation, assetId)`.
 *
 * NOTE: Default thresholds (`DEFAULT_TEST_EFFECTIVE_THRESHOLD_MS` and
 * `DEFAULT_TEST_MAX_TICK_MS`) are configurable test defaults only, NOT frozen
 * product constants.
 */

export const HISTORY_STATUS = Object.freeze({
  UNKNOWN: 'UNKNOWN',
  CONFIRMED_ZERO: 'CONFIRMED_ZERO',
  PLAYED: 'PLAYED'
});

export const WATCH_EVENT_TYPE = Object.freeze({
  OPEN: 'OPEN',
  SELECT: 'SELECT',
  PLAY: 'PLAY',
  WATCH_TICK: 'WATCH_TICK',
  PAUSE: 'PAUSE',
  SEEK_START: 'SEEK_START',
  SEEK_END: 'SEEK_END',
  STALL_START: 'STALL_START',
  STALL_END: 'STALL_END',
  ENDED: 'ENDED',
  CLOSE: 'CLOSE',
  CONFIRM_ZERO: 'CONFIRM_ZERO'
});

const VALID_EVENT_TYPES = new Set(Object.values(WATCH_EVENT_TYPE));
const NON_INFLATING_EVENTS = new Set([
  WATCH_EVENT_TYPE.OPEN,
  WATCH_EVENT_TYPE.SELECT,
  WATCH_EVENT_TYPE.PAUSE,
  WATCH_EVENT_TYPE.SEEK_START,
  WATCH_EVENT_TYPE.SEEK_END,
  WATCH_EVENT_TYPE.STALL_START,
  WATCH_EVENT_TYPE.STALL_END,
  WATCH_EVENT_TYPE.CONFIRM_ZERO
]);

// Configurable test defaults only — not frozen product constants.
export const DEFAULT_TEST_EFFECTIVE_THRESHOLD_MS = 30_000;
export const DEFAULT_TEST_MAX_TICK_MS = 15_000;

function isNonEmptyString(val) {
  return typeof val === 'string' && val.trim() !== '';
}

function normalizeGeneration(val) {
  if (typeof val === 'number' && Number.isFinite(val)) {
    return String(val);
  }
  if (typeof val === 'string' && val.trim() !== '') {
    return val.trim();
  }
  return null;
}

function normalizeTimestamp(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'number') {
    return Number.isFinite(val) && val >= 0 ? Math.trunc(val) : null;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (trimmed === '') return null;
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : null;
  }
  return null;
}

function makeStreamKey(sessionId, generation, assetId) {
  return `${sessionId}\u0000${generation}\u0000${assetId}`;
}

function createInitialAssetState(assetId) {
  return {
    assetId,
    historyStatus: HISTORY_STATUS.UNKNOWN,
    effectivePlayCount: 0,
    totalWatchMs: 0,
    lastPlayedAt: null
  };
}

function formatAssetSnapshot(state) {
  return {
    assetId: state.assetId,
    historyStatus: state.historyStatus,
    effectivePlayCount: state.effectivePlayCount,
    totalWatchMs: state.totalWatchMs,
    totalWatchSeconds: Math.trunc(state.totalWatchMs / 1000),
    lastPlayedAt: state.lastPlayedAt
  };
}

/**
 * Create an in-memory, deterministic file-level watch history ledger.
 *
 * @param {Object} [options]
 * @param {number} [options.effectiveThresholdMs] Configurable test default (30000ms)
 * @param {Function} [options.thresholdResolver] Optional (durationSeconds, ctx) => ms
 * @param {number} [options.maxTickMs] Configurable max activeDeltaMs per tick (15000ms)
 */
export function createWatchHistoryLedger(options = {}) {
  const effectiveThresholdMs = (
    typeof options.effectiveThresholdMs === 'number' &&
    Number.isFinite(options.effectiveThresholdMs) &&
    options.effectiveThresholdMs >= 0
  )
    ? options.effectiveThresholdMs
    : DEFAULT_TEST_EFFECTIVE_THRESHOLD_MS;

  const thresholdResolver = typeof options.thresholdResolver === 'function'
    ? options.thresholdResolver
    : null;

  const maxTickMs = (
    typeof options.maxTickMs === 'number' &&
    Number.isFinite(options.maxTickMs) &&
    options.maxTickMs >= 0
  )
    ? options.maxTickMs
    : DEFAULT_TEST_MAX_TICK_MS;

  const assets = new Map();
  const streams = new Map();
  const seenEventIds = new Set();

  let deduplicatedEvents = 0;
  let rejectedEvents = 0;

  function getOrCreateAsset(assetId) {
    let state = assets.get(assetId);
    if (!state) {
      state = createInitialAssetState(assetId);
      assets.set(assetId, state);
    }
    return state;
  }

  function getOrCreateStream(sessionId, generation, assetId) {
    const key = makeStreamKey(sessionId, generation, assetId);
    let stream = streams.get(key);
    if (!stream) {
      stream = {
        sessionId,
        generation,
        assetId,
        activeWatchMs: 0,
        playCounted: false,
        appliedSeqs: new Set(),
        isPaused: false,
        isSeeking: false,
        isStalled: false,
        lastBlockedSeq: -1
      };
      streams.set(key, stream);
    }
    return stream;
  }

  function resolveThresholdMs(event, sessionId, generation, assetId) {
    if (!thresholdResolver) {
      return effectiveThresholdMs;
    }
    const durationSeconds = (
      typeof event.durationSeconds === 'number' &&
      Number.isFinite(event.durationSeconds) &&
      event.durationSeconds >= 0
    )
      ? event.durationSeconds
      : null;
    const resolved = thresholdResolver(durationSeconds, { assetId, sessionId, generation });
    if (typeof resolved === 'number' && Number.isFinite(resolved) && resolved >= 0) {
      return resolved;
    }
    return effectiveThresholdMs;
  }

  function buildResult({
    accepted,
    deduplicated,
    reason,
    assetState,
    appliedDeltaMs = 0,
    stream = null
  }) {
    const snap = assetState ? formatAssetSnapshot(assetState) : null;
    return {
      accepted,
      deduplicated,
      reason,
      assetId: snap ? snap.assetId : null,
      historyStatus: snap ? snap.historyStatus : HISTORY_STATUS.UNKNOWN,
      effectivePlayCount: snap ? snap.effectivePlayCount : 0,
      totalWatchMs: snap ? snap.totalWatchMs : 0,
      totalWatchSeconds: snap ? snap.totalWatchSeconds : 0,
      lastPlayedAt: snap ? snap.lastPlayedAt : null,
      appliedDeltaMs,
      streamActiveWatchMs: stream ? stream.activeWatchMs : 0,
      playCountedInStream: stream ? stream.playCounted : false
    };
  }

  function recordEvent(event) {
    if (!event || typeof event !== 'object') {
      rejectedEvents++;
      return buildResult({ accepted: false, deduplicated: false, reason: 'INVALID_EVENT', assetState: null });
    }

    const eventId = isNonEmptyString(event.eventId) ? event.eventId.trim() : null;
    if (!eventId) {
      rejectedEvents++;
      return buildResult({ accepted: false, deduplicated: false, reason: 'MISSING_EVENT_ID', assetState: null });
    }

    if (seenEventIds.has(eventId)) {
      deduplicatedEvents++;
      const existingAsset = isNonEmptyString(event.assetId) ? assets.get(event.assetId.trim()) || null : null;
      return buildResult({
        accepted: false,
        deduplicated: true,
        reason: 'DUPLICATE_EVENT_ID',
        assetState: existingAsset
      });
    }

    const assetId = isNonEmptyString(event.assetId) ? event.assetId.trim() : null;
    if (!assetId) {
      rejectedEvents++;
      return buildResult({ accepted: false, deduplicated: false, reason: 'INVALID_ASSET_ID', assetState: null });
    }

    const sessionId = isNonEmptyString(event.sessionId) ? event.sessionId.trim() : null;
    if (!sessionId) {
      rejectedEvents++;
      return buildResult({ accepted: false, deduplicated: false, reason: 'INVALID_SESSION_ID', assetState: null });
    }

    const generation = normalizeGeneration(event.generation);
    if (generation === null) {
      rejectedEvents++;
      return buildResult({ accepted: false, deduplicated: false, reason: 'INVALID_GENERATION', assetState: null });
    }

    const type = typeof event.type === 'string' ? event.type.trim() : '';
    if (!VALID_EVENT_TYPES.has(type)) {
      rejectedEvents++;
      return buildResult({ accepted: false, deduplicated: false, reason: 'INVALID_EVENT_TYPE', assetState: null });
    }

    const hasSeq = event.seq !== undefined && event.seq !== null;
    if (hasSeq && (!Number.isInteger(event.seq) || event.seq < 0)) {
      rejectedEvents++;
      return buildResult({ accepted: false, deduplicated: false, reason: 'INVALID_SEQ', assetState: null });
    }

    const stream = getOrCreateStream(sessionId, generation, assetId);
    if (hasSeq && stream.appliedSeqs.has(event.seq)) {
      seenEventIds.add(eventId);
      deduplicatedEvents++;
      const assetState = assets.get(assetId) || createInitialAssetState(assetId);
      return buildResult({
        accepted: false,
        deduplicated: true,
        reason: 'DUPLICATE_SEQ',
        assetState,
        stream
      });
    }

    // Commit idempotency keys once validation passes.
    seenEventIds.add(eventId);
    if (hasSeq) {
      stream.appliedSeqs.add(event.seq);
    }

    const assetState = getOrCreateAsset(assetId);
    const seqVal = hasSeq ? event.seq : null;

    // OPEN / SELECT never increment play count, never add watch time,
    // never set lastPlayedAt, and never convert UNKNOWN -> CONFIRMED_ZERO / PLAYED.
    if (type === WATCH_EVENT_TYPE.OPEN || type === WATCH_EVENT_TYPE.SELECT) {
      return buildResult({
        accepted: true,
        deduplicated: false,
        reason: 'OK',
        assetState,
        appliedDeltaMs: 0,
        stream
      });
    }

    if (type === WATCH_EVENT_TYPE.CONFIRM_ZERO) {
      if (assetState.historyStatus === HISTORY_STATUS.UNKNOWN) {
        assetState.historyStatus = HISTORY_STATUS.CONFIRMED_ZERO;
      }
      return buildResult({
        accepted: true,
        deduplicated: false,
        reason: 'OK',
        assetState,
        appliedDeltaMs: 0,
        stream
      });
    }

    // Track pause / seek / stall states without ever inflating watch time.
    if (type === WATCH_EVENT_TYPE.PAUSE) {
      stream.isPaused = true;
      if (seqVal !== null) stream.lastBlockedSeq = Math.max(stream.lastBlockedSeq, seqVal);
    } else if (type === WATCH_EVENT_TYPE.SEEK_START) {
      stream.isSeeking = true;
      if (seqVal !== null) stream.lastBlockedSeq = Math.max(stream.lastBlockedSeq, seqVal);
    } else if (type === WATCH_EVENT_TYPE.SEEK_END) {
      stream.isSeeking = false;
    } else if (type === WATCH_EVENT_TYPE.STALL_START) {
      stream.isStalled = true;
      if (seqVal !== null) stream.lastBlockedSeq = Math.max(stream.lastBlockedSeq, seqVal);
    } else if (type === WATCH_EVENT_TYPE.STALL_END) {
      stream.isStalled = false;
    } else if (type === WATCH_EVENT_TYPE.PLAY) {
      stream.isPaused = false;
    }

    if (NON_INFLATING_EVENTS.has(type)) {
      return buildResult({
        accepted: true,
        deduplicated: false,
        reason: 'OK',
        assetState,
        appliedDeltaMs: 0,
        stream
      });
    }

    // Active playback / watch events: PLAY, WATCH_TICK, ENDED, CLOSE.
    const isBlockedNow = stream.isPaused || stream.isSeeking || stream.isStalled;
    const isLatePreBlockTick = seqVal !== null && seqVal < stream.lastBlockedSeq;

    let appliedDeltaMs = 0;
    if (!isBlockedNow || isLatePreBlockTick) {
      const rawDelta = event.activeDeltaMs;
      if (typeof rawDelta === 'number' && Number.isFinite(rawDelta) && rawDelta > 0) {
        appliedDeltaMs = Math.min(rawDelta, maxTickMs);
      }
    }

    if (appliedDeltaMs > 0) {
      stream.activeWatchMs += appliedDeltaMs;
      assetState.totalWatchMs += appliedDeltaMs;
    }

    if (type === WATCH_EVENT_TYPE.PLAY || appliedDeltaMs > 0) {
      if (assetState.historyStatus === HISTORY_STATUS.UNKNOWN) {
        assetState.historyStatus = HISTORY_STATUS.CONFIRMED_ZERO;
      }
      const ts = normalizeTimestamp(event.timestamp);
      if (ts !== null) {
        assetState.lastPlayedAt = assetState.lastPlayedAt === null
          ? ts
          : Math.max(assetState.lastPlayedAt, ts);
      }
    }

    const thresholdMs = resolveThresholdMs(event, sessionId, generation, assetId);
    if (!stream.playCounted && stream.activeWatchMs >= thresholdMs) {
      stream.playCounted = true;
      assetState.effectivePlayCount += 1;
      assetState.historyStatus = HISTORY_STATUS.PLAYED;
    }

    return buildResult({
      accepted: true,
      deduplicated: false,
      reason: 'OK',
      assetState,
      appliedDeltaMs,
      stream
    });
  }

  function recordEvents(events) {
    if (!Array.isArray(events)) {
      throw new TypeError('events must be an array');
    }
    return events.map(ev => recordEvent(ev));
  }

  function getAssetHistory(assetId) {
    if (!isNonEmptyString(assetId)) {
      return formatAssetSnapshot(createInitialAssetState(''));
    }
    const key = assetId.trim();
    const state = assets.get(key);
    return formatAssetSnapshot(state || createInitialAssetState(key));
  }

  function getAllAssetHistories() {
    const out = {};
    const sortedKeys = Array.from(assets.keys()).sort((a, b) => a.localeCompare(b));
    for (const key of sortedKeys) {
      out[key] = formatAssetSnapshot(assets.get(key));
    }
    return out;
  }

  function getStreamState(sessionId, generation, assetId) {
    if (!isNonEmptyString(sessionId) || !isNonEmptyString(assetId)) return null;
    const normGen = normalizeGeneration(generation);
    if (normGen === null) return null;
    const stream = streams.get(makeStreamKey(sessionId.trim(), normGen, assetId.trim()));
    if (!stream) return null;
    return {
      sessionId: stream.sessionId,
      generation: stream.generation,
      assetId: stream.assetId,
      activeWatchMs: stream.activeWatchMs,
      playCounted: stream.playCounted,
      appliedSeqCount: stream.appliedSeqs.size,
      isPaused: stream.isPaused,
      isSeeking: stream.isSeeking,
      isStalled: stream.isStalled
    };
  }

  function hasProcessedEvent(eventId) {
    if (!isNonEmptyString(eventId)) return false;
    return seenEventIds.has(eventId.trim());
  }

  function getStats() {
    return {
      trackedAssets: assets.size,
      activeStreams: streams.size,
      processedEvents: seenEventIds.size,
      deduplicatedEvents,
      rejectedEvents
    };
  }

  return {
    recordEvent,
    recordEvents,
    getAssetHistory,
    getAllAssetHistories,
    getStreamState,
    hasProcessedEvent,
    getStats
  };
}

/**
 * Adapter helper producing `{ [assetId]: { hasVerifiedAssetHistory: true, ... } }`
 * compatible with Ticket 34.3 Mapper's `verifiedHistoryByAssetId` injection interface.
 *
 * @param {Object} ledger
 * @returns {Object}
 */
export function toVerifiedHistoryMap(ledger) {
  if (!ledger || typeof ledger.getAllAssetHistories !== 'function') {
    throw new TypeError('ledger must be a watch history ledger instance with getAllAssetHistories()');
  }
  const histories = ledger.getAllAssetHistories();
  const out = {};
  const sortedKeys = Object.keys(histories).sort((a, b) => a.localeCompare(b));
  for (const assetId of sortedKeys) {
    const entry = histories[assetId];
    out[assetId] = {
      hasVerifiedAssetHistory: true,
      historyStatus: entry.historyStatus,
      effectivePlayCount: entry.effectivePlayCount,
      totalWatchSeconds: entry.totalWatchSeconds,
      lastPlayedAt: entry.lastPlayedAt
    };
  }
  return out;
}
