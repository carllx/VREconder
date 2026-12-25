/**
 * Bounded Long-Term Watch History Checkpoint & Recovery Store
 *
 * Replaces O(N) `replayedEvents` snapshots with a bounded-growth checkpoint:
 * - Aggregated per-asset state (`assetsById`: historyStatus, effectivePlayCount,
 *   totalWatchMs, confirmZeroCount, lastPlayedAt)
 * - Bounded `seenEventIds` LRU/FIFO window (`maxBoundedSeenIds`)
 * - Bounded active/settled stream watermarks (`maxActiveStreams`):
 *   `compactedUpToSeq`, `playCounted`, `activeWatchMs`, `lastBlockedState`,
 *   `hasConfirmZero`, `lastPlayedAt`, and `pendingOutOfOrderEvents` (only for
 *   streams with non-contiguous sequence numbers)
 *
 * Atomic switchover protocol:
 *   1. Write `ledger.checkpoint.tmp` + `fsyncSync`
 *   2. Backup existing `ledger.checkpoint.json` -> `ledger.checkpoint.bak` (atomic)
 *   3. Write `ledger.checkpoint.switchover.json` dual-phase marker + `fsyncSync`
 *   4. `renameSync(checkpoint.tmp, checkpoint.json)`
 *   5. Truncate `ledger.journal.ndjson` + `fsyncSync`
 *   6. Remove `ledger.checkpoint.switchover.json`
 *
 * CONTRACT DEPENDENCY ON `watch-history-ledger.mjs`:
 * `createWatchHistoryLedger()` in `watch-history-ledger.mjs` currently keeps
 * `confirmZeroCount`, the ordered `seenEventIds` window, and per-stream internals
 * (`compactedUpToSeq`, `base` blocked flags, `eventsBySeq`, `unsequencedEvents`)
 * private without `exportCheckpointState()` / `hydrateCheckpointState()` methods.
 * Until `watch-history-ledger.mjs` exposes that state-export/hydration contract
 * in production, this module implements the identical deterministic ledger rules
 * directly and imports shared constants/adapters from `watch-history-ledger.mjs`.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  HISTORY_STATUS,
  WATCH_EVENT_TYPE,
  DEFAULT_TEST_EFFECTIVE_THRESHOLD_MS,
  DEFAULT_TEST_MAX_TICK_MS,
  DEFAULT_MAX_SEEN_EVENT_IDS,
  DEFAULT_MAX_EVENTS_PER_STREAM,
  DEFAULT_MAX_STREAMS,
  toVerifiedHistoryMap
} from './watch-history-ledger.mjs';

export const CHECKPOINT_FORMAT_VERSION = 2;

export const CHECKPOINT_ERROR_CODES = Object.freeze({
  INVALID_STORAGE_DIR: 'INVALID_STORAGE_DIR',
  CORRUPT_CHECKPOINT_FILE: 'CORRUPT_CHECKPOINT_FILE',
  CORRUPT_JOURNAL_MID_RECORD: 'CORRUPT_JOURNAL_MID_RECORD'
});
export const LEDGER_CONTRACT_DEPENDENCIES = Object.freeze({
  requiredForDirectLedgerWrapping: [
    'exportCheckpointState() -> { assetsById (with confirmZeroCount), seenEventIds, streams (with compactedUpToSeq, base, pendingOutOfOrderEvents) }',
    'hydrateCheckpointState(state) -> void'
  ]
});
export class WatchHistoryCheckpointError extends Error {
  constructor(code, message, details = {}) { super(message); this.name = 'WatchHistoryCheckpointError'; this.code = code; Object.assign(this, details); }
}

const VALID_EVENT_TYPES = new Set(Object.values(WATCH_EVENT_TYPE));
const NON_INFLATING_EVENTS = new Set([
  WATCH_EVENT_TYPE.OPEN, WATCH_EVENT_TYPE.SELECT, WATCH_EVENT_TYPE.PAUSE,
  WATCH_EVENT_TYPE.SEEK_START, WATCH_EVENT_TYPE.SEEK_END,
  WATCH_EVENT_TYPE.STALL_START, WATCH_EVENT_TYPE.STALL_END, WATCH_EVENT_TYPE.CONFIRM_ZERO
]);

const isNonEmptyString = v => typeof v === 'string' && v.trim() !== '';
const normalizePosInt = (v, fb) => (Number.isInteger(v) && v > 0 ? v : fb);
const normalizeNonNeg = (v, fb) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : fb);
const makeStreamKey = (s, g, a) => `${s}\u0000${g}\u0000${a}`;

function normalizeGeneration(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return String(val);
  return isNonEmptyString(val) ? val.trim() : null;
}

function normalizeTimestamp(val) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'number') return Number.isFinite(val) && val >= 0 ? Math.trunc(val) : null;
  if (typeof val === 'string' && val.trim()) {
    const p = Date.parse(val.trim());
    return Number.isFinite(p) && p >= 0 ? Math.trunc(p) : null;
  }
  return null;
}

const createInitialBaseState = () => ({ activeWatchMs: 0, playCounted: false, hasConfirmZero: false, lastPlayedAt: null, isPaused: false, isSeeking: false, isStalled: false });
const createInitialAssetState = assetId => ({ assetId, historyStatus: HISTORY_STATUS.UNKNOWN, effectivePlayCount: 0, totalWatchMs: 0, confirmZeroCount: 0, lastPlayedAt: null });
const deriveHistoryStatus = a => (a.effectivePlayCount > 0 ? HISTORY_STATUS.PLAYED : ((a.totalWatchMs > 0 || a.confirmZeroCount > 0) ? HISTORY_STATUS.CONFIRMED_ZERO : HISTORY_STATUS.UNKNOWN));
const formatAssetSnapshot = s => ({ assetId: s.assetId, historyStatus: s.historyStatus, effectivePlayCount: s.effectivePlayCount, totalWatchMs: s.totalWatchMs, totalWatchSeconds: Math.trunc(s.totalWatchMs / 1000), lastPlayedAt: s.lastPlayedAt });
const writeFileAtomicSync = (tmpPath, targetPath, content) => { writeAndFsyncSync(tmpPath, 'w', content); fs.renameSync(tmpPath, targetPath); };
const safeUnlinkSync = p => { try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch { /* best-effort */ } };
const createInitialDiagnostics = () => ({
  checkpointLoaded: false, recoveredFromBackup: false, recoveredInterruptedSwitchover: false,
  checkpointSeq: 0, hydratedAssets: 0, hydratedStreams: 0, hydratedSeenIds: 0,
  journalLinesRead: 0, journalEventsReplayed: 0, journalDuplicatesSkipped: 0, journalPreCheckpointSkipped: 0,
  recoveredTruncatedTail: false, truncatedTailLineNumber: null, truncatedTailBytes: 0
});

