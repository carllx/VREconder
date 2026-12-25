/**
 * Offline Persistent Watch History Store (WAL + Atomic Snapshot)
 * Ticket 34.4
 *
 * Wraps `createWatchHistoryLedger` with:
 * - Append-only NDJSON write-ahead log (`ledger.journal.ndjson`) with `fs.fsyncSync`
 * - Atomic JSON snapshots (`ledger.snapshot.json` via `ledger.snapshot.tmp` + `fs.fsyncSync` + `fs.renameSync`)
 * - Crash-safe restart recovery (truncates incomplete tail line, fails explicitly on corrupt mid-record or corrupt snapshot)
 * - Idempotent replay across snapshot and journal
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  createWatchHistoryLedger,
  toVerifiedHistoryMap
} from './watch-history-ledger.mjs';

export const PERSISTENCE_FORMAT_VERSION = 1;

export const PERSISTENCE_ERROR_CODES = Object.freeze({
  INVALID_STORAGE_DIR: 'INVALID_STORAGE_DIR',
  CORRUPT_SNAPSHOT_FILE: 'CORRUPT_SNAPSHOT_FILE',
  CORRUPT_JOURNAL_MID_RECORD: 'CORRUPT_JOURNAL_MID_RECORD'
});

export class WatchHistoryPersistenceError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'WatchHistoryPersistenceError';
    this.code = code;
    Object.assign(this, details);
  }
}

function appendLineSync(filePath, line) {
  const fd = fs.openSync(filePath, 'a');
  try {
    fs.writeSync(fd, line, null, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function truncateFileSync(filePath, content = '') {
  const fd = fs.openSync(filePath, 'w');
  try {
    if (content.length > 0) {
      fs.writeSync(fd, content, null, 'utf8');
    }
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function writeFileAtomicSync(tmpPath, targetPath, content) {
  const fd = fs.openSync(tmpPath, 'w');
  try {
    fs.writeSync(fd, content, null, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, targetPath);
}

function createInitialDiagnostics() {
  return {
    snapshotLoaded: false,
    snapshotSeq: 0,
    snapshotEventsReplayed: 0,
    journalLinesRead: 0,
    journalEventsReplayed: 0,
    journalDuplicatesSkipped: 0,
    recoveredTruncatedTail: false,
    truncatedTailLineNumber: null,
    truncatedTailBytes: 0
  };
}

function validateSnapshotObject(snap, snapshotPath) {
  if (
    !snap ||
    typeof snap !== 'object' ||
    snap.version !== PERSISTENCE_FORMAT_VERSION ||
    typeof snap.snapshotSeq !== 'number' ||
    !Number.isInteger(snap.snapshotSeq) ||
    snap.snapshotSeq < 0 ||
    !Array.isArray(snap.replayedEvents)
  ) {
    throw new WatchHistoryPersistenceError(
      PERSISTENCE_ERROR_CODES.CORRUPT_SNAPSHOT_FILE,
      `Corrupt or invalid snapshot structure in ${snapshotPath}`,
      { filePath: snapshotPath }
    );
  }
}

function parseJournalLine(line) {
  if (line.trim() === '') {
    return { ok: false, error: new Error('Empty journal line') };
  }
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
 * Create a persistent watch history store backed by an append-only WAL and atomic snapshots.
 *
 * @param {Object} config
 * @param {string} config.storageDir Mandatory directory for WAL and snapshot files
 * @param {Object} [config.ledgerOptions] Options forwarded to `ledgerFactory`
 * @param {Function} [config.ledgerFactory] Factory defaulting to `createWatchHistoryLedger`
 */
