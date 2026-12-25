/**
 * In-Memory File-Level Watch History Ledger Core
 * Ticket 34.4
 *
 * Pure, deterministic, in-memory ledger — the SOLE owner of watch event
 * semantics (`UNKNOWN`/`CONFIRMED_ZERO`/`PLAYED`, out-of-order `seq`
 * recomputation, `eventId` deduplication, `totalWatchMs`, `effectivePlayCount`,
 * `lastPlayedAt`) and bounded checkpoint state export/hydration.
 *
 * NOTE: Default thresholds (`DEFAULT_TEST_EFFECTIVE_THRESHOLD_MS` and
 * `DEFAULT_TEST_MAX_TICK_MS`) are configurable test defaults only, NOT frozen
 * product constants.
 */

import {
  HISTORY_STATUS,
  WATCH_EVENT_TYPE,
  DEFAULT_TEST_EFFECTIVE_THRESHOLD_MS,
  DEFAULT_TEST_MAX_TICK_MS,
  DEFAULT_MAX_SEEN_EVENT_IDS,
  DEFAULT_MAX_EVENTS_PER_STREAM,
  DEFAULT_MAX_STREAMS,
  TRIAL_EFFECTIVE_THRESHOLD_PARAMS,
  computeTrialEffectiveThresholdMs,
  isNonEmptyString,
  normalizePositiveInt,
  normalizeNonNegNumber,
  normalizeGeneration,
  makeStreamKey,
  createInitialDerivedState,
  createInitialAssetState,
  deriveHistoryStatus,
  formatAssetSnapshot,
  buildLedgerResult,
  validateEventShape,
  applyEventToState
} from './watch-history-ledger-helpers.mjs';

export {
  HISTORY_STATUS,
  WATCH_EVENT_TYPE,
  DEFAULT_TEST_EFFECTIVE_THRESHOLD_MS,
  DEFAULT_TEST_MAX_TICK_MS,
  DEFAULT_MAX_SEEN_EVENT_IDS,
  DEFAULT_MAX_EVENTS_PER_STREAM,
  DEFAULT_MAX_STREAMS,
  TRIAL_EFFECTIVE_THRESHOLD_PARAMS,
  computeTrialEffectiveThresholdMs
};

/**
 * Create an in-memory, deterministic file-level watch history ledger.
 *
 * @param {Object} [options]
 * @param {number} [options.effectiveThresholdMs] Configurable test default (30000ms)
 * @param {Function} [options.thresholdResolver] Optional (durationSeconds, ctx) => ms
 * @param {number} [options.maxTickMs] Configurable max activeDeltaMs per tick (15000ms)
 * @param {number} [options.maxSeenEventIds] Bounded idempotency cache size
 * @param {number} [options.maxEventsPerStream] Bounded per-stream event buffer size
 * @param {number} [options.maxStreams] Bounded active stream map size
 */
