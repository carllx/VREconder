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

function deepCloneAndFreeze(value, seen = new WeakMap()) {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) {
    return seen.get(value);
  }
  if (value instanceof Date) {
    return Object.freeze(new Date(value.getTime()));
  }
  if (Array.isArray(value)) {
    const copy = [];
    seen.set(value, copy);
    for (let i = 0; i < value.length; i += 1) {
      copy.push(deepCloneAndFreeze(value[i], seen));
    }
    return Object.freeze(copy);
  }
  const copy = {};
  seen.set(value, copy);
  for (const key of Object.keys(value)) {
    copy[key] = deepCloneAndFreeze(value[key], seen);
  }
  return Object.freeze(copy);
}

function appendLineSync(fsOps, filePath, line) {
  const fd = fsOps.openSync(filePath, 'a');
  try {
    fsOps.writeSync(fd, line, null, 'utf8');
    fsOps.fsyncSync(fd);
  } finally {
    fsOps.closeSync(fd);
  }
}

function truncateFileSync(fsOps, filePath, content = '') {
  const fd = fsOps.openSync(filePath, 'w');
  try {
    if (content.length > 0) {
      fsOps.writeSync(fd, content, null, 'utf8');
    }
    fsOps.fsyncSync(fd);
  } finally {
    fsOps.closeSync(fd);
  }
}

function writeFileAtomicSync(fsOps, tmpPath, targetPath, content) {
  const fd = fsOps.openSync(tmpPath, 'w');
  try {
    fsOps.writeSync(fd, content, null, 'utf8');
    fsOps.fsyncSync(fd);
  } finally {
    fsOps.closeSync(fd);
  }
  fsOps.renameSync(tmpPath, targetPath);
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
 * @param {Object} [config.fsOps] Optional filesystem implementation defaulting to `node:fs`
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
  const fsOps = {
    ...fs,
    ...(config.fsOps && typeof config.fsOps === 'object' ? config.fsOps : {})
  };

  const resolvedDir = path.resolve(storageDir);
  const journalPath = path.join(resolvedDir, 'ledger.journal.ndjson');
  const snapshotPath = path.join(resolvedDir, 'ledger.snapshot.json');
  const snapshotTmpPath = path.join(resolvedDir, 'ledger.snapshot.tmp');

  fsOps.mkdirSync(resolvedDir, { recursive: true });

  let ledger = ledgerFactory(ledgerOptions);
  let stagingLedger = null;
  let stagingDirty = true;
  let committedEvents = [];
  let snapshotSeq = 0;
  let lastJournalSeq = 0;
  let recoveryDiagnostics = createInitialDiagnostics();

  function ensureStagingLedger() {
    if (!stagingDirty && stagingLedger) {
      return stagingLedger;
    }
    const nextStaging = ledgerFactory(ledgerOptions);
    for (const ev of committedEvents) {
      nextStaging.recordEvent(ev);
    }
    stagingLedger = nextStaging;
    stagingDirty = false;
    return stagingLedger;
  }

  function replaySnapshot(targetLedger, diagnostics) {
    if (!fsOps.existsSync(snapshotPath)) {
      return;
    }

    const raw = fsOps.readFileSync(snapshotPath, 'utf8');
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

    for (const rawEv of parsed.replayedEvents) {
      const ev = deepCloneAndFreeze(rawEv);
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
    if (!fsOps.existsSync(journalPath)) {
      return;
    }

    const rawJournal = fsOps.readFileSync(journalPath, 'utf8');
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
        truncateFileSync(fsOps, journalPath, repairedContent);
        diagnostics.recoveredTruncatedTail = true;
        diagnostics.truncatedTailLineNumber = lineNumber;
        diagnostics.truncatedTailBytes = Buffer.byteLength(line, 'utf8');
        break;
      }

      validLines.push(line);
      diagnostics.journalLinesRead += 1;

      const { record } = parsedResult;
      const ev = deepCloneAndFreeze(record.event);
      const res = targetLedger.recordEvent(ev);
      if (res.accepted && !res.deduplicated) {
        committedEvents.push(ev);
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
      appendLineSync(fsOps, journalPath, '\n');
    }
  }

  function load() {
    fsOps.mkdirSync(resolvedDir, { recursive: true });
    const nextLedger = ledgerFactory(ledgerOptions);
    const nextDiagnostics = createInitialDiagnostics();

    committedEvents = [];
    snapshotSeq = 0;
    lastJournalSeq = 0;

    replaySnapshot(nextLedger, nextDiagnostics);
    replayJournal(nextLedger, nextDiagnostics);

    ledger = nextLedger;
    stagingLedger = null;
    stagingDirty = true;
    recoveryDiagnostics = nextDiagnostics;
    return { ...recoveryDiagnostics };
  }

  function commitFrozenEvent(event) {
    // Pre-validate on isolated staging ledger so live memory stays untouched if WAL write fails.
    const staging = ensureStagingLedger();
    const dryRes = staging.recordEvent(event);

    if (!dryRes.accepted || dryRes.deduplicated) {
      return ledger.recordEvent(event);
    }

    const nextSeq = lastJournalSeq + 1;
    const entryLine = `${JSON.stringify({ journalSeq: nextSeq, event })}\n`;
    try {
      appendLineSync(fsOps, journalPath, entryLine);
    } catch (err) {
      stagingDirty = true;
      throw err;
    }

    const res = ledger.recordEvent(event);
    lastJournalSeq = nextSeq;
    committedEvents.push(event);
    return res;
  }

  function recordEvent(rawEvent) {
    const event = deepCloneAndFreeze(rawEvent);
    return commitFrozenEvent(event);
  }

  function recordEvents(events) {
    if (!Array.isArray(events)) {
      throw new TypeError('events must be an array');
    }
    const frozenEvents = events.map(ev => deepCloneAndFreeze(ev));
    return frozenEvents.map(ev => commitFrozenEvent(ev));
  }

  function compact() {
    const payload = {
      version: PERSISTENCE_FORMAT_VERSION,
      snapshotSeq: lastJournalSeq,
      committedEventsCount: committedEvents.length,
      recordsByAssetId: ledger.getAllAssetHistories(),
      replayedEvents: committedEvents
    };

    writeFileAtomicSync(fsOps, snapshotTmpPath, snapshotPath, JSON.stringify(payload, null, 2));
    truncateFileSync(fsOps, journalPath, '');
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
