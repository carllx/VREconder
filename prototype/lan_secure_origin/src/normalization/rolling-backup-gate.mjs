import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getMediaFingerprint } from './fingerprint.mjs';

const ALLOWED_MEDIA_EXTS = new Set(['.mp4', '.mov', '.m4v', '.mkv', '.webm']);
const PROTECTED_NAME_RE = /manifest|ledger|registry|cache|journal|cert|key|config|log/i;
const DEFAULT_MAX_EVIDENCE_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

function normalizeAbs(p) {
  return path.resolve(p).replace(/\\/g, '/').toLowerCase();
}

function isInsideRoot(targetPath, rootPath) {
  const rel = path.relative(path.resolve(rootPath), path.resolve(targetPath));
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function sha256FileSync(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  const buf = Buffer.allocUnsafe(1024 * 1024);
  try {
    let bytesRead;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function appendAuditLineStrict(logPath, record) {
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const fd = fs.openSync(logPath, 'a');
  try {
    fs.writeSync(fd, JSON.stringify(record) + '\n', null, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Verifies a backup deletion request against REAL on-disk files, manifest entries,
 * SHA-256 digests, symlink/traversal guards, and identity-bound probe evidence.
 * Never trusts bare booleans alone.
 */
export function evaluateRollingBackupRelease(req = {}) {
  const reasons = [];
  const backupPath = req.backupPath ? path.resolve(req.backupPath) : null;
  const backupRoot = req.backupRoot ? path.resolve(req.backupRoot) : null;
  const retainedPath = req.retainedPath ? path.resolve(req.retainedPath) : null;
  const manifestPath = req.manifestPath ? path.resolve(req.manifestPath) : null;
  const maxAgeMs = Number.isFinite(req.maxEvidenceAgeMs) ? req.maxEvidenceAgeMs : DEFAULT_MAX_EVIDENCE_AGE_MS;
  const nowMs = Number.isFinite(req.nowMs) ? req.nowMs : Date.now();

  if (!backupPath || !backupRoot) {
    return { eligible: false, reasons: ['MISSING_BACKUP_PATH_OR_ROOT'], backupPath, backupBytes: 0, backupSha256: null };
  }

  // Guard 1: Path containment & protected filename check (no traversal, no non-media)
  if (!isInsideRoot(backupPath, backupRoot)) {
    reasons.push('BACKUP_OUTSIDE_AUTHORIZED_ROOT');
  }
  const ext = path.extname(backupPath).toLowerCase();
  const base = path.basename(backupPath).toLowerCase();
  if (!ALLOWED_MEDIA_EXTS.has(ext) || PROTECTED_NAME_RE.test(base)) {
    reasons.push('NON_MEDIA_PROTECTED_FILE');
  }

  // Guard 2: Backup exists, is a regular file (not symlink), and not inside any forbidden production root
  let bakStat = null;
  let bakReal = null;
  try {
    const lstat = fs.lstatSync(backupPath);
    if (lstat.isSymbolicLink()) reasons.push('BACKUP_IS_SYMLINK');
    if (!lstat.isFile()) reasons.push('BACKUP_NOT_REGULAR_FILE');
    bakStat = lstat;
    bakReal = fs.realpathSync(backupPath);
    const rootReal = fs.realpathSync(backupRoot);
    if (!isInsideRoot(bakReal, rootReal)) reasons.push('BACKUP_REALPATH_ESCAPES_ROOT');
  } catch {
    reasons.push('BACKUP_FILE_MISSING');
  }

  if (Array.isArray(req.forbiddenRoots)) {
    for (const fRoot of req.forbiddenRoots) {
      if (fRoot && (isInsideRoot(backupPath, fRoot) || (bakReal && isInsideRoot(bakReal, fRoot)))) {
        reasons.push('BACKUP_INSIDE_FORBIDDEN_PRODUCTION_ROOT');
      }
    }
  }

  // Guard 3: Retained repaired file exists, is a regular file (not symlink), distinct from backup,
  // and its ACTUAL computed fingerprint matches manifest.newFp (never trust bare caller expectedNewFp!)
  let retStat = null;
  let retReal = null;
  let actualRetainedFp = null;
  if (!retainedPath) {
    reasons.push('MISSING_RETAINED_PATH');
  } else {
    try {
      const rl = fs.lstatSync(retainedPath);
      if (rl.isSymbolicLink()) reasons.push('RETAINED_IS_SYMLINK');
      if (!rl.isFile() || rl.size <= 0) reasons.push('RETAINED_EMPTY_OR_NOT_FILE');
      retStat = rl;
      retReal = fs.realpathSync(retainedPath);
      if (bakReal && normalizeAbs(bakReal) === normalizeAbs(retReal)) {
        reasons.push('BACKUP_AND_RETAINED_ARE_SAME_FILE');
      }
      if (bakStat && retStat && bakStat.dev === retStat.dev && bakStat.ino === retStat.ino && bakStat.ino !== 0) {
        reasons.push('BACKUP_AND_RETAINED_SHARE_INODE');
      }
      if (!rl.isSymbolicLink() && rl.isFile() && rl.size > 0) {
        actualRetainedFp = getMediaFingerprint(retainedPath)?.fingerprintId || null;
        if (!actualRetainedFp) reasons.push('RETAINED_FINGERPRINT_UNREADABLE');
      }
    } catch {
      reasons.push('RETAINED_FILE_MISSING');
    }
  }

  // Guard 4: Backup manifest verification (entry exists, matches origFp/newFp, bytes, and status SWAPPED_OK)
  let manifestEntry = null;
  if (!manifestPath || !fs.existsSync(manifestPath)) {
    reasons.push('BACKUP_MANIFEST_MISSING');
  } else {
    try {
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const entries = Array.isArray(manifest.entries) ? manifest.entries : [];
      manifestEntry = entries.find(e => e.backupPath && normalizeAbs(e.backupPath) === normalizeAbs(backupPath));
      if (!manifestEntry) {
        reasons.push('BACKUP_MANIFEST_ENTRY_NOT_FOUND');
      } else {
        if (manifestEntry.status !== 'SWAPPED_OK') reasons.push('BACKUP_MANIFEST_STATUS_NOT_SWAPPED_OK');
        if (!req.expectedOrigFp || manifestEntry.origFp !== req.expectedOrigFp) reasons.push('ORIG_FINGERPRINT_MISMATCH');
        if (!req.expectedNewFp || manifestEntry.newFp !== req.expectedNewFp) reasons.push('NEW_FINGERPRINT_MISMATCH');
        if (actualRetainedFp && manifestEntry.newFp !== actualRetainedFp) reasons.push('RETAINED_ACTUAL_FP_MISMATCH_MANIFEST');
        if (bakStat && Number(manifestEntry.backupBytes) !== bakStat.size) reasons.push('BACKUP_SIZE_MISMATCH_MANIFEST');
        if (retStat && Number.isFinite(Number(manifestEntry.backupBytes)) && retStat.size < Number(manifestEntry.backupBytes)) {
          reasons.push('RETAINED_SMALLER_THAN_ORIGINAL');
        }
      }
    } catch {
      reasons.push('BACKUP_MANIFEST_INVALID_JSON');
    }
  }

  // Guard 5: Actual SHA-256 verification of the backup file against manifest
  let actualSha256 = null;
  if (bakStat && bakStat.isFile() && !reasons.includes('BACKUP_IS_SYMLINK') && manifestEntry?.backupSha256) {
    try {
      actualSha256 = sha256FileSync(backupPath);
      if (actualSha256.toLowerCase() !== String(manifestEntry.backupSha256).toLowerCase()) {
        reasons.push('BACKUP_SHA256_MISMATCH');
      }
    } catch {
      reasons.push('BACKUP_SHA256_READ_FAILED');
    }
  } else if (manifestEntry && !manifestEntry.backupSha256) {
    reasons.push('BACKUP_MANIFEST_MISSING_SHA256');
  }

  // Guard 6: Structured playback evidence bound to the CURRENT repaired newFp & freshness window
  const ev = req.playbackEvidence;
  if (!ev || typeof ev !== 'object') {
    reasons.push('MISSING_PLAYBACK_EVIDENCE');
  } else {
    if (!req.expectedNewFp || ev.fingerprintId !== req.expectedNewFp) reasons.push('PLAYBACK_EVIDENCE_FP_MISMATCH');
    if (ev.probeVerdict !== 'PASS_VIDEO') reasons.push('PLAYBACK_VERDICT_NOT_PASS_VIDEO');
    const dc = ev.deviceContext || {};
    if (dc.l1Verdict !== 'L1_PASS' || dc.l2Verdict !== 'L2_PASS' || dc.seekRecovered !== true) {
      reasons.push('PLAYBACK_L1_L2_SEEK_INCOMPLETE');
    }
    const tsMs = Date.parse(ev.timestamp || '');
    if (!Number.isFinite(tsMs)) {
      reasons.push('PLAYBACK_EVIDENCE_MISSING_TIMESTAMP');
    } else if (nowMs - tsMs > maxAgeMs || tsMs > nowMs + 60_000) {
      reasons.push('PLAYBACK_EVIDENCE_EXPIRED');
    }
  }

  // Guard 7: Player live load proof, three-fact separation, lossless invariant, history/prefs, and clean transaction state
  const checks = req.runtimeChecks || {};
  if (req.requireThreeFactProof === true) {
    if (checks.httpRangeStatus !== 206) {
      reasons.push('HTTP_RANGE_206_NOT_VERIFIED');
    }
    if (checks.admissionVerified !== true || checks.admissionClassification !== 'READY_DIRECT') {
      reasons.push('ADMISSION_READY_DIRECT_NOT_VERIFIED');
    }
    const pEv = checks.playerLoadEvidence;
    const pFp = String(pEv?.fingerprintId || '').toLowerCase();
    const pEvent = String(pEv?.event || '');
    const pSrc = String(pEv?.source || '').trim().toUpperCase();
    const forbiddenSources = new Set(['HTTP_206_ONLY', 'HTTP_RANGE_206', 'ADMISSION_ONLY', 'ADMISSION_CHECK', 'EXPECTED_FP_COPY']);
    const validEvents = new Set(['PLAYER_VIDEO_LOADED', 'PLAYER_FRAME_RENDERED', 'AUTOMATED_PLAYER_LOAD_VERIFIED']);
    if (!pEv || !req.expectedNewFp || pFp !== String(req.expectedNewFp).toLowerCase() || !validEvents.has(pEvent) || !pSrc || forbiddenSources.has(pSrc)) {
      reasons.push('PLAYER_LOAD_EVIDENCE_MISSING_OR_INVALID');
    }
  }
  if (checks.playerLoadedFingerprintId !== req.expectedNewFp || !req.expectedNewFp) {
    reasons.push('PLAYER_NOT_LOADED_REPAIRED_FP');
  }
  if (checks.requiresReencoding !== false || checks.packetsVerified !== true || checks.durationVerified !== true || checks.metadataAndChaptersVerified !== true) {
    reasons.push('LOSSLESS_EQUIVALENCE_NOT_VERIFIED');
  }
  if (checks.historyAndPrefsVerified !== true) {
    reasons.push('HISTORY_OR_PREFS_NOT_VERIFIED');
  }
  if (checks.openTransactionCount !== 0 || checks.hasRecoveryAnomaly !== false) {
    reasons.push('OPEN_TRANSACTION_OR_ANOMALY');
  }

  return {
    eligible: reasons.length === 0,
    reasons: [...new Set(reasons)],
    backupPath,
    backupBytes: bakStat?.size || 0,
    backupSha256: actualSha256,
    actualRetainedFp
  };
}

/**
 * Inspects an append-only rolling deletion audit log for crash-interrupted intents
 * (DELETE_INTENT without a matching DELETE_COMMITTED for the same backupPath + backupSha256).
 */
export function auditUncommittedDeleteIntents(deletionLogPath) {
  if (!deletionLogPath || !fs.existsSync(deletionLogPath)) {
    return { uncommittedCount: 0, uncommitted: [] };
  }
  const intents = new Map();
  const committed = new Set();
  const lines = fs.readFileSync(deletionLogPath, 'utf8').split(/\r?\n/).filter(Boolean);
  for (const line of lines) {
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      return { uncommittedCount: 1, uncommitted: [{ error: 'CORRUPT_AUDIT_LOG_LINE' }] };
    }
    if (!rec.backupPath || !rec.backupSha256) continue;
    const key = `${normalizeAbs(rec.backupPath)}|${String(rec.backupSha256).toLowerCase()}`;
    if (rec.phase === 'DELETE_INTENT') intents.set(key, rec);
    if (rec.phase === 'DELETE_COMMITTED') committed.add(key);
  }
  const uncommitted = [];
  for (const [key, rec] of intents.entries()) {
    if (!committed.has(key)) uncommitted.push({ backupPath: rec.backupPath, origFp: rec.origFp, newFp: rec.newFp });
  }
  return { uncommittedCount: uncommitted.length, uncommitted };
}

/**
 * Releases a verified-redundant backup with write-ahead audit intent logging.
 * If intent logging fails, deletion is ABORTED.
 * dryRun NEVER deletes and NEVER counts toward freedBytes (reports candidateBytes separately).
 */
export function releaseRollingBackup(req, options = {}) {
  const dryRun = options.dryRun !== false;
  const deletionLogPath = options.deletionLogPath;
  const evaluation = evaluateRollingBackupRelease(req);
  const candidateBytes = evaluation.eligible ? evaluation.backupBytes : 0;

  if (!evaluation.eligible) {
    if (deletionLogPath) {
      appendAuditLineStrict(deletionLogPath, {
        phase: 'REJECTED',
        timestamp: new Date().toISOString(),
        dryRun,
        deleted: false,
        freedBytes: 0,
        candidateBytes: 0,
        backupPath: evaluation.backupPath,
        reasons: evaluation.reasons
      });
    }
    return { deleted: false, dryRun, freedBytes: 0, candidateBytes: 0, evaluation };
  }

  if (dryRun) {
    if (deletionLogPath) {
      appendAuditLineStrict(deletionLogPath, {
        phase: 'DRY_RUN_ELIGIBLE',
        timestamp: new Date().toISOString(),
        dryRun: true,
        deleted: false,
        freedBytes: 0,
        candidateBytes,
        origFp: req.expectedOrigFp,
        newFp: req.expectedNewFp,
        backupPath: evaluation.backupPath,
        backupSha256: evaluation.backupSha256
      });
    }
    return { deleted: false, dryRun: true, freedBytes: 0, candidateBytes, evaluation };
  }

  if (!deletionLogPath) {
    return {
      deleted: false,
      dryRun: false,
      freedBytes: 0,
      candidateBytes,
      evaluation: { ...evaluation, eligible: false, reasons: ['AUDIT_LOG_PATH_REQUIRED_FOR_DELETE'] }
    };
  }

  // Write-ahead audit intent: if this throws, NO deletion occurs!
  appendAuditLineStrict(deletionLogPath, {
    phase: 'DELETE_INTENT',
    timestamp: new Date().toISOString(),
    origFp: req.expectedOrigFp,
    newFp: req.expectedNewFp,
    backupPath: evaluation.backupPath,
    backupSha256: evaluation.backupSha256,
    expectedBytes: evaluation.backupBytes
  });

  fs.unlinkSync(evaluation.backupPath);

  appendAuditLineStrict(deletionLogPath, {
    phase: 'DELETE_COMMITTED',
    timestamp: new Date().toISOString(),
    deleted: true,
    freedBytes: evaluation.backupBytes,
    origFp: req.expectedOrigFp,
    newFp: req.expectedNewFp,
    backupPath: evaluation.backupPath,
    backupSha256: evaluation.backupSha256
  });

  return { deleted: true, dryRun: false, freedBytes: evaluation.backupBytes, candidateBytes, evaluation };
}
