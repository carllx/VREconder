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

import crypto from 'node:crypto';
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

function sha256Hex(content) {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

function isValidCheckpointMetaObject(meta) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return false;
  if (meta.version !== CHECKPOINT_FORMAT_VERSION) return false;
  if (!Number.isInteger(meta.prevCheckpointSeq) || meta.prevCheckpointSeq < 0) return false;
  if (!Number.isInteger(meta.latestCheckpointSeq) || meta.latestCheckpointSeq < meta.prevCheckpointSeq) return false;
  if (!Number.isInteger(meta.expectedPrevRecordCount) || meta.expectedPrevRecordCount < 0) return false;
  if (typeof meta.expectedPrevSha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(meta.expectedPrevSha256)) return false;

  if (meta.expectedPrevRecordCount === 0) {
    return (
      meta.expectedPrevFirstSeq === null &&
      meta.expectedPrevLastSeq === null &&
      meta.latestCheckpointSeq === meta.prevCheckpointSeq
    );
  }
  return (
    Number.isInteger(meta.expectedPrevFirstSeq) &&
    Number.isInteger(meta.expectedPrevLastSeq) &&
    meta.expectedPrevFirstSeq === meta.prevCheckpointSeq + 1 &&
    meta.expectedPrevLastSeq === meta.latestCheckpointSeq &&
    meta.expectedPrevLastSeq - meta.expectedPrevFirstSeq + 1 === meta.expectedPrevRecordCount
  );
}

function analyzeJournalContent(raw, prevCheckpointSeq, latestCheckpointSeq) {
  const sha256 = sha256Hex(raw);
  if (raw.length === 0) {
    return { ok: true, records: [], sha256, firstSeq: null, lastSeq: null };
  }
  const lines = raw.split(/\r?\n/);
  if (raw.endsWith('\n') && lines[lines.length - 1] === '') {
    lines.pop();
  }
  const records = [];
  let expectedNextSeq = prevCheckpointSeq + 1;
  for (let i = 0; i < lines.length; i += 1) {
    const parsed = parseJournalLine(lines[i]);
    if (!parsed.ok) {
      return { ok: false, reason: 'CORRUPT_PREV_JOURNAL_LINE', lineNumber: i + 1 };
    }
    const { record } = parsed;
    if (!Number.isInteger(record.journalSeq)) {
      return { ok: false, reason: 'MISSING_PREV_JOURNAL_SEQ', lineNumber: i + 1 };
    }
    if (record.journalSeq !== expectedNextSeq) {
      return {
        ok: false,
        reason: 'PREV_JOURNAL_SEQ_GAP',
        expectedSeq: expectedNextSeq,
        actualSeq: record.journalSeq
      };
    }
    expectedNextSeq += 1;
    records.push(record);
  }
  const firstSeq = records.length > 0 ? records[0].journalSeq : null;
  const lastSeq = records.length > 0 ? records[records.length - 1].journalSeq : null;
  if (records.length > 0 && lastSeq !== latestCheckpointSeq) {
    return {
      ok: false,
      reason: 'PREV_JOURNAL_ENDPOINT_MISMATCH',
      expectedLastSeq: latestCheckpointSeq,
      actualLastSeq: lastSeq
    };
  }
  return { ok: true, records, sha256, firstSeq, lastSeq };
}

