/**
 * Shared constants, validation, and state-transition helpers for
 * Watch History Ledger (`watch-history-ledger.mjs`).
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

export const VALID_EVENT_TYPES = new Set(Object.values(WATCH_EVENT_TYPE));
export const NON_INFLATING_EVENTS = new Set([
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
export const DEFAULT_MAX_SEEN_EVENT_IDS = 50_000;
export const DEFAULT_MAX_EVENTS_PER_STREAM = 2_000;
export const DEFAULT_MAX_STREAMS = 5_000;

// TRIAL PARAMETERS — provisional heuristic for effective-play thresholding;
// subject to calibration from real player telemetry, not frozen product constants.
export const TRIAL_EFFECTIVE_THRESHOLD_PARAMS = Object.freeze({
  shortDurationCutoffSeconds: 5,
  shortDurationFraction: 0.80,
  longDurationFraction: 0.25,
  minThresholdMs: 5000,
  maxThresholdMs: 30000,
  unknownDurationThresholdMs: 30000
});

/**
 * Computes the provisional (TRIAL PARAMETERS) effective-play threshold in ms
 * for a media asset given its duration in seconds.
 *
 * - duration > 5s: clamp(floor(duration * 1000 * 0.25), 5000, 30000)
 * - 0 < duration <= 5s: floor(duration * 1000 * 0.80)
 * - unknown / invalid / <= 0 duration: 30000
 *
 * @param {number|null|undefined} durationSeconds
 * @returns {number}
 */
export function computeTrialEffectiveThresholdMs(durationSeconds) {
  const p = TRIAL_EFFECTIVE_THRESHOLD_PARAMS;
  if (typeof durationSeconds !== 'number' || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return p.unknownDurationThresholdMs;
  }
  if (durationSeconds > p.shortDurationCutoffSeconds) {
    const scaled = Math.floor(durationSeconds * 1000 * p.longDurationFraction);
    return Math.min(p.maxThresholdMs, Math.max(p.minThresholdMs, scaled));
  }
  return Math.floor(durationSeconds * 1000 * p.shortDurationFraction);
}

export function isNonEmptyString(val) {
  return typeof val === 'string' && val.trim() !== '';
}

export function normalizePositiveInt(val, fallback) {
  return Number.isInteger(val) && val > 0 ? val : fallback;
}

export function normalizeNonNegNumber(val, fallback) {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0 ? val : fallback;
}

export function normalizeGeneration(val) {
  if (typeof val === 'number' && Number.isFinite(val)) {
    return String(val);
  }
  if (typeof val === 'string' && val.trim() !== '') {
    return val.trim();
  }
  return null;
}