export function createWatchHistoryLedger(options = {}) {
  const hasExplicitEffectiveThreshold =
    typeof options.effectiveThresholdMs === 'number' &&
    Number.isFinite(options.effectiveThresholdMs) &&
    options.effectiveThresholdMs >= 0;
  const effectiveThresholdMs = normalizeNonNegNumber(
    options.effectiveThresholdMs,
    DEFAULT_TEST_EFFECTIVE_THRESHOLD_MS
  );
  // TRIAL PARAMETERS — when neither thresholdResolver nor effectiveThresholdMs
  // is explicitly provided, default to computeTrialEffectiveThresholdMs.
  const thresholdResolver = typeof options.thresholdResolver === 'function'
    ? options.thresholdResolver
    : (hasExplicitEffectiveThreshold ? null : computeTrialEffectiveThresholdMs);
  const maxTickMs = normalizeNonNegNumber(
    options.maxTickMs,
    DEFAULT_TEST_MAX_TICK_MS
  );
  const maxSeenEventIds = normalizePositiveInt(
    options.maxSeenEventIds,
    DEFAULT_MAX_SEEN_EVENT_IDS
  );
  const maxEventsPerStream = normalizePositiveInt(
    options.maxEventsPerStream,
    DEFAULT_MAX_EVENTS_PER_STREAM
  );
  const maxStreams = normalizePositiveInt(
    options.maxStreams,
    DEFAULT_MAX_STREAMS
  );

  const assets = new Map();
  const streams = new Map();
  const seenEventIds = new Set();

  let deduplicatedEvents = 0;
  let rejectedEvents = 0;

  function recordSeenEventId(eventId) {
    if (seenEventIds.has(eventId)) return;
    while (seenEventIds.size >= maxSeenEventIds) {
      const oldest = seenEventIds.values().next().value;
      seenEventIds.delete(oldest);
    }
    seenEventIds.add(eventId);
  }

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
    if (stream) {
      streams.delete(key);
      streams.set(key, stream);
      return stream;
    }
    while (streams.size >= maxStreams) {
      let evictKey = null;
      for (const [k, s] of streams.entries()) {
        if (s.eventsBySeq.size === 0 && s.unsequencedEvents.length === 0) {
          evictKey = k;
          break;
        }
      }
      streams.delete(evictKey || streams.keys().next().value);
    }
    stream = {
      sessionId,
      generation,
      assetId,
      base: createInitialDerivedState(),
      eventsBySeq: new Map(),
      unsequencedEvents: [],
      compactedUpToSeq: null,
      compactedCount: 0,
      ...createInitialDerivedState()
    };
    streams.set(key, stream);
    return stream;
  }

  function applyToState(state, event, stream) {
    return applyEventToState(state, event, stream, maxTickMs, thresholdResolver, effectiveThresholdMs);
  }

  function compactStreamContiguous(stream) {
    let nextSeq = stream.compactedUpToSeq === null ? 0 : stream.compactedUpToSeq + 1;
    while (stream.eventsBySeq.has(nextSeq)) {
      applyToState(stream.base, stream.eventsBySeq.get(nextSeq), stream);
      stream.eventsBySeq.delete(nextSeq);
      stream.compactedUpToSeq = nextSeq;
      stream.compactedCount += 1;
      nextSeq += 1;
    }
    while (stream.unsequencedEvents.length > 0) {
      applyToState(stream.base, stream.unsequencedEvents.shift(), stream);
      stream.compactedCount += 1;
    }
  }

  function compactStreamIfNeeded(stream) {
    while (stream.eventsBySeq.size + stream.unsequencedEvents.length >= maxEventsPerStream) {
      if (stream.eventsBySeq.size > 0) {
        let minSeq = Infinity;
        for (const k of stream.eventsBySeq.keys()) {
          if (k < minSeq) minSeq = k;
        }
        const oldest = stream.eventsBySeq.get(minSeq);
        applyToState(stream.base, oldest, stream);
        stream.eventsBySeq.delete(minSeq);
        stream.compactedUpToSeq = stream.compactedUpToSeq === null
          ? minSeq
          : Math.max(stream.compactedUpToSeq, minSeq);
        stream.compactedCount += 1;
      } else if (stream.unsequencedEvents.length > 0) {
        const oldest = stream.unsequencedEvents.shift();
        applyToState(stream.base, oldest, stream);
        stream.compactedCount += 1;
      } else {
        break;
      }
    }
  }

  function recomputeStream(stream, targetEventId = null) {
    const state = { ...stream.base };
    let targetAppliedDeltaMs = 0;

    const sortedSeqs = Array.from(stream.eventsBySeq.keys()).sort((a, b) => a - b);
    for (const seq of sortedSeqs) {
      const ev = stream.eventsBySeq.get(seq);
      const delta = applyToState(state, ev, stream);
      if (targetEventId && ev.eventId === targetEventId) {
        targetAppliedDeltaMs = delta;
      }
    }
    for (const ev of stream.unsequencedEvents) {
      const delta = applyToState(state, ev, stream);
      if (targetEventId && ev.eventId === targetEventId) {
        targetAppliedDeltaMs = delta;
      }
    }

    stream.activeWatchMs = state.activeWatchMs;
    stream.playCounted = state.playCounted;
    stream.hasConfirmZero = state.hasConfirmZero;
    stream.lastPlayedAt = state.lastPlayedAt;
    stream.durationSeconds = state.durationSeconds;
    stream.isPaused = state.isPaused;
    stream.isSeeking = state.isSeeking;
    stream.isStalled = state.isStalled;

    return targetAppliedDeltaMs;
  }

  /**
   * Pure non-mutating pre-check for persistence WAL ordering:
   * validates event shape and checks eventId / seq deduplication without
   * mutating `seenEventIds`, `assets`, `streams`, or counters.
   */
  function canAcceptEvent(event) {
    if (!event || typeof event !== 'object') {
      return { accepted: false, deduplicated: false, reason: 'INVALID_EVENT' };
    }
    const eventId = isNonEmptyString(event.eventId) ? event.eventId.trim() : null;
    if (!eventId) {
      return { accepted: false, deduplicated: false, reason: 'MISSING_EVENT_ID' };
    }
    if (seenEventIds.has(eventId)) {
      return { accepted: false, deduplicated: true, reason: 'DUPLICATE_EVENT_ID' };
    }
    const validated = validateEventShape(event);
    if (!validated.ok) {
      return { accepted: false, deduplicated: false, reason: validated.reason };
    }
    const stream = streams.get(makeStreamKey(validated.sessionId, validated.generation, validated.assetId));
    if (
      stream &&
      validated.hasSeq &&
      (stream.eventsBySeq.has(validated.seq) ||
        (stream.compactedUpToSeq !== null && validated.seq <= stream.compactedUpToSeq))
    ) {
      return { accepted: false, deduplicated: true, reason: 'DUPLICATE_SEQ' };
    }
    return { accepted: true, deduplicated: false, reason: 'OK' };
  }

  function recordEvent(event) {
    if (!event || typeof event !== 'object') {
      rejectedEvents++;
      return buildLedgerResult({ accepted: false, deduplicated: false, reason: 'INVALID_EVENT', assetState: null });
    }

    const rawEventId = isNonEmptyString(event.eventId) ? event.eventId.trim() : null;
    if (!rawEventId) {
      rejectedEvents++;
      return buildLedgerResult({ accepted: false, deduplicated: false, reason: 'MISSING_EVENT_ID', assetState: null });
    }

    if (seenEventIds.has(rawEventId)) {
      deduplicatedEvents++;
      const existingAsset = isNonEmptyString(event.assetId) ? assets.get(event.assetId.trim()) || null : null;
      return buildLedgerResult({
        accepted: false,
        deduplicated: true,
        reason: 'DUPLICATE_EVENT_ID',
        assetState: existingAsset
      });
    }

    const validated = validateEventShape(event);
    if (!validated.ok) {
      rejectedEvents++;
      return buildLedgerResult({ accepted: false, deduplicated: false, reason: validated.reason, assetState: null });
    }

    const { eventId, assetId, sessionId, generation, type, hasSeq, seq } = validated;
    const stream = getOrCreateStream(sessionId, generation, assetId);
    if (hasSeq && (stream.eventsBySeq.has(seq) || (stream.compactedUpToSeq !== null && seq <= stream.compactedUpToSeq))) {
      recordSeenEventId(eventId);
      deduplicatedEvents++;
      const assetState = assets.get(assetId) || createInitialAssetState(assetId);
      return buildLedgerResult({
        accepted: false,
        deduplicated: true,
        reason: 'DUPLICATE_SEQ',
        assetState,
        stream
      });
    }

    recordSeenEventId(eventId);
    compactStreamIfNeeded(stream);

    const storedEvent = {
      eventId,
      type,
      seq,
      activeDeltaMs: event.activeDeltaMs,
      timestamp: event.timestamp,
      durationSeconds: event.durationSeconds
    };

    const prevWatchMs = stream.activeWatchMs;
    const prevPlayCounted = stream.playCounted;
    const prevConfirmZero = stream.hasConfirmZero;

    if (hasSeq) {
      stream.eventsBySeq.set(seq, storedEvent);
    } else {
      stream.unsequencedEvents.push(storedEvent);
    }

    const appliedDeltaMs = recomputeStream(stream, eventId);
    const assetState = getOrCreateAsset(assetId);

    assetState.totalWatchMs += (stream.activeWatchMs - prevWatchMs);
    assetState.effectivePlayCount += (stream.playCounted ? 1 : 0) - (prevPlayCounted ? 1 : 0);
    assetState.confirmZeroCount += (stream.hasConfirmZero ? 1 : 0) - (prevConfirmZero ? 1 : 0);
    if (stream.lastPlayedAt !== null) {
      assetState.lastPlayedAt = assetState.lastPlayedAt === null
        ? stream.lastPlayedAt
        : Math.max(assetState.lastPlayedAt, stream.lastPlayedAt);
    }
    assetState.historyStatus = deriveHistoryStatus(assetState);

    return buildLedgerResult({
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
      appliedSeqCount: stream.compactedCount + stream.eventsBySeq.size,
      compactedUpToSeq: stream.compactedUpToSeq,
      pendingOutOfOrderCount: stream.eventsBySeq.size,
      isPaused: stream.isPaused,
      isSeeking: stream.isSeeking,
      isStalled: stream.isStalled
    };
  }

  function exportCheckpointState() {
    const assetsById = {};
    for (const key of Array.from(assets.keys()).sort((a, b) => a.localeCompare(b))) {
      assetsById[key] = { ...assets.get(key) };
    }
    const serializedStreams = {};
    for (const [key, stream] of streams.entries()) {
      compactStreamContiguous(stream);
      recomputeStream(stream);
      const pending = Array.from(stream.eventsBySeq.keys())
        .sort((a, b) => a - b)
        .map(seq => stream.eventsBySeq.get(seq));
      const entry = {
        sessionId: stream.sessionId,
        generation: stream.generation,
        assetId: stream.assetId,
        compactedUpToSeq: stream.compactedUpToSeq,
        compactedCount: stream.compactedCount,
        playCounted: stream.base.playCounted,
        activeWatchMs: stream.base.activeWatchMs,
        hasConfirmZero: stream.base.hasConfirmZero,
        lastPlayedAt: stream.base.lastPlayedAt,
        durationSeconds: stream.base.durationSeconds ?? null,
        lastBlockedState: {
          isPaused: stream.base.isPaused,
          isSeeking: stream.base.isSeeking,
          isStalled: stream.base.isStalled
        }
      };
      if (pending.length > 0) {
        entry.pendingOutOfOrderEvents = pending;
      }
      serializedStreams[key] = entry;
    }
    return {
      assetsById,
      seenEventIds: Array.from(seenEventIds),
      streams: serializedStreams
    };
  }

  function hydrateCheckpointState(state) {
    if (!state || typeof state !== 'object') {
      throw new TypeError('checkpoint state must be an object');
    }
    assets.clear();
    streams.clear();
    seenEventIds.clear();
    deduplicatedEvents = 0;
    rejectedEvents = 0;

    let hydratedAssets = 0;
    let hydratedStreams = 0;
    let hydratedSeenIds = 0;

    if (state.assetsById && typeof state.assetsById === 'object') {
      for (const [assetId, raw] of Object.entries(state.assetsById)) {
        if (!raw || typeof raw !== 'object') continue;
        const asset = {
          assetId,
          historyStatus: raw.historyStatus || HISTORY_STATUS.UNKNOWN,
          effectivePlayCount: Number(raw.effectivePlayCount) || 0,
          totalWatchMs: Number(raw.totalWatchMs) || 0,
          confirmZeroCount: Number(raw.confirmZeroCount) || 0,
          lastPlayedAt: raw.lastPlayedAt ?? null
        };
        asset.historyStatus = deriveHistoryStatus(asset);
        assets.set(assetId, asset);
        hydratedAssets += 1;
      }
    }

    if (Array.isArray(state.seenEventIds)) {
      const startIdx = Math.max(0, state.seenEventIds.length - maxSeenEventIds);
      for (let i = startIdx; i < state.seenEventIds.length; i += 1) {
        if (isNonEmptyString(state.seenEventIds[i])) {
          seenEventIds.add(state.seenEventIds[i].trim());
          hydratedSeenIds += 1;
        }
      }
    }

    if (state.streams && typeof state.streams === 'object') {
      for (const [key, rawStream] of Object.entries(state.streams)) {
        if (!rawStream || typeof rawStream !== 'object') continue;
        const b = rawStream.lastBlockedState || {};
        const base = {
          activeWatchMs: Number(rawStream.activeWatchMs) || 0,
          playCounted: Boolean(rawStream.playCounted),
          hasConfirmZero: Boolean(rawStream.hasConfirmZero),
          lastPlayedAt: rawStream.lastPlayedAt ?? null,
          durationSeconds: (
            typeof rawStream.durationSeconds === 'number' &&
            Number.isFinite(rawStream.durationSeconds) &&
            rawStream.durationSeconds > 0
          )
            ? rawStream.durationSeconds
            : null,
          isPaused: Boolean(b.isPaused),
          isSeeking: Boolean(b.isSeeking),
          isStalled: Boolean(b.isStalled)
        };
        const eventsBySeq = new Map();
        const pendingList = Array.isArray(rawStream.pendingOutOfOrderEvents)
          ? rawStream.pendingOutOfOrderEvents
          : [];
        for (const ev of pendingList) {
          if (ev && typeof ev === 'object' && Number.isInteger(ev.seq)) {
            eventsBySeq.set(ev.seq, ev);
          }
        }
        const stream = {
          sessionId: rawStream.sessionId,
          generation: rawStream.generation,
          assetId: rawStream.assetId,
          base,
          eventsBySeq,
          unsequencedEvents: [],
          compactedUpToSeq: Number.isInteger(rawStream.compactedUpToSeq) ? rawStream.compactedUpToSeq : null,
          compactedCount: Number.isInteger(rawStream.compactedCount) ? rawStream.compactedCount : 0,
          ...base
        };
        recomputeStream(stream);
        streams.set(key, stream);
        hydratedStreams += 1;
      }
    }

    return { hydratedAssets, hydratedStreams, hydratedSeenIds };
  }

  return {
    canAcceptEvent,
    recordEvent,
    recordEvents,
    getAssetHistory,
    getAllAssetHistories,
    getStreamState,
    hasProcessedEvent: id => (isNonEmptyString(id) ? seenEventIds.has(id.trim()) : false),
    getStats: () => ({
      trackedAssets: assets.size,
      activeStreams: streams.size,
      processedEvents: seenEventIds.size,
      deduplicatedEvents,
      rejectedEvents
    }),
    exportCheckpointState,
    hydrateCheckpointState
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
