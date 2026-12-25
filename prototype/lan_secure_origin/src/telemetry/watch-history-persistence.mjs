/**
 * Unified Persistent Watch History Store (Official Storage Entry Point)
 * Ticket 34.4
 *
 * Uses `watch-history-checkpoint.mjs` + `watch-history-ledger.mjs` as the
 * single underlying state machine and bounded checkpoint + WAL storage engine:
 * - Append-only NDJSON write-ahead log (`ledger.journal.ndjson`) with `fs.fsyncSync`
 *   written BEFORE live ledger mutation
 * - Bounded-growth atomic checkpoints (`ledger.checkpoint.json`) with backup +
 *   previous-journal retention (`ledger.checkpoint.bak` + `ledger.journal.prev.ndjson`)
 * - Crash-safe restart recovery and explicit `CORRUPT_CHECKPOINT_DATA_GAP`
 *   failure when full recovery cannot be guaranteed
 */

import {
  CHECKPOINT_FORMAT_VERSION,
  CHECKPOINT_ERROR_CODES,
  WatchHistoryCheckpointError,
  createBoundedWatchHistoryCheckpointStore,
  toVerifiedHistoryMap
} from './watch-history-checkpoint.mjs';

export const PERSISTENCE_FORMAT_VERSION = CHECKPOINT_FORMAT_VERSION;

export const PERSISTENCE_ERROR_CODES = Object.freeze({
  ...CHECKPOINT_ERROR_CODES,
  CORRUPT_SNAPSHOT_FILE: CHECKPOINT_ERROR_CODES.CORRUPT_CHECKPOINT_FILE
});

export const WatchHistoryPersistenceError = WatchHistoryCheckpointError;

/**
 * Create a persistent watch history store backed by the unified bounded
 * checkpoint + WAL engine (`createBoundedWatchHistoryCheckpointStore`) and
 * `createWatchHistoryLedger`.
 *
 * @param {Object} config
 * @param {string} config.storageDir Mandatory directory for WAL and checkpoint files
 * @param {Object} [config.ledgerOptions] Options forwarded to `ledgerFactory`
 * @param {Function} [config.ledgerFactory] Factory defaulting to `createWatchHistoryLedger`
 * @param {Object} [config.fsOps] Optional filesystem implementation defaulting to `node:fs`
 */
export function createPersistentWatchHistoryStore(config = {}) {
  return createBoundedWatchHistoryCheckpointStore(config);
}

export {
  createBoundedWatchHistoryCheckpointStore,
  toVerifiedHistoryMap
};