function writeAndFsyncSync(filePath, flag, content = '') {
  const fd = fs.openSync(filePath, flag);
  try { if (content.length > 0) fs.writeSync(fd, content, null, 'utf8'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function isValidCheckpointObject(cp) {
  return Boolean(
    cp && typeof cp === 'object' && cp.version === CHECKPOINT_FORMAT_VERSION &&
    Number.isInteger(cp.checkpointSeq) && cp.checkpointSeq >= 0 &&
    cp.assetsById && typeof cp.assetsById === 'object' && !Array.isArray(cp.assetsById) &&
    Array.isArray(cp.seenEventIds) &&
    cp.streams && typeof cp.streams === 'object' && !Array.isArray(cp.streams)
  );
}

function parseJsonFileSafe(filePath) {
  if (!fs.existsSync(filePath)) return { exists: false, ok: false, data: null };
  try {
    return { exists: true, ok: true, data: JSON.parse(fs.readFileSync(filePath, 'utf8')) };
  } catch (err) {
    return { exists: true, ok: false, data: null, error: err };
  }
}

function parseJournalLine(line) {
  if (!line.trim()) return { ok: false, error: new Error('Empty journal line') };
  try {
    const parsed = JSON.parse(line);
    if (!parsed || typeof parsed !== 'object' || !parsed.event || typeof parsed.event !== 'object') {
      return { ok: false, error: new Error('Journal record missing event object') };
    }
    return { ok: true, record: parsed };
  } catch (err) {
    return { ok: false, error: err };
  }
}

/**
 * Create a bounded-growth persistent watch history store using aggregated
 * checkpoints, bounded seenEventIds, and active/out-of-order stream watermarks.
 */
export function createBoundedWatchHistoryCheckpointStore(config = {}) {
  const storageDir = typeof config?.storageDir === 'string' ? config.storageDir.trim() : '';
  if (!storageDir) {
    throw new WatchHistoryCheckpointError(CHECKPOINT_ERROR_CODES.INVALID_STORAGE_DIR, 'storageDir is required and must be a non-empty string');
  }

  const effectiveThresholdMs = normalizeNonNeg(config.effectiveThresholdMs, DEFAULT_TEST_EFFECTIVE_THRESHOLD_MS);
  const thresholdResolver = typeof config.thresholdResolver === 'function' ? config.thresholdResolver : null;
  const maxTickMs = normalizeNonNeg(config.maxTickMs, DEFAULT_TEST_MAX_TICK_MS);
  const maxBoundedSeenIds = normalizePosInt(config.maxBoundedSeenIds, DEFAULT_MAX_SEEN_EVENT_IDS);
  const maxActiveStreams = normalizePosInt(config.maxActiveStreams, DEFAULT_MAX_STREAMS);
  const maxEventsPerStream = normalizePosInt(config.maxEventsPerStream, DEFAULT_MAX_EVENTS_PER_STREAM);

  const resolvedDir = path.resolve(storageDir);
  const journalPath = path.join(resolvedDir, 'ledger.journal.ndjson');
  const checkpointPath = path.join(resolvedDir, 'ledger.checkpoint.json');
  const checkpointTmpPath = path.join(resolvedDir, 'ledger.checkpoint.tmp');
  const checkpointBakPath = path.join(resolvedDir, 'ledger.checkpoint.bak');
  const checkpointBakTmpPath = path.join(resolvedDir, 'ledger.checkpoint.bak.tmp');
  const switchoverMarkerPath = path.join(resolvedDir, 'ledger.checkpoint.switchover.json');

  fs.mkdirSync(resolvedDir, { recursive: true });

  const assets = new Map();
  const streams = new Map();
  const seenEventIds = new Set();
  let deduplicatedEvents = 0;
  let rejectedEvents = 0;
  let checkpointSeq = 0;
  let lastJournalSeq = 0;
  let recoveryDiagnostics = createInitialDiagnostics();

  function recordSeenEventId(eventId) {
    if (seenEventIds.has(eventId)) return;
    while (seenEventIds.size >= maxBoundedSeenIds) seenEventIds.delete(seenEventIds.values().next().value);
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
    while (streams.size >= maxActiveStreams) {
      let evictKey = null;
      for (const [k, s] of streams.entries()) {
        if (s.eventsBySeq.size === 0 && s.unsequencedEvents.length === 0) { evictKey = k; break; }
      }
      streams.delete(evictKey || streams.keys().next().value);
    }
    stream = {
      sessionId, generation, assetId,
      base: createInitialBaseState(), eventsBySeq: new Map(), unsequencedEvents: [],
      compactedUpToSeq: null, compactedCount: 0, ...createInitialBaseState()
    };
    streams.set(key, stream);
    return stream;
  }

  function resolveThresholdMs(event, stream) {
    if (!thresholdResolver) return effectiveThresholdMs;
    const dur = (typeof event.durationSeconds === 'number' && Number.isFinite(event.durationSeconds) && event.durationSeconds >= 0) ? event.durationSeconds : null;
    const resolved = thresholdResolver(dur, { assetId: stream.assetId, sessionId: stream.sessionId, generation: stream.generation });
    return (typeof resolved === 'number' && Number.isFinite(resolved) && resolved >= 0) ? resolved : effectiveThresholdMs;
  }

  function applyEventToState(state, event, stream) {
    const { type } = event;
    if (type === WATCH_EVENT_TYPE.OPEN || type === WATCH_EVENT_TYPE.SELECT) return 0;
    if (type === WATCH_EVENT_TYPE.CONFIRM_ZERO) { state.hasConfirmZero = true; return 0; }
    if (type === WATCH_EVENT_TYPE.PAUSE) state.isPaused = true;
    else if (type === WATCH_EVENT_TYPE.SEEK_START) state.isSeeking = true;
    else if (type === WATCH_EVENT_TYPE.SEEK_END) state.isSeeking = false;
    else if (type === WATCH_EVENT_TYPE.STALL_START) state.isStalled = true;
    else if (type === WATCH_EVENT_TYPE.STALL_END) state.isStalled = false;
    else if (type === WATCH_EVENT_TYPE.PLAY) state.isPaused = false;
    if (NON_INFLATING_EVENTS.has(type)) return 0;

    let appliedDeltaMs = 0;
    if (!state.isPaused && !state.isSeeking && !state.isStalled && typeof event.activeDeltaMs === 'number' && Number.isFinite(event.activeDeltaMs) && event.activeDeltaMs > 0) {
      appliedDeltaMs = Math.min(event.activeDeltaMs, maxTickMs);
    }
    if (appliedDeltaMs > 0) {
      state.activeWatchMs += appliedDeltaMs;
      const ts = normalizeTimestamp(event.timestamp);
      if (ts !== null) state.lastPlayedAt = state.lastPlayedAt === null ? ts : Math.max(state.lastPlayedAt, ts);
    }
    if (!state.playCounted && state.activeWatchMs >= resolveThresholdMs(event, stream)) state.playCounted = true;
    return appliedDeltaMs;
  }

  function compactStreamContiguous(stream) {
    let nextSeq = stream.compactedUpToSeq === null ? 0 : stream.compactedUpToSeq + 1;
    while (stream.eventsBySeq.has(nextSeq)) {
      applyEventToState(stream.base, stream.eventsBySeq.get(nextSeq), stream);
      stream.eventsBySeq.delete(nextSeq);
      stream.compactedUpToSeq = nextSeq;
      stream.compactedCount += 1;
      nextSeq += 1;
    }
    while (stream.unsequencedEvents.length > 0) {
      applyEventToState(stream.base, stream.unsequencedEvents.shift(), stream);
      stream.compactedCount += 1;
    }
  }

  function compactStreamIfOverflow(stream) {
    while (stream.eventsBySeq.size + stream.unsequencedEvents.length >= maxEventsPerStream) {
      if (stream.eventsBySeq.size > 0) {
        let minSeq = Infinity;
        for (const k of stream.eventsBySeq.keys()) if (k < minSeq) minSeq = k;
        applyEventToState(stream.base, stream.eventsBySeq.get(minSeq), stream);
        stream.eventsBySeq.delete(minSeq);
        stream.compactedUpToSeq = stream.compactedUpToSeq === null ? minSeq : Math.max(stream.compactedUpToSeq, minSeq);
        stream.compactedCount += 1;
      } else if (stream.unsequencedEvents.length > 0) {
        applyEventToState(stream.base, stream.unsequencedEvents.shift(), stream);
        stream.compactedCount += 1;
      } else break;
    }
  }

  function recomputeStream(stream, targetEventId = null) {
    const state = { ...stream.base };
    let targetAppliedDeltaMs = 0;
    const sortedSeqs = Array.from(stream.eventsBySeq.keys()).sort((a, b) => a - b);
    for (const seq of sortedSeqs) {
      const ev = stream.eventsBySeq.get(seq);
      const delta = applyEventToState(state, ev, stream);
      if (targetEventId && ev.eventId === targetEventId) targetAppliedDeltaMs = delta;
    }
    for (const ev of stream.unsequencedEvents) {
      const delta = applyEventToState(state, ev, stream);
      if (targetEventId && ev.eventId === targetEventId) targetAppliedDeltaMs = delta;
    }
    Object.assign(stream, state);
    return targetAppliedDeltaMs;
  }

  function buildResult({ accepted, deduplicated, reason, assetState, appliedDeltaMs = 0, stream = null }) {
    const snap = assetState ? formatAssetSnapshot(assetState) : null;
    return {
      accepted, deduplicated, reason,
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

  function rejectEvent(reason) {
    rejectedEvents += 1;
    return buildResult({ accepted: false, deduplicated: false, reason, assetState: null });
  }

  function applyEventInMemory(event) {
    if (!event || typeof event !== 'object') return rejectEvent('INVALID_EVENT');
    const eventId = isNonEmptyString(event.eventId) ? event.eventId.trim() : null;
    if (!eventId) return rejectEvent('MISSING_EVENT_ID');
    if (seenEventIds.has(eventId)) {
      deduplicatedEvents += 1;
      const existing = isNonEmptyString(event.assetId) ? assets.get(event.assetId.trim()) || null : null;
      return buildResult({ accepted: false, deduplicated: true, reason: 'DUPLICATE_EVENT_ID', assetState: existing });
    }
    const assetId = isNonEmptyString(event.assetId) ? event.assetId.trim() : null;
    if (!assetId) return rejectEvent('INVALID_ASSET_ID');
    const sessionId = isNonEmptyString(event.sessionId) ? event.sessionId.trim() : null;
    if (!sessionId) return rejectEvent('INVALID_SESSION_ID');
    const generation = normalizeGeneration(event.generation);
    if (generation === null) return rejectEvent('INVALID_GENERATION');
    const type = typeof event.type === 'string' ? event.type.trim() : '';
    if (!VALID_EVENT_TYPES.has(type)) return rejectEvent('INVALID_EVENT_TYPE');
    const hasSeq = event.seq !== undefined && event.seq !== null;
    if (hasSeq && (!Number.isInteger(event.seq) || event.seq < 0)) return rejectEvent('INVALID_SEQ');

    const stream = getOrCreateStream(sessionId, generation, assetId);
    if (hasSeq && (stream.eventsBySeq.has(event.seq) || (stream.compactedUpToSeq !== null && event.seq <= stream.compactedUpToSeq))) {
      recordSeenEventId(eventId);
      deduplicatedEvents += 1;
      return buildResult({ accepted: false, deduplicated: true, reason: 'DUPLICATE_SEQ', assetState: assets.get(assetId) || createInitialAssetState(assetId), stream });
    }

    recordSeenEventId(eventId);
    compactStreamIfOverflow(stream);

    const storedEvent = { eventId, type, seq: hasSeq ? event.seq : null, activeDeltaMs: event.activeDeltaMs, timestamp: event.timestamp, durationSeconds: event.durationSeconds };
    const prevWatchMs = stream.activeWatchMs;
    const prevPlayCounted = stream.playCounted;
    const prevConfirmZero = stream.hasConfirmZero;

    if (hasSeq) stream.eventsBySeq.set(event.seq, storedEvent);
    else stream.unsequencedEvents.push(storedEvent);

    const appliedDeltaMs = recomputeStream(stream, eventId);
    const assetState = getOrCreateAsset(assetId);
    assetState.totalWatchMs += (stream.activeWatchMs - prevWatchMs);
    assetState.effectivePlayCount += (stream.playCounted ? 1 : 0) - (prevPlayCounted ? 1 : 0);
    assetState.confirmZeroCount += (stream.hasConfirmZero ? 1 : 0) - (prevConfirmZero ? 1 : 0);
    if (stream.lastPlayedAt !== null) {
      assetState.lastPlayedAt = assetState.lastPlayedAt === null ? stream.lastPlayedAt : Math.max(assetState.lastPlayedAt, stream.lastPlayedAt);
    }
    assetState.historyStatus = deriveHistoryStatus(assetState);
    return buildResult({ accepted: true, deduplicated: false, reason: 'OK', assetState, appliedDeltaMs, stream });
  }

  function hydrateFromCheckpoint(cp, diagnostics) {
    for (const [assetId, raw] of Object.entries(cp.assetsById)) {
      if (!raw || typeof raw !== 'object') continue;
      const asset = { assetId, historyStatus: raw.historyStatus || HISTORY_STATUS.UNKNOWN, effectivePlayCount: Number(raw.effectivePlayCount) || 0, totalWatchMs: Number(raw.totalWatchMs) || 0, confirmZeroCount: Number(raw.confirmZeroCount) || 0, lastPlayedAt: raw.lastPlayedAt ?? null };
      asset.historyStatus = deriveHistoryStatus(asset);
      assets.set(assetId, asset);
      diagnostics.hydratedAssets += 1;
    }
    const startIdx = Math.max(0, cp.seenEventIds.length - maxBoundedSeenIds);
    for (let i = startIdx; i < cp.seenEventIds.length; i += 1) {
      if (isNonEmptyString(cp.seenEventIds[i])) { seenEventIds.add(cp.seenEventIds[i].trim()); diagnostics.hydratedSeenIds += 1; }
    }
    for (const [key, rawStream] of Object.entries(cp.streams)) {
      if (!rawStream || typeof rawStream !== 'object') continue;
      const b = rawStream.lastBlockedState || {};
      const base = { activeWatchMs: Number(rawStream.activeWatchMs) || 0, playCounted: Boolean(rawStream.playCounted), hasConfirmZero: Boolean(rawStream.hasConfirmZero), lastPlayedAt: rawStream.lastPlayedAt ?? null, isPaused: Boolean(b.isPaused), isSeeking: Boolean(b.isSeeking), isStalled: Boolean(b.isStalled) };
      const eventsBySeq = new Map();
      for (const ev of (Array.isArray(rawStream.pendingOutOfOrderEvents) ? rawStream.pendingOutOfOrderEvents : [])) {
        if (ev && typeof ev === 'object' && Number.isInteger(ev.seq)) eventsBySeq.set(ev.seq, ev);
      }
      const stream = { sessionId: rawStream.sessionId, generation: rawStream.generation, assetId: rawStream.assetId, base, eventsBySeq, unsequencedEvents: [], compactedUpToSeq: Number.isInteger(rawStream.compactedUpToSeq) ? rawStream.compactedUpToSeq : null, compactedCount: Number.isInteger(rawStream.compactedCount) ? rawStream.compactedCount : 0, ...base };
      recomputeStream(stream);
      streams.set(key, stream);
      diagnostics.hydratedStreams += 1;
    }
    checkpointSeq = cp.checkpointSeq;
    lastJournalSeq = cp.checkpointSeq;
    diagnostics.checkpointLoaded = true;
    diagnostics.checkpointSeq = cp.checkpointSeq;
  }

  function loadCheckpointWithRecovery(diagnostics) {
    const switchoverExists = fs.existsSync(switchoverMarkerPath);
    if (switchoverExists) diagnostics.recoveredInterruptedSwitchover = true;

    const primary = parseJsonFileSafe(checkpointPath);
    if (primary.ok && isValidCheckpointObject(primary.data)) {
      hydrateFromCheckpoint(primary.data, diagnostics);
      if (switchoverExists) safeUnlinkSync(checkpointTmpPath);
      return;
    }

    const backup = parseJsonFileSafe(checkpointBakPath);
    if (backup.ok && isValidCheckpointObject(backup.data)) {
      diagnostics.recoveredFromBackup = true;
      hydrateFromCheckpoint(backup.data, diagnostics);
      writeFileAtomicSync(checkpointTmpPath, checkpointPath, JSON.stringify(backup.data));
      safeUnlinkSync(switchoverMarkerPath);
      return;
    }

    if (primary.exists || backup.exists) {
      throw new WatchHistoryCheckpointError(
        CHECKPOINT_ERROR_CODES.CORRUPT_CHECKPOINT_FILE,
        `Corrupt checkpoint file at ${checkpointPath} and no valid backup at ${checkpointBakPath}`,
        { filePath: checkpointPath }
      );
    }
    if (switchoverExists) { safeUnlinkSync(checkpointTmpPath); safeUnlinkSync(switchoverMarkerPath); }
  }

  function replayJournal(diagnostics) {
    if (!fs.existsSync(journalPath)) return;
    const rawJournal = fs.readFileSync(journalPath, 'utf8');
    if (!rawJournal.length) return;

    const hadTrailingNewline = rawJournal.endsWith('\n');
    const rawLines = rawJournal.split(/\r?\n/);
    if (hadTrailingNewline && rawLines[rawLines.length - 1] === '') rawLines.pop();

    const validLines = [];
    for (let i = 0; i < rawLines.length; i += 1) {
      const line = rawLines[i];
      const lineNumber = i + 1;
      const parsedResult = parseJournalLine(line);

      if (!parsedResult.ok) {
        if (i !== rawLines.length - 1) {
          throw new WatchHistoryCheckpointError(
            CHECKPOINT_ERROR_CODES.CORRUPT_JOURNAL_MID_RECORD,
            `Corrupt journal record at line ${lineNumber} in ${journalPath}: ${parsedResult.error.message}`,
            { filePath: journalPath, lineNumber, cause: parsedResult.error }
          );
        }
        writeAndFsyncSync(journalPath, 'w', validLines.length > 0 ? `${validLines.join('\n')}\n` : '');
        diagnostics.recoveredTruncatedTail = true;
        diagnostics.truncatedTailLineNumber = lineNumber;
        diagnostics.truncatedTailBytes = Buffer.byteLength(line, 'utf8');
        break;
      }

      validLines.push(line);
      diagnostics.journalLinesRead += 1;
      const { record } = parsedResult;
      const seq = Number.isInteger(record.journalSeq) ? record.journalSeq : lastJournalSeq + 1;
      if (seq <= checkpointSeq) {
        diagnostics.journalPreCheckpointSkipped += 1;
        lastJournalSeq = Math.max(lastJournalSeq, seq);
        continue;
      }
      const res = applyEventInMemory(record.event);
      if (res.accepted && !res.deduplicated) diagnostics.journalEventsReplayed += 1;
      else if (res.deduplicated) diagnostics.journalDuplicatesSkipped += 1;
      lastJournalSeq = Math.max(lastJournalSeq, seq);
    }

    if (diagnostics.recoveredInterruptedSwitchover) {
      if (lastJournalSeq <= checkpointSeq) writeAndFsyncSync(journalPath, 'w', '');
      safeUnlinkSync(switchoverMarkerPath);
    } else if (!diagnostics.recoveredTruncatedTail && validLines.length > 0 && !hadTrailingNewline) {
      writeAndFsyncSync(journalPath, 'a', '\n');
    }
  }

  function load() {
    fs.mkdirSync(resolvedDir, { recursive: true });
    assets.clear(); streams.clear(); seenEventIds.clear();
    deduplicatedEvents = 0; rejectedEvents = 0; checkpointSeq = 0; lastJournalSeq = 0;
    const nextDiagnostics = createInitialDiagnostics();
    loadCheckpointWithRecovery(nextDiagnostics);
    replayJournal(nextDiagnostics);
    recoveryDiagnostics = nextDiagnostics;
    return { ...recoveryDiagnostics };
  }

  function recordEvent(event) {
    const res = applyEventInMemory(event);
    if (res.accepted && !res.deduplicated) {
      const nextSeq = lastJournalSeq + 1;
      writeAndFsyncSync(journalPath, 'a', `${JSON.stringify({ journalSeq: nextSeq, event })}\n`);
      lastJournalSeq = nextSeq;
    }
    return res;
  }

  function recordEvents(events) {
    if (!Array.isArray(events)) throw new TypeError('events must be an array');
    return events.map(ev => recordEvent(ev));
  }

  function buildCheckpointPayload() {
    const assetsById = {};
    for (const key of Array.from(assets.keys()).sort((a, b) => a.localeCompare(b))) {
      assetsById[key] = { ...assets.get(key) };
    }
    const serializedStreams = {};
    for (const [key, stream] of streams.entries()) {
      compactStreamContiguous(stream);
      recomputeStream(stream);
      const pending = Array.from(stream.eventsBySeq.keys()).sort((a, b) => a - b).map(seq => stream.eventsBySeq.get(seq));
      const entry = {
        sessionId: stream.sessionId, generation: stream.generation, assetId: stream.assetId,
        compactedUpToSeq: stream.compactedUpToSeq, compactedCount: stream.compactedCount,
        playCounted: stream.base.playCounted, activeWatchMs: stream.base.activeWatchMs,
        hasConfirmZero: stream.base.hasConfirmZero, lastPlayedAt: stream.base.lastPlayedAt,
        lastBlockedState: { isPaused: stream.base.isPaused, isSeeking: stream.base.isSeeking, isStalled: stream.base.isStalled }
      };
      if (pending.length > 0) entry.pendingOutOfOrderEvents = pending;
      serializedStreams[key] = entry;
    }
    return {
      version: CHECKPOINT_FORMAT_VERSION,
      checkpointSeq: lastJournalSeq,
      assetsById,
      seenEventIds: Array.from(seenEventIds),
      streams: serializedStreams
    };
  }

  function compact(hooks = {}) {
    const payload = buildCheckpointPayload();
    writeAndFsyncSync(checkpointTmpPath, 'w', JSON.stringify(payload));
    if (fs.existsSync(checkpointPath)) writeFileAtomicSync(checkpointBakTmpPath, checkpointBakPath, fs.readFileSync(checkpointPath, 'utf8'));
    writeAndFsyncSync(switchoverMarkerPath, 'w', JSON.stringify({ phase: 'SWITCHOVER_STARTED', prevCheckpointSeq: checkpointSeq, targetCheckpointSeq: payload.checkpointSeq }));
    if (typeof hooks.afterSwitchoverMarker === 'function') hooks.afterSwitchoverMarker();
    fs.renameSync(checkpointTmpPath, checkpointPath);
    if (typeof hooks.afterCheckpointRename === 'function') hooks.afterCheckpointRename();
    writeAndFsyncSync(journalPath, 'w', '');
    checkpointSeq = payload.checkpointSeq;
    safeUnlinkSync(switchoverMarkerPath);
    return {
      checkpointSeq, assetsCount: Object.keys(payload.assetsById).length,
      streamsCount: Object.keys(payload.streams).length, seenEventIdsCount: payload.seenEventIds.length,
      checkpointPath, checkpointBakPath, journalPath
    };
  }

  function getAssetHistory(assetId) {
    return isNonEmptyString(assetId)
      ? formatAssetSnapshot(assets.get(assetId.trim()) || createInitialAssetState(assetId.trim()))
      : formatAssetSnapshot(createInitialAssetState(''));
  }

  function getAllAssetHistories() {
    const out = {};
    for (const key of Array.from(assets.keys()).sort((a, b) => a.localeCompare(b))) out[key] = formatAssetSnapshot(assets.get(key));
    return out;
  }

  function getStreamState(sessionId, generation, assetId) {
    if (!isNonEmptyString(sessionId) || !isNonEmptyString(assetId)) return null;
    const normGen = normalizeGeneration(generation);
    if (normGen === null) return null;
    const stream = streams.get(makeStreamKey(sessionId.trim(), normGen, assetId.trim()));
    if (!stream) return null;
    return {
      sessionId: stream.sessionId, generation: stream.generation, assetId: stream.assetId,
      activeWatchMs: stream.activeWatchMs, playCounted: stream.playCounted,
      compactedUpToSeq: stream.compactedUpToSeq, pendingOutOfOrderCount: stream.eventsBySeq.size,
      appliedSeqCount: stream.compactedCount + stream.eventsBySeq.size,
      isPaused: stream.isPaused, isSeeking: stream.isSeeking, isStalled: stream.isStalled
    };
  }

  load();

  return {
    load, recordEvent, recordEvents, compact, getAssetHistory, getAllAssetHistories, getStreamState,
    hasProcessedEvent: id => (isNonEmptyString(id) ? seenEventIds.has(id.trim()) : false),
    getStats: () => ({ trackedAssets: assets.size, activeStreams: streams.size, processedEvents: seenEventIds.size, deduplicatedEvents, rejectedEvents, checkpointSeq, lastJournalSeq }),
    toVerifiedHistoryMap: () => toVerifiedHistoryMap({ getAllAssetHistories }),
    getRecoveryDiagnostics: () => ({ ...recoveryDiagnostics }),
    getPaths: () => ({ storageDir: resolvedDir, journalPath, checkpointPath, checkpointTmpPath, checkpointBakPath, switchoverMarkerPath })
  };
}

export { toVerifiedHistoryMap };
