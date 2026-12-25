/**
 * Bounded Long-Term Watch History Checkpoint & Recovery Store
 *
 * Delegates ALL watch-event state machine semantics to `createWatchHistoryLedger`
 * (`watch-history-ledger.mjs`) and adds:
 * - Append-only NDJSON write-ahead log (`ledger.journal.ndjson`) with `fsyncSync`
 *   written BEFORE mutating live ledger state
 * - Bounded-growth checkpoints (`ledger.checkpoint.json`) via `exportCheckpointState()`
 *   and `hydrateCheckpointState()`
 * - Atomic switchover with backup + previous-journal retention (`ledger.checkpoint.bak`
 *   + `ledger.journal.prev.ndjson`) so corrupt primary checkpoints recover 100% of
 *   committed records or fail explicitly with `CORRUPT_CHECKPOINT_DATA_GAP`
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  createWatchHistoryLedger,
  toVerifiedHistoryMap
} from './watch-history-ledger.mjs';
import { isNonEmptyString } from './watch-history-ledger-helpers.mjs';

export const CHECKPOINT_FORMAT_VERSION = 2;

export const CHECKPOINT_ERROR_CODES = Object.freeze({
  INVALID_STORAGE_DIR: 'INVALID_STORAGE_DIR',
  CORRUPT_CHECKPOINT_FILE: 'CORRUPT_CHECKPOINT_FILE',
  CORRUPT_CHECKPOINT_DATA_GAP: 'CORRUPT_CHECKPOINT_DATA_GAP',
  CORRUPT_JOURNAL_MID_RECORD: 'CORRUPT_JOURNAL_MID_RECORD'
});

export class WatchHistoryCheckpointError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'WatchHistoryCheckpointError';
    this.code = code;
    Object.assign(this, details);
  }
}

function deepCloneAndFreeze(value, seen = new WeakMap()) {
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return seen.get(value);
  if (value instanceof Date) return Object.freeze(new Date(value.getTime()));
  if (Array.isArray(value)) {
    const copy = [];
    seen.set(value, copy);
    for (let i = 0; i < value.length; i += 1) copy.push(deepCloneAndFreeze(value[i], seen));
    return Object.freeze(copy);
  }
  const copy = {};
  seen.set(value, copy);
  for (const key of Object.keys(value)) copy[key] = deepCloneAndFreeze(value[key], seen);
  return Object.freeze(copy);
}

function writeAndFsyncSync(fsOps, filePath, flag, content = '') {
  const fd = fsOps.openSync(filePath, flag);
  try {
    if (content.length > 0) fsOps.writeSync(fd, content, null, 'utf8');
    fsOps.fsyncSync(fd);
  } finally {
    fsOps.closeSync(fd);
  }
}

function writeFileAtomicSync(fsOps, tmpPath, targetPath, content) {
  writeAndFsyncSync(fsOps, tmpPath, 'w', content);
  fsOps.renameSync(tmpPath, targetPath);
}

function safeUnlinkSync(fsOps, p) {
  try {
    if (fsOps.existsSync(p)) fsOps.unlinkSync(p);
  } catch {
    /* best-effort */
  }
}

function createInitialDiagnostics() {
  return {
    checkpointLoaded: false,
    snapshotLoaded: false,
    recoveredFromBackup: false,
    recoveredFromBackupWithJournal: false,
    recoveredInterruptedSwitchover: false,
    checkpointSeq: 0,
    snapshotSeq: 0,
    snapshotEventsReplayed: 0,
    hydratedAssets: 0,
    hydratedStreams: 0,
    hydratedSeenIds: 0,
    journalLinesRead: 0,
    journalEventsReplayed: 0,
    journalDuplicatesSkipped: 0,
    journalPreCheckpointSkipped: 0,
    recoveredTruncatedTail: false,
    truncatedTailLineNumber: null,
    truncatedTailBytes: 0
  };
}

