import fs from 'node:fs';
import path from 'node:path';

/**
 * Evaluates whether a single original media backup is eligible for deletion
 * under the rolling-backup retention policy.
 *
 * ALL 7 gates must explicitly pass. Missing/unknown values fail closed.
 * Never allows deleting non-media files (configs, ledgers, certs, manifests, logs).
 *
 * @param {object} evidence
 * @returns {{ eligible: boolean, reasons: string[], backupPath: string | null }}
 */
export function evaluateRollingBackupRelease(evidence = {}) {
  const reasons = [];
  const backupPath = evidence.backupPath || null;

  if (!backupPath || typeof backupPath !== 'string') {
    reasons.push('MISSING_BACKUP_PATH');
  } else {
    const ext = path.extname(backupPath).toLowerCase();
    const base = path.basename(backupPath).toLowerCase();
    const allowedMediaExts = new Set(['.mp4', '.mov', '.m4v', '.mkv', '.webm']);
    if (!allowedMediaExts.has(ext) || /manifest|ledger|registry|cache|journal|cert|key|config|log/.test(base)) {
      reasons.push('NON_MEDIA_PROTECTED_FILE');
    }
  }

  // Gate 1: No re-encoding (lossless stream-copy remux only)
  if (evidence.requiresReencoding !== false || evidence.streamCopyVerified !== true) {
    reasons.push('REENCODE_OR_UNVERIFIED_STREAMCOPY');
  }
  // Gate 2: Video/audio streams, packet counts, and duration match
  if (evidence.streamsMatch !== true || evidence.packetsMatch !== true || evidence.durationMatch !== true) {
    reasons.push('STREAM_PACKET_OR_DURATION_MISMATCH');
  }
  // Gate 3: Chapters & required metadata intact
  if (evidence.chaptersAndMetadataIntact !== true) {
    reasons.push('METADATA_OR_CHAPTERS_NOT_VERIFIED');
  }
  // Gate 4: Production player actually loaded the repaired version
  if (evidence.playerLoadedRepaired !== true) {
    reasons.push('PLAYER_NOT_LOADED_REPAIRED');
  }
  // Gate 5: Real iPhone sustained playback + seek verification (L1 + L2)
  if (evidence.iphoneL1Pass !== true || evidence.iphoneL2SustainedPass !== true || evidence.iphoneSeekRecovered !== true) {
    reasons.push('MISSING_IPHONE_L2_SUSTAINED_AND_SEEK_PROOF');
  }
  // Gate 6: History, favorites, and VR settings intact
  if (evidence.historyAndPrefsIntact !== true) {
    reasons.push('HISTORY_OR_PREFS_NOT_VERIFIED');
  }
  // Gate 7: No incomplete transaction or recovery anomaly
  if (evidence.noOpenTransactions !== true || evidence.hasRecoveryAnomaly === true) {
    reasons.push('OPEN_TRANSACTION_OR_ANOMALY');
  }
  // Extra invariant: retained repaired file must exist on disk
  if (evidence.retainedFileExists !== true) {
    reasons.push('RETAINED_FILE_MISSING');
  }

  return { eligible: reasons.length === 0, reasons, backupPath };
}

/**
 * Releases an eligible backup (unless dryRun=true) and appends an immutable
 * audit receipt entry to deletionLogPath.
 *
 * @param {object} evidence
 * @param {{ dryRun?: boolean, deletionLogPath?: string }} [options]
 * @returns {{ deleted: boolean, dryRun: boolean, freedBytes: number, evaluation: object }}
 */
export function releaseRollingBackup(evidence, options = {}) {
  const dryRun = options.dryRun !== false;
  const evaluation = evaluateRollingBackupRelease(evidence);
  let deleted = false;
  let freedBytes = 0;

  if (evaluation.eligible && evaluation.backupPath && fs.existsSync(evaluation.backupPath)) {
    const sz = fs.statSync(evaluation.backupPath).size;
    if (!dryRun) {
      fs.unlinkSync(evaluation.backupPath);
      deleted = true;
      freedBytes = sz;
    } else {
      freedBytes = sz;
    }
  }

  if (options.deletionLogPath) {
    fs.mkdirSync(path.dirname(options.deletionLogPath), { recursive: true });
    const record = {
      timestamp: new Date().toISOString(),
      dryRun,
      deleted,
      freedBytes,
      origFp: evidence.origFp || null,
      newFp: evidence.newFp || null,
      backupPath: evaluation.backupPath,
      backupSha256: evidence.backupSha256 || null,
      eligible: evaluation.eligible,
      reasons: evaluation.reasons
    };
    fs.appendFileSync(options.deletionLogPath, JSON.stringify(record) + '\n', 'utf8');
  }

  return { deleted, dryRun, freedBytes, evaluation };
}