export function createPersistentWatchHistoryStore(config = {}) {
  const storageDir = typeof config?.storageDir === 'string' ? config.storageDir.trim() : '';
  if (!storageDir) {
    throw new WatchHistoryPersistenceError(
      PERSISTENCE_ERROR_CODES.INVALID_STORAGE_DIR,
      'storageDir is required and must be a non-empty string'
    );
  }

  const ledgerOptions = config.ledgerOptions || {};
  const ledgerFactory = typeof config.ledgerFactory === 'function'
    ? config.ledgerFactory
    : createWatchHistoryLedger;

  const resolvedDir = path.resolve(storageDir);
  const journalPath = path.join(resolvedDir, 'ledger.journal.ndjson');
  const snapshotPath = path.join(resolvedDir, 'ledger.snapshot.json');
  const snapshotTmpPath = path.join(resolvedDir, 'ledger.snapshot.tmp');

  fs.mkdirSync(resolvedDir, { recursive: true });

  let ledger = ledgerFactory(ledgerOptions);
  let committedEvents = [];
  let snapshotSeq = 0;
  let lastJournalSeq = 0;
  let recoveryDiagnostics = createInitialDiagnostics();

  function replaySnapshot(targetLedger, diagnostics) {
    if (!fs.existsSync(snapshotPath)) {
      return;
    }

    const raw = fs.readFileSync(snapshotPath, 'utf8');
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new WatchHistoryPersistenceError(
        PERSISTENCE_ERROR_CODES.CORRUPT_SNAPSHOT_FILE,
        `Failed to parse snapshot JSON at ${snapshotPath}: ${err.message}`,
        { filePath: snapshotPath, cause: err }
      );
    }

    validateSnapshotObject(parsed, snapshotPath);

    for (const ev of parsed.replayedEvents) {
      const res = targetLedger.recordEvent(ev);
      if (res.accepted && !res.deduplicated) {
        committedEvents.push(ev);
        diagnostics.snapshotEventsReplayed += 1;
      }
    }

    snapshotSeq = parsed.snapshotSeq;
    lastJournalSeq = parsed.snapshotSeq;
    diagnostics.snapshotLoaded = true;
    diagnostics.snapshotSeq = parsed.snapshotSeq;
  }

  function replayJournal(targetLedger, diagnostics) {
    if (!fs.existsSync(journalPath)) {
      return;
    }

    const rawJournal = fs.readFileSync(journalPath, 'utf8');
    if (rawJournal.length === 0) {
      return;
    }

    const hadTrailingNewline = rawJournal.endsWith('\n');
    const rawLines = rawJournal.split(/\r?\n/);
    if (hadTrailingNewline && rawLines[rawLines.length - 1] === '') {
      rawLines.pop();
    }

    const validLines = [];
    for (let i = 0; i < rawLines.length; i += 1) {
      const line = rawLines[i];
      const lineNumber = i + 1;
      const isLastLine = i === rawLines.length - 1;
      const parsedResult = parseJournalLine(line);

      if (!parsedResult.ok) {
        if (!isLastLine) {
          throw new WatchHistoryPersistenceError(
            PERSISTENCE_ERROR_CODES.CORRUPT_JOURNAL_MID_RECORD,
            `Corrupt journal record at line ${lineNumber} in ${journalPath}: ${parsedResult.error.message}`,
            { filePath: journalPath, lineNumber, cause: parsedResult.error }
          );
        }

        const repairedContent = validLines.length > 0 ? `${validLines.join('\n')}\n` : '';
        truncateFileSync(journalPath, repairedContent);
        diagnostics.recoveredTruncatedTail = true;
        diagnostics.truncatedTailLineNumber = lineNumber;
        diagnostics.truncatedTailBytes = Buffer.byteLength(line, 'utf8');
        break;
      }

      validLines.push(line);
      diagnostics.journalLinesRead += 1;

      const { record } = parsedResult;
      const res = targetLedger.recordEvent(record.event);
      if (res.accepted && !res.deduplicated) {
        committedEvents.push(record.event);
        diagnostics.journalEventsReplayed += 1;
      } else if (res.deduplicated) {
        diagnostics.journalDuplicatesSkipped += 1;
      }

      if (typeof record.journalSeq === 'number' && Number.isInteger(record.journalSeq)) {
        lastJournalSeq = Math.max(lastJournalSeq, record.journalSeq);
      } else {
        lastJournalSeq += 1;
      }
    }

    if (!diagnostics.recoveredTruncatedTail && validLines.length > 0 && !hadTrailingNewline) {
      appendLineSync(journalPath, '\n');
    }
  }

  function load() {
    fs.mkdirSync(resolvedDir, { recursive: true });
    const nextLedger = ledgerFactory(ledgerOptions);
    const nextDiagnostics = createInitialDiagnostics();

    committedEvents = [];
    snapshotSeq = 0;
    lastJournalSeq = 0;

    replaySnapshot(nextLedger, nextDiagnostics);
    replayJournal(nextLedger, nextDiagnostics);

    ledger = nextLedger;
    recoveryDiagnostics = nextDiagnostics;
    return { ...recoveryDiagnostics };
  }

  function recordEvent(event) {
    const res = ledger.recordEvent(event);
    if (res.accepted && !res.deduplicated) {
      const nextSeq = lastJournalSeq + 1;
      const entryLine = `${JSON.stringify({ journalSeq: nextSeq, event })}\n`;
      appendLineSync(journalPath, entryLine);
      lastJournalSeq = nextSeq;
      committedEvents.push(event);
    }
    return res;
  }

  function recordEvents(events) {
    if (!Array.isArray(events)) {
      throw new TypeError('events must be an array');
    }
    return events.map(ev => recordEvent(ev));
  }

  function compact() {
    const payload = {
      version: PERSISTENCE_FORMAT_VERSION,
      snapshotSeq: lastJournalSeq,
      committedEventsCount: committedEvents.length,
      recordsByAssetId: ledger.getAllAssetHistories(),
      replayedEvents: committedEvents
    };

    writeFileAtomicSync(snapshotTmpPath, snapshotPath, JSON.stringify(payload, null, 2));
    truncateFileSync(journalPath, '');
    snapshotSeq = lastJournalSeq;

    return {
      snapshotSeq,
      committedEventsCount: committedEvents.length,
      snapshotPath,
      journalPath
    };
  }

  function getAssetHistory(assetId) {
    return ledger.getAssetHistory(assetId);
  }

  function getAllAssetHistories() {
    return ledger.getAllAssetHistories();
  }

  function getStreamState(sessionId, generation, assetId) {
    return ledger.getStreamState(sessionId, generation, assetId);
  }

  function hasProcessedEvent(eventId) {
    return ledger.hasProcessedEvent(eventId);
  }

  function getStats() {
    return {
      ...ledger.getStats(),
      snapshotSeq,
      lastJournalSeq,
      committedEventsCount: committedEvents.length
    };
  }

  function getRecoveryDiagnostics() {
    return { ...recoveryDiagnostics };
  }

  function getPaths() {
    return {
      storageDir: resolvedDir,
      journalPath,
      snapshotPath,
      snapshotTmpPath
    };
  }

  load();

  return {
    load,
    recordEvent,
    recordEvents,
    compact,
    getAssetHistory,
    getAllAssetHistories,
    getStreamState,
    hasProcessedEvent,
    getStats,
    toVerifiedHistoryMap: () => toVerifiedHistoryMap(ledger),
    getRecoveryDiagnostics,
    getPaths
  };
}

export { toVerifiedHistoryMap };