export function normalizeTimestamp(val) {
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

export function makeStreamKey(sessionId, generation, assetId) {
  return `${sessionId}\u0000${generation}\u0000${assetId}`;
}

export function createInitialDerivedState() {
  return {
    activeWatchMs: 0,
    playCounted: false,
    hasConfirmZero: false,
    lastPlayedAt: null,
    durationSeconds: null,
    isPaused: false,
    isSeeking: false,
    isStalled: false
  };
}

export function createInitialAssetState(assetId) {
  return {
    assetId,
    historyStatus: HISTORY_STATUS.UNKNOWN,
    effectivePlayCount: 0,
    totalWatchMs: 0,
    confirmZeroCount: 0,
    lastPlayedAt: null
  };
}

export function deriveHistoryStatus(assetState) {
  if (assetState.effectivePlayCount > 0) {
    return HISTORY_STATUS.PLAYED;
  }
  if (assetState.totalWatchMs > 0 || assetState.confirmZeroCount > 0) {
    return HISTORY_STATUS.CONFIRMED_ZERO;
  }
  return HISTORY_STATUS.UNKNOWN;
}

export function formatAssetSnapshot(state) {
  return {
    assetId: state.assetId,
    historyStatus: state.historyStatus,
    effectivePlayCount: state.effectivePlayCount,
    totalWatchMs: state.totalWatchMs,
    totalWatchSeconds: Math.trunc(state.totalWatchMs / 1000),
    lastPlayedAt: state.lastPlayedAt
  };
}

export function buildLedgerResult({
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

export function validateEventShape(event) {
  if (!event || typeof event !== 'object') {
    return { ok: false, reason: 'INVALID_EVENT' };
  }
  const eventId = isNonEmptyString(event.eventId) ? event.eventId.trim() : null;
  if (!eventId) {
    return { ok: false, reason: 'MISSING_EVENT_ID' };
  }
  const assetId = isNonEmptyString(event.assetId) ? event.assetId.trim() : null;
  if (!assetId) {
    return { ok: false, reason: 'INVALID_ASSET_ID' };
  }
  const sessionId = isNonEmptyString(event.sessionId) ? event.sessionId.trim() : null;
  if (!sessionId) {
    return { ok: false, reason: 'INVALID_SESSION_ID' };
  }
  const generation = normalizeGeneration(event.generation);
  if (generation === null) {
    return { ok: false, reason: 'INVALID_GENERATION' };
  }
  const type = typeof event.type === 'string' ? event.type.trim() : '';
  if (!VALID_EVENT_TYPES.has(type)) {
    return { ok: false, reason: 'INVALID_EVENT_TYPE' };
  }
  const hasSeq = event.seq !== undefined && event.seq !== null;
  if (hasSeq && (!Number.isInteger(event.seq) || event.seq < 0)) {
    return { ok: false, reason: 'INVALID_SEQ' };
  }
  return {
    ok: true,
    eventId,
    assetId,
    sessionId,
    generation,
    type,
    hasSeq,
    seq: hasSeq ? event.seq : null
  };
}

export function resolveEventThresholdMs(event, stream, thresholdResolver, effectiveThresholdMs, state = null) {
  if (!thresholdResolver) {
    return effectiveThresholdMs;
  }
  const eventDuration = (
    typeof event.durationSeconds === 'number' &&
    Number.isFinite(event.durationSeconds) &&
    event.durationSeconds >= 0
  )
    ? event.durationSeconds
    : null;
  const stateDuration = (
    state &&
    typeof state.durationSeconds === 'number' &&
    Number.isFinite(state.durationSeconds) &&
    state.durationSeconds > 0
  )
    ? state.durationSeconds
    : null;
  const streamDuration = (
    stream &&
    typeof stream.durationSeconds === 'number' &&
    Number.isFinite(stream.durationSeconds) &&
    stream.durationSeconds > 0
  )
    ? stream.durationSeconds
    : null;
  const durationSeconds = eventDuration !== null ? eventDuration : (stateDuration ?? streamDuration);
  const resolved = thresholdResolver(durationSeconds, {
    assetId: stream.assetId,
    sessionId: stream.sessionId,
    generation: stream.generation
  });
  if (typeof resolved === 'number' && Number.isFinite(resolved) && resolved >= 0) {
    return resolved;
  }
  return effectiveThresholdMs;
}

export function applyEventToState(state, event, stream, maxTickMs, thresholdResolver, effectiveThresholdMs) {
  if (typeof event.durationSeconds === 'number' && Number.isFinite(event.durationSeconds) && event.durationSeconds > 0) {
    state.durationSeconds = event.durationSeconds;
  }
  const { type } = event;
  if (type === WATCH_EVENT_TYPE.OPEN || type === WATCH_EVENT_TYPE.SELECT) {
    return 0;
  }
  if (type === WATCH_EVENT_TYPE.CONFIRM_ZERO) {
    state.hasConfirmZero = true;
    return 0;
  }

  if (type === WATCH_EVENT_TYPE.PAUSE) {
    state.isPaused = true;
  } else if (type === WATCH_EVENT_TYPE.SEEK_START) {
    state.isSeeking = true;
  } else if (type === WATCH_EVENT_TYPE.SEEK_END) {
    state.isSeeking = false;
  } else if (type === WATCH_EVENT_TYPE.STALL_START) {
    state.isStalled = true;
  } else if (type === WATCH_EVENT_TYPE.STALL_END) {
    state.isStalled = false;
  } else if (type === WATCH_EVENT_TYPE.PLAY) {
    state.isPaused = false;
  }

  if (NON_INFLATING_EVENTS.has(type)) {
    return 0;
  }

  let appliedDeltaMs = 0;
  if (!state.isPaused && !state.isSeeking && !state.isStalled) {
    const rawDelta = event.activeDeltaMs;
    if (typeof rawDelta === 'number' && Number.isFinite(rawDelta) && rawDelta > 0) {
      appliedDeltaMs = Math.min(rawDelta, maxTickMs);
    }
  }

  if (appliedDeltaMs > 0) {
    state.activeWatchMs += appliedDeltaMs;
    const ts = normalizeTimestamp(event.timestamp);
    if (ts !== null) {
      state.lastPlayedAt = state.lastPlayedAt === null
        ? ts
        : Math.max(state.lastPlayedAt, ts);
    }
  }

  const thresholdMs = resolveEventThresholdMs(event, stream, thresholdResolver, effectiveThresholdMs, state);
  if (!state.playCounted && state.activeWatchMs >= thresholdMs) {
    state.playCounted = true;
  }

  return appliedDeltaMs;
}