function isValidCheckpointObject(cp) {
  return Boolean(
    cp &&
    typeof cp === 'object' &&
    cp.version === CHECKPOINT_FORMAT_VERSION &&
    Number.isInteger(cp.checkpointSeq) &&
    cp.checkpointSeq >= 0 &&
    cp.assetsById &&
    typeof cp.assetsById === 'object' &&
    !Array.isArray(cp.assetsById) &&
    Array.isArray(cp.seenEventIds) &&
    cp.streams &&
    typeof cp.streams === 'object' &&
    !Array.isArray(cp.streams)
  );
}

function parseJsonFileSafe(fsOps, filePath) {
  if (!fsOps.existsSync(filePath)) return { exists: false, ok: false, data: null };
  try {
    return { exists: true, ok: true, data: JSON.parse(fsOps.readFileSync(filePath, 'utf8')) };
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

function parsePrevJournalStrict(fsOps, prevJournalPath, backupCheckpointSeq) {
  if (!fsOps.existsSync(prevJournalPath)) {
    return { ok: false, reason: 'MISSING_PREV_JOURNAL' };
  }
  const raw = fsOps.readFileSync(prevJournalPath, 'utf8');
  if (raw.length === 0) {
    return { ok: true, records: [] };
  }
  const lines = raw.split(/\r?\n/);
  if (raw.endsWith('\n') && lines[lines.length - 1] === '') {
    lines.pop();
  }
  const records = [];
  let expectedNextSeq = backupCheckpointSeq + 1;
  for (let i = 0; i < lines.length; i += 1) {
    const parsed = parseJournalLine(lines[i]);
    if (!parsed.ok) {
      return { ok: false, reason: 'CORRUPT_PREV_JOURNAL_LINE', lineNumber: i + 1 };
    }
    const { record } = parsed;
    if (Number.isInteger(record.journalSeq) && record.journalSeq > backupCheckpointSeq) {
      if (record.journalSeq !== expectedNextSeq) {
        return {
          ok: false,
          reason: 'PREV_JOURNAL_SEQ_GAP',
          expectedSeq: expectedNextSeq,
          actualSeq: record.journalSeq
        };
      }
      expectedNextSeq += 1;
    }
    records.push(record);
  }
  return { ok: true, records };
}

/**
 * Create a bounded-growth persistent watch history store backed by
 * `createWatchHistoryLedger` + WAL + bounded atomic checkpoints.
 */
export function createBoundedWatchHistoryCheckpointStore(config = {}) {
  const storageDir = typeof config?.storageDir === 'string' ? config.storageDir.trim() : '';
  if (!storageDir) {
    throw new WatchHistoryCheckpointError(
      CHECKPOINT_ERROR_CODES.INVALID_STORAGE_DIR,
      'storageDir is required and must be a non-empty string'
    );
  }

  const ledgerFactory = typeof config.ledgerFactory === 'function'
    ? config.ledgerFactory
    : createWatchHistoryLedger;
  const fsOps = {
    ...fs,
    ...(config.fsOps && typeof config.fsOps === 'object' ? config.fsOps : {})
  };

  const mergedLedgerOptions = {
    ...(config.ledgerOptions || {}),
    ...(config.effectiveThresholdMs !== undefined ? { effectiveThresholdMs: config.effectiveThresholdMs } : {}),
    ...(config.thresholdResolver !== undefined ? { thresholdResolver: config.thresholdResolver } : {}),
    ...(config.maxTickMs !== undefined ? { maxTickMs: config.maxTickMs } : {}),
    ...(config.maxBoundedSeenIds !== undefined ? { maxSeenEventIds: config.maxBoundedSeenIds } : {}),
    ...(config.maxActiveStreams !== undefined ? { maxStreams: config.maxActiveStreams } : {}),
    ...(config.maxEventsPerStream !== undefined ? { maxEventsPerStream: config.maxEventsPerStream } : {})
  };

  const resolvedDir = path.resolve(storageDir);
  const journalPath = path.join(resolvedDir, 'ledger.journal.ndjson');
  const journalPrevPath = path.join(resolvedDir, 'ledger.journal.prev.ndjson');
  const journalPrevTmpPath = path.join(resolvedDir, 'ledger.journal.prev.tmp');
  const checkpointPath = path.join(resolvedDir, 'ledger.checkpoint.json');
  const checkpointTmpPath = path.join(resolvedDir, 'ledger.checkpoint.tmp');
  const checkpointBakPath = path.join(resolvedDir, 'ledger.checkpoint.bak');
  const checkpointBakTmpPath = path.join(resolvedDir, 'ledger.checkpoint.bak.tmp');
  const switchoverMarkerPath = path.join(resolvedDir, 'ledger.checkpoint.switchover.json');

  fsOps.mkdirSync(resolvedDir, { recursive: true });

  let ledger = ledgerFactory(mergedLedgerOptions);
  let checkpointSeq = 0;
  let lastJournalSeq = 0;
  let committedEventsCount = 0;
  let recoveryDiagnostics = createInitialDiagnostics();

  function buildCheckpointPayload() {
    return {
      version: CHECKPOINT_FORMAT_VERSION,
      checkpointSeq: lastJournalSeq,
      committedEventsCount,
      ...ledger.exportCheckpointState()
    };
  }

  function applyHydratedCheckpoint(cp, diagnostics) {
    const counts = ledger.hydrateCheckpointState(cp);
    checkpointSeq = cp.checkpointSeq;
    lastJournalSeq = cp.checkpointSeq;
    committedEventsCount = Number.isInteger(cp.committedEventsCount) ? cp.committedEventsCount : 0;

    diagnostics.hydratedAssets = counts.hydratedAssets;
    diagnostics.hydratedStreams = counts.hydratedStreams;
    diagnostics.hydratedSeenIds = counts.hydratedSeenIds;
    diagnostics.checkpointLoaded = true;
    diagnostics.snapshotLoaded = true;
    diagnostics.checkpointSeq = cp.checkpointSeq;
    diagnostics.snapshotSeq = cp.checkpointSeq;
    diagnostics.snapshotEventsReplayed = committedEventsCount;
  }

  function recoverFromBackupAndPrevJournal(diagnostics, primaryErrorCause) {
    const backup = parseJsonFileSafe(fsOps, checkpointBakPath);
    if (!backup.exists || !backup.ok || !isValidCheckpointObject(backup.data)) {
      throw new WatchHistoryCheckpointError(
        CHECKPOINT_ERROR_CODES.CORRUPT_CHECKPOINT_DATA_GAP,
        `Corrupt primary checkpoint at ${checkpointPath} and missing or invalid backup at ${checkpointBakPath}`,
        { filePath: checkpointPath, backupPath: checkpointBakPath, cause: primaryErrorCause || backup.error }
      );
    }

    const prevJournal = parsePrevJournalStrict(fsOps, journalPrevPath, backup.data.checkpointSeq);
    if (!prevJournal.ok) {
      throw new WatchHistoryCheckpointError(
        CHECKPOINT_ERROR_CODES.CORRUPT_CHECKPOINT_DATA_GAP,
        `Corrupt primary checkpoint at ${checkpointPath} and cannot recover without data gap (${prevJournal.reason})`,
        { filePath: checkpointPath, backupPath: checkpointBakPath, journalPrevPath, reason: prevJournal.reason }
      );
    }

    applyHydratedCheckpoint(backup.data, diagnostics);

    for (const record of prevJournal.records) {
      const seq = Number.isInteger(record.journalSeq) ? record.journalSeq : lastJournalSeq + 1;
      if (seq <= checkpointSeq) {
        lastJournalSeq = Math.max(lastJournalSeq, seq);
        continue;
      }
      const ev = deepCloneAndFreeze(record.event);
      const res = ledger.recordEvent(ev);
      if (res.accepted && !res.deduplicated) {
        committedEventsCount += 1;
      }
      lastJournalSeq = Math.max(lastJournalSeq, seq);
    }

    checkpointSeq = lastJournalSeq;
    diagnostics.recoveredFromBackup = true;
    diagnostics.recoveredFromBackupWithJournal = true;
    diagnostics.checkpointSeq = checkpointSeq;
    diagnostics.snapshotSeq = checkpointSeq;
    diagnostics.snapshotEventsReplayed = committedEventsCount;

    // Repair primary checkpoint without overwriting .bak or .prev.ndjson
    writeFileAtomicSync(fsOps, checkpointTmpPath, checkpointPath, JSON.stringify(buildCheckpointPayload()));
    safeUnlinkSync(fsOps, switchoverMarkerPath);
  }

  function loadCheckpointWithRecovery(diagnostics) {
    const switchoverExists = fsOps.existsSync(switchoverMarkerPath);
    if (switchoverExists) diagnostics.recoveredInterruptedSwitchover = true;

    const primary = parseJsonFileSafe(fsOps, checkpointPath);
    if (primary.ok && isValidCheckpointObject(primary.data)) {
      applyHydratedCheckpoint(primary.data, diagnostics);
      if (switchoverExists) safeUnlinkSync(fsOps, checkpointTmpPath);
      return;
    }

    if (primary.exists || fsOps.existsSync(checkpointBakPath)) {
      recoverFromBackupAndPrevJournal(diagnostics, primary.error);
      return;
    }

    if (switchoverExists) {
      safeUnlinkSync(fsOps, checkpointTmpPath);
      safeUnlinkSync(fsOps, switchoverMarkerPath);
    }
  }

  function replayJournal(diagnostics) {
    if (!fsOps.existsSync(journalPath)) return;
    const rawJournal = fsOps.readFileSync(journalPath, 'utf8');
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
        writeAndFsyncSync(fsOps, journalPath, 'w', validLines.length > 0 ? `${validLines.join('\n')}\n` : '');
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
      const ev = deepCloneAndFreeze(record.event);
      const res = ledger.recordEvent(ev);
      if (res.accepted && !res.deduplicated) {
        committedEventsCount += 1;
        diagnostics.journalEventsReplayed += 1;
      } else if (res.deduplicated) {
        diagnostics.journalDuplicatesSkipped += 1;
      }
      lastJournalSeq = Math.max(lastJournalSeq, seq);
    }

    if (diagnostics.recoveredInterruptedSwitchover) {
      if (lastJournalSeq <= checkpointSeq) writeAndFsyncSync(fsOps, journalPath, 'w', '');
      safeUnlinkSync(fsOps, switchoverMarkerPath);
    } else if (!diagnostics.recoveredTruncatedTail && validLines.length > 0 && !hadTrailingNewline) {
      writeAndFsyncSync(fsOps, journalPath, 'a', '\n');
    }
  }

  function load() {
    fsOps.mkdirSync(resolvedDir, { recursive: true });
    ledger = ledgerFactory(mergedLedgerOptions);
    checkpointSeq = 0;
    lastJournalSeq = 0;
    committedEventsCount = 0;
    const nextDiagnostics = createInitialDiagnostics();
    loadCheckpointWithRecovery(nextDiagnostics);
    replayJournal(nextDiagnostics);
    recoveryDiagnostics = nextDiagnostics;
    return { ...recoveryDiagnostics };
  }

  function commitFrozenEvent(event) {
    // Non-mutating pre-check: live ledger stays 100% untouched if WAL write/fsync fails.
    const check = ledger.canAcceptEvent(event);
    if (!check.accepted || check.deduplicated) {
      return ledger.recordEvent(event);
    }

    const nextSeq = lastJournalSeq + 1;
    const entryLine = `${JSON.stringify({ journalSeq: nextSeq, event })}\n`;
    writeAndFsyncSync(fsOps, journalPath, 'a', entryLine);

    const res = ledger.recordEvent(event);
    lastJournalSeq = nextSeq;
    if (res.accepted && !res.deduplicated) {
      committedEventsCount += 1;
    }
    return res;
  }

  function recordEvent(rawEvent) {
    return commitFrozenEvent(deepCloneAndFreeze(rawEvent));
  }

  function recordEvents(events) {
    if (!Array.isArray(events)) throw new TypeError('events must be an array');
    const frozenEvents = events.map(ev => deepCloneAndFreeze(ev));
    return frozenEvents.map(ev => commitFrozenEvent(ev));
  }

  function compact(hooks = {}) {
    const payload = buildCheckpointPayload();
    writeAndFsyncSync(fsOps, checkpointTmpPath, 'w', JSON.stringify(payload));
    if (fsOps.existsSync(checkpointPath)) {
      writeFileAtomicSync(fsOps, checkpointBakTmpPath, checkpointBakPath, fsOps.readFileSync(checkpointPath, 'utf8'));
    }
    const activeJournalContent = fsOps.existsSync(journalPath) ? fsOps.readFileSync(journalPath, 'utf8') : '';
    writeFileAtomicSync(fsOps, journalPrevTmpPath, journalPrevPath, activeJournalContent);

    writeAndFsyncSync(
      fsOps,
      switchoverMarkerPath,
      'w',
      JSON.stringify({
        phase: 'SWITCHOVER_STARTED',
        prevCheckpointSeq: checkpointSeq,
        targetCheckpointSeq: payload.checkpointSeq
      })
    );
    if (typeof hooks.afterSwitchoverMarker === 'function') hooks.afterSwitchoverMarker();
    fsOps.renameSync(checkpointTmpPath, checkpointPath);
    if (typeof hooks.afterCheckpointRename === 'function') hooks.afterCheckpointRename();
    writeAndFsyncSync(fsOps, journalPath, 'w', '');
    checkpointSeq = payload.checkpointSeq;
    safeUnlinkSync(fsOps, switchoverMarkerPath);

    return {
      checkpointSeq,
      snapshotSeq: checkpointSeq,
      committedEventsCount,
      assetsCount: Object.keys(payload.assetsById).length,
      streamsCount: Object.keys(payload.streams).length,
      seenEventIdsCount: payload.seenEventIds.length,
      checkpointPath,
      snapshotPath: checkpointPath,
      checkpointBakPath,
      journalPrevPath,
      journalPath
    };
  }

  load();

  return {
    load,
    recordEvent,
    recordEvents,
    compact,
    getAssetHistory: assetId => ledger.getAssetHistory(assetId),
    getAllAssetHistories: () => ledger.getAllAssetHistories(),
    getStreamState: (sessionId, generation, assetId) => ledger.getStreamState(sessionId, generation, assetId),
    hasProcessedEvent: id => (isNonEmptyString(id) ? ledger.hasProcessedEvent(id) : false),
    getStats: () => ({
      ...ledger.getStats(),
      checkpointSeq,
      snapshotSeq: checkpointSeq,
      lastJournalSeq,
      committedEventsCount
    }),
    toVerifiedHistoryMap: () => toVerifiedHistoryMap(ledger),
    getRecoveryDiagnostics: () => ({ ...recoveryDiagnostics }),
    getPaths: () => ({
      storageDir: resolvedDir,
      journalPath,
      journalPrevPath,
      checkpointPath,
      snapshotPath: checkpointPath,
      checkpointTmpPath,
      snapshotTmpPath: checkpointTmpPath,
      checkpointBakPath,
      checkpointBakTmpPath,
      switchoverMarkerPath
    })
  };
}

export { toVerifiedHistoryMap };