function parsePrevJournalStrict(fsOps, prevJournalPath, meta) {
  if (!fsOps.existsSync(prevJournalPath)) {
    return { ok: false, reason: 'MISSING_PREV_JOURNAL' };
  }
  const raw = fsOps.readFileSync(prevJournalPath, 'utf8');
  if (sha256Hex(raw) !== meta.expectedPrevSha256) {
    return { ok: false, reason: 'PREV_JOURNAL_SHA256_MISMATCH' };
  }
  const analyzed = analyzeJournalContent(raw, meta.prevCheckpointSeq, meta.latestCheckpointSeq);
  if (!analyzed.ok) {
    return analyzed;
  }
  if (analyzed.records.length !== meta.expectedPrevRecordCount) {
    return { ok: false, reason: 'PREV_JOURNAL_COUNT_MISMATCH' };
  }
  if (analyzed.firstSeq !== meta.expectedPrevFirstSeq || analyzed.lastSeq !== meta.expectedPrevLastSeq) {
    return { ok: false, reason: 'PREV_JOURNAL_SEQ_RANGE_MISMATCH' };
  }
  return { ok: true, records: analyzed.records };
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
  const checkpointMetaPath = path.join(resolvedDir, 'ledger.checkpoint.meta.json');
  const checkpointMetaTmpPath = path.join(resolvedDir, 'ledger.checkpoint.meta.tmp');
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

    const meta = parseJsonFileSafe(fsOps, checkpointMetaPath);
    if (!meta.exists || !meta.ok || !isValidCheckpointMetaObject(meta.data)) {
      throw new WatchHistoryCheckpointError(
        CHECKPOINT_ERROR_CODES.CORRUPT_CHECKPOINT_DATA_GAP,
        `Corrupt primary checkpoint at ${checkpointPath} and missing or invalid checkpoint metadata at ${checkpointMetaPath}`,
        { filePath: checkpointPath, checkpointMetaPath, reason: 'MISSING_OR_INVALID_META', cause: meta.error }
      );
    }

    if (backup.data.checkpointSeq !== meta.data.prevCheckpointSeq) {
      throw new WatchHistoryCheckpointError(
        CHECKPOINT_ERROR_CODES.CORRUPT_CHECKPOINT_DATA_GAP,
        `Corrupt primary checkpoint at ${checkpointPath}: backup checkpointSeq (${backup.data.checkpointSeq}) does not match meta.prevCheckpointSeq (${meta.data.prevCheckpointSeq})`,
        { filePath: checkpointPath, backupPath: checkpointBakPath, checkpointMetaPath, reason: 'BACKUP_META_SEQ_MISMATCH' }
      );
    }

    const prevJournal = parsePrevJournalStrict(fsOps, journalPrevPath, meta.data);
    if (!prevJournal.ok) {
      throw new WatchHistoryCheckpointError(
        CHECKPOINT_ERROR_CODES.CORRUPT_CHECKPOINT_DATA_GAP,
        `Corrupt primary checkpoint at ${checkpointPath} and cannot recover without data gap (${prevJournal.reason})`,
        { filePath: checkpointPath, backupPath: checkpointBakPath, checkpointMetaPath, journalPrevPath, reason: prevJournal.reason }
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
    const analyzed = analyzeJournalContent(activeJournalContent, checkpointSeq, payload.checkpointSeq);
    if (!analyzed.ok) {
      throw new WatchHistoryCheckpointError(
        CHECKPOINT_ERROR_CODES.CORRUPT_CHECKPOINT_DATA_GAP,
        `Cannot compact with inconsistent active journal (${analyzed.reason})`,
        { journalPath, reason: analyzed.reason }
      );
    }
    const metaPayload = {
      version: CHECKPOINT_FORMAT_VERSION,
      prevCheckpointSeq: checkpointSeq,
      latestCheckpointSeq: payload.checkpointSeq,
      expectedPrevRecordCount: analyzed.records.length,
      expectedPrevFirstSeq: analyzed.firstSeq,
      expectedPrevLastSeq: analyzed.lastSeq,
      expectedPrevSha256: analyzed.sha256
    };
    writeFileAtomicSync(fsOps, journalPrevTmpPath, journalPrevPath, activeJournalContent);
    writeFileAtomicSync(fsOps, checkpointMetaTmpPath, checkpointMetaPath, JSON.stringify(metaPayload));

    writeAndFsyncSync(
      fsOps,
      switchoverMarkerPath,
      'w',
      JSON.stringify({
        phase: 'SWITCHOVER_STARTED',
        prevCheckpointSeq: checkpointSeq,
        targetCheckpointSeq: payload.checkpointSeq,
        expectedPrevRecordCount: metaPayload.expectedPrevRecordCount,
        expectedPrevSha256: metaPayload.expectedPrevSha256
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
      checkpointMetaPath,
      checkpointMetaTmpPath,
      switchoverMarkerPath
    })
  };
}

export { toVerifiedHistoryMap };
