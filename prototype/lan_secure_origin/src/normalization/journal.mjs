import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const SHA256_CHUNK_BYTES = 1024 * 1024;

function computeFileSha256Sync(filePath, fileOps = {}) {
  const _open = fileOps.openSync || fs.openSync;
  const _read = fileOps.readSync || fs.readSync;
  const _close = fileOps.closeSync || fs.closeSync;
  const hash = crypto.createHash('sha256');
  const buf = Buffer.allocUnsafe(SHA256_CHUNK_BYTES);
  let fd = null;
  try {
    fd = _open(filePath, 'r');
    let n;
    while ((n = _read(fd, buf, 0, buf.length, null)) > 0) hash.update(n === buf.length ? buf : buf.subarray(0, n));
    return hash.digest('hex');
  } finally {
    if (fd !== null) { try { _close(fd); } catch (_) {} }
  }
}

function bestEffortUnlink(target, unlinkFn, existsFn) {
  if (!target) return;
  try { if (existsFn(target)) unlinkFn(target); } catch (_) {}
}

function persistAndVerifyManifest({ manifestPath, canonical, entryData, fileOps = {} }) {
  const _exists = fileOps.existsSync || fs.existsSync;
  const _read = fileOps.readFileSync || fs.readFileSync;
  const _write = fileOps.writeFileSync || fs.writeFileSync;
  const _rename = fileOps.renameSync || fs.renameSync;
  const _unlink = fileOps.unlinkSync || fs.unlinkSync;
  let manifest = { version: 1, entries: {} };
  if (_exists(manifestPath)) {
    try {
      const p = JSON.parse(_read(manifestPath, 'utf8'));
      if (p && typeof p === 'object' && !Array.isArray(p)) {
        manifest = { version: p.version || 1, entries: p.entries && typeof p.entries === 'object' && !Array.isArray(p.entries) ? p.entries : {} };
      }
    } catch (_) {}
  }
  manifest.entries[canonical] = entryData;
  const tmp = `${manifestPath}.tmp`;
  try {
    _write(tmp, JSON.stringify(manifest, null, 2), 'utf8');
    _rename(tmp, manifestPath);
    const saved = JSON.parse(_read(manifestPath, 'utf8'))?.entries?.[canonical];
    if (!saved || saved.backupPath !== entryData.backupPath) {
      throw new Error('BACKUP_MANIFEST_VERIFY_FAILED: persisted manifest missing expected entry');
    }
  } catch (err) {
    bestEffortUnlink(tmp, _unlink, _exists);
    throw err;
  }
}

/**
 * Same-drive atomic rename or verified cross-drive EXDEV copy -> size ->
 * streaming SHA-256 -> atomic manifest write/verify -> unlink oldPath.
 * Fails closed without removing oldPath or pre-existing files on any error.
 */
export function safeMoveBackupWithVerify({
  oldPath, originalPath, backupDir, initialFingerprint = null,
  replacementFingerprint = null, retainedAt = new Date().toISOString(),
  existingBackupPath = null, fileOps = {}
}) {
  const _exists = fileOps.existsSync || fs.existsSync;
  const _stat = fileOps.statSync || fs.statSync;
  const _mkdir = fileOps.mkdirSync || fs.mkdirSync;
  const _rename = fileOps.renameSync || fs.renameSync;
  const _copy = fileOps.copyFileSync || fs.copyFileSync;
  const _unlink = fileOps.unlinkSync || fs.unlinkSync;
  if (!_exists(oldPath)) return { ok: false, error: 'Original backup missing before retention', code: 'ENOENT' };

  const canonical = path.normalize(path.resolve(originalPath));
  const resolvedBackupDir = path.resolve(backupDir);
  const manifestPath = path.join(resolvedBackupDir, 'backup_manifest.json');
  const ext = path.extname(canonical);
  const base = path.basename(canonical, ext);

  let dest = null, tmpDest = null, createdTmp = false, createdDest = false, renamedSameDrive = false;
  let sha256 = null, verifiedSizeBytes = null, reusedExisting = false;
  try {
    _mkdir(resolvedBackupDir, { recursive: true });
    if (existingBackupPath && _exists(existingBackupPath)) {
      const srcSt = _stat(oldPath), dstSt = _stat(existingBackupPath);
      if (dstSt.size === srcSt.size) {
        const srcHash = computeFileSha256Sync(oldPath, fileOps);
        const dstHash = computeFileSha256Sync(existingBackupPath, fileOps);
        if (srcHash === dstHash) {
          dest = existingBackupPath; sha256 = dstHash; verifiedSizeBytes = dstSt.size; reusedExisting = true;
        }
      }
    }
    if (!reusedExisting) {
      dest = path.join(resolvedBackupDir, `${base}${ext}.vreconder-old`);
      if (_exists(dest)) dest = path.join(resolvedBackupDir, `${base}.${Date.now()}${ext}.vreconder-old`);
      try {
        _rename(oldPath, dest);
        renamedSameDrive = true; createdDest = true;
      } catch (moveErr) {
        if (moveErr.code !== 'EXDEV') throw moveErr;
        tmpDest = `${dest}.${process.pid}.${Date.now()}.tmp`;
        if (!_exists(tmpDest)) createdTmp = true;
        _copy(oldPath, tmpDest);
        if (!_exists(tmpDest)) throw new Error('BACKUP_COPY_VERIFY_FAILED: destination copy missing after copyFileSync');
        const srcSt = _stat(oldPath), dstSt = _stat(tmpDest);
        if (dstSt.size !== srcSt.size) throw new Error(`BACKUP_SIZE_MISMATCH: expected ${srcSt.size} bytes, got ${dstSt.size}`);
        const srcHash = computeFileSha256Sync(oldPath, fileOps);
        const dstHash = computeFileSha256Sync(tmpDest, fileOps);
        if (dstHash !== srcHash) throw new Error(`BACKUP_SHA256_MISMATCH: source ${srcHash} !== dest ${dstHash}`);
        sha256 = dstHash; verifiedSizeBytes = dstSt.size;
        _rename(tmpDest, dest);
        createdTmp = false; createdDest = true;
        if (!_exists(dest)) throw new Error('BACKUP_COPY_VERIFY_FAILED: destination missing after temp rename');
      }
    }
    persistAndVerifyManifest({
      manifestPath, canonical, fileOps,
      entryData: {
        originalPath: canonical, backupPath: dest, initialFingerprint, replacementFingerprint, retainedAt,
        ...(sha256 ? { sha256 } : {}), ...(verifiedSizeBytes !== null ? { sizeBytes: verifiedSizeBytes } : {})
      }
    });
    if (!renamedSameDrive) _unlink(oldPath);
    return {
      ok: true, backupPath: dest, retainedAt,
      movedVia: reusedExisting ? 'reuse_verified' : (renamedSameDrive ? 'rename' : 'copy_verify'),
      ...(sha256 ? { sha256 } : {})
    };
  } catch (err) {
    // Never unlink oldPath, a pre-existing backup, or a same-drive renamed dest.
    if (!renamedSameDrive && !reusedExisting) {
      bestEffortUnlink(createdTmp ? tmpDest : (createdDest ? dest : null), _unlink, _exists);
    }
    return { ok: false, error: err.message, code: err.code || null };
  }
}

export const NormalizationState = {
  PENDING: 'PENDING',
  REMUXING: 'REMUXING',
  STRUCTURE_VERIFYING: 'STRUCTURE_VERIFYING',
  VERIFIED: 'VERIFIED',
  SWAP_STEP1_RENAME_ORIGINAL: 'SWAP_STEP1_RENAME_ORIGINAL',
  SWAP_STEP2_RENAME_PARTIAL: 'SWAP_STEP2_RENAME_PARTIAL',
  FINAL_VERIFYING: 'FINAL_VERIFYING',
  FINAL_VERIFIED: 'FINAL_VERIFIED',
  CLEANUP_PENDING: 'CLEANUP_PENDING',
  DONE: 'DONE',
  FAILED_SAFE: 'FAILED_SAFE',
  PAUSED_FOR_PLAYBACK: 'PAUSED_FOR_PLAYBACK',
  CANCELLED: 'CANCELLED',
  RECOVERY_REQUIRED: 'RECOVERY_REQUIRED'
};

export class NormalizationJournal {
  constructor(journalFilePath) {
    this.journalFilePath = path.resolve(journalFilePath);
    this.isCorrupt = false;
    this.corruptReason = null;
    this.ensureJournalFile();
  }

  ensureJournalFile() {
    const dir = path.dirname(this.journalFilePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    if (!fs.existsSync(this.journalFilePath)) {
      try {
        fs.writeFileSync(this.journalFilePath, JSON.stringify({ version: 1, entries: {} }, null, 2), 'utf8');
      } catch (e) {
        this.isCorrupt = true;
        this.corruptReason = `Failed to create journal file: ${e.message}`;
      }
    }
  }

  readJournal() {
    if (this.isCorrupt) {
      throw new Error(`JOURNAL_CORRUPT: ${this.corruptReason}`);
    }

    if (!fs.existsSync(this.journalFilePath)) {
      this.ensureJournalFile();
    }

    try {
      const content = fs.readFileSync(this.journalFilePath, 'utf8');
      if (!content.trim()) {
        this.isCorrupt = true;
        this.corruptReason = 'Journal file is empty / zero bytes';
        throw new Error(`JOURNAL_CORRUPT: ${this.corruptReason}`);
      }

      const parsed = JSON.parse(content);
      if (!parsed || parsed.version !== 1 || typeof parsed.entries !== 'object' || parsed.entries === null || Array.isArray(parsed.entries)) {
        this.isCorrupt = true;
        this.corruptReason = `Invalid journal schema or unsupported version: ${parsed?.version}`;
        throw new Error(`JOURNAL_CORRUPT: ${this.corruptReason}`);
      }

      const validStates = new Set(Object.values(NormalizationState));
      for (const [key, entry] of Object.entries(parsed.entries)) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          this.isCorrupt = true;
          this.corruptReason = `Malformed journal entry for ${key}: entry is not an object`;
          throw new Error(`JOURNAL_CORRUPT: ${this.corruptReason}`);
        }
        if (!entry.currentState || typeof entry.currentState !== 'string' || !validStates.has(entry.currentState)) {
          this.isCorrupt = true;
          this.corruptReason = `Invalid or unknown currentState '${entry.currentState}' for entry ${key}`;
          throw new Error(`JOURNAL_CORRUPT: ${this.corruptReason}`);
        }
      }

      return parsed;
    } catch (e) {
      this.isCorrupt = true;
      this.corruptReason = this.corruptReason || `Malformed JSON in journal file: ${e.message}`;
      throw new Error(`JOURNAL_CORRUPT: ${this.corruptReason}`);
    }
  }

  writeJournal(data) {
    if (this.isCorrupt) {
      throw new Error(`Cannot write to corrupted journal: ${this.corruptReason}`);
    }
    const tmp = `${this.journalFilePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, this.journalFilePath);
  }

  validateJournal() {
    try {
      this.readJournal();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  getEntry(originalPath) {
    const canonical = path.normalize(path.resolve(originalPath));
    const journal = this.readJournal();
    return journal.entries[canonical] || null;
  }

  recordState(originalPath, state, meta = {}) {
    const canonical = path.normalize(path.resolve(originalPath));
    const journal = this.readJournal();
    const now = new Date().toISOString();

    const existing = journal.entries[canonical] || {
      originalPath: canonical,
      initialFingerprint: meta.initialFingerprint || null,
      replacementFingerprint: meta.replacementFingerprint || null,
      history: []
    };

    if (meta.initialFingerprint && !existing.initialFingerprint) {
      existing.initialFingerprint = meta.initialFingerprint;
    }
    if (meta.replacementFingerprint) {
      existing.replacementFingerprint = meta.replacementFingerprint;
    }

    existing.currentState = state;
    existing.lastUpdated = now;
    existing.meta = { ...(existing.meta || {}), ...meta };
    if (!Array.isArray(existing.history)) {
      existing.history = [];
    }
    existing.history.push({ state, timestamp: now, meta });

    journal.entries[canonical] = existing;
    this.writeJournal(journal);
    return existing;
  }

  /**
   * Deterministic crash recovery on startup.
   * Restores interrupted swaps, cleans up journal-verified orphans, and fails closed on unverified artifacts.
   */
  recoverOnStartup(fileOps = {}) {
    const _unlinkSync = fileOps.unlinkSync || fs.unlinkSync;
    const _renameSync = fileOps.renameSync || fs.renameSync;
    const _existsSync = fileOps.existsSync || fs.existsSync;
    const _statSync = fileOps.statSync || fs.statSync;

    let journal;
    try {
      journal = this.readJournal();
    } catch (err) {
      return {
        ok: false,
        status: 'JOURNAL_CORRUPT',
        error: err.message,
        actions: [],
        unrecovered: ['JOURNAL_UNREADABLE']
      };
    }

    const actions = [];
    const unrecovered = [];

    for (const [canonical, entry] of Object.entries(journal.entries)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        actions.push({ originalPath: canonical, action: 'malformed_entry_recovery_blocked', recovered: false, stateBeforeRecovery: null });
        unrecovered.push(canonical);
        continue;
      }

      const state = entry.currentState;
      // Skip completed or terminal safe entries
      if (state === NormalizationState.DONE || state === NormalizationState.FAILED_SAFE || state === NormalizationState.CANCELLED) {
        continue;
      }

      const dir = path.dirname(canonical);
      const ext = path.extname(canonical);
      const base = path.basename(canonical, ext);
      const partialPath = path.join(dir, `.${base}${ext}.vreconder.partial`);
      const oldPath = path.join(dir, `.${base}${ext}.vreconder-old`);
      const recordedFingerprint = entry.initialFingerprint || entry.meta?.initialFingerprint || null;
      const replacementFingerprint = entry.replacementFingerprint || entry.meta?.replacementFingerprint || null;

      let action = 'none';
      let recovered = true;
      let targetTerminalState = NormalizationState.FAILED_SAFE;
      let extraDoneMeta = {};
      let forceRecoveryRequired = false;

      const checkFp = (target, fp) => {
        if (!fp || typeof fp !== 'object' || typeof fp.sizeBytes !== 'number' || typeof fp.mtimeMs !== 'number') {
          return false;
        }
        try {
          if (!_existsSync(target)) return false;
          const st = _statSync(target);
          return st.size === fp.sizeBytes && Math.floor(st.mtimeMs) === fp.mtimeMs;
        } catch (_) {
          return false;
        }
      };

      // Case 1: FINAL_VERIFIED or CLEANUP_PENDING
      if (state === NormalizationState.FINAL_VERIFIED || state === NormalizationState.CLEANUP_PENDING) {
        const canonicalMatchesReplacement = checkFp(canonical, replacementFingerprint);
        const entryMeta = entry.meta || {};
        const shouldKeepBackup = entryMeta.keepBackup === true || entryMeta.backupRetained === true || Boolean(entryMeta.backupPath);
        const recordedBackupDir = entryMeta.backupDir ? path.resolve(entryMeta.backupDir) : null;

        if (!canonicalMatchesReplacement) {
          action = 'replacement_fingerprint_mismatch_recovery_blocked';
          recovered = false;
        } else if (shouldKeepBackup) {
          if (_existsSync(oldPath)) {
            if (recordedBackupDir) {
              try {
                const moved = safeMoveBackupWithVerify({
                  oldPath, originalPath: canonical, backupDir: recordedBackupDir,
                  initialFingerprint: recordedFingerprint, replacementFingerprint,
                  existingBackupPath: entryMeta.backupPath || null, fileOps
                });
                if (!moved.ok) throw new Error(moved.error);
                action = moved.movedVia === 'reuse_verified'
                  ? 'finalized_verified_canonical_backup_already_verified_cleaned_old'
                  : 'finalized_verified_canonical_retained_backup_dir';
                extraDoneMeta = {
                  backupRetained: true, backupPath: moved.backupPath, backupDir: recordedBackupDir,
                  ...(recordedFingerprint ? { backupFingerprint: recordedFingerprint } : {})
                };
              } catch (e) {
                action = `failed_retain_backup: ${e.message}`;
                recovered = false;
                forceRecoveryRequired = true;
              }
            } else {
              action = 'finalized_verified_canonical_retained_old_alongside';
              extraDoneMeta = {
                backupRetained: true,
                backupPath: oldPath,
                ...(recordedFingerprint ? { backupFingerprint: recordedFingerprint } : {})
              };
            }
          } else if (entryMeta.backupPath) {
            if (_existsSync(entryMeta.backupPath)) {
              action = 'finalized_verified_canonical_backup_already_retained';
              extraDoneMeta = {
                backupRetained: true,
                backupPath: entryMeta.backupPath,
                ...(recordedBackupDir ? { backupDir: recordedBackupDir } : {}),
                ...(recordedFingerprint ? { backupFingerprint: recordedFingerprint } : {})
              };
            } else {
              action = 'retained_backup_missing_recovery_blocked';
              recovered = false;
              forceRecoveryRequired = true;
            }
          } else {
            action = 'finalized_verified_canonical_intact';
          }
          if (recovered) {
            targetTerminalState = NormalizationState.DONE;
          }
        } else {
          if (_existsSync(oldPath)) {
            try {
              _unlinkSync(oldPath);
              action = 'finalized_verified_canonical_cleaned_old';
            } catch (e) {
              action = `failed_cleanup_old: ${e.message}`;
              recovered = false;
            }
          } else {
            action = 'finalized_verified_canonical_intact';
          }
          if (recovered) {
            targetTerminalState = NormalizationState.DONE;
          }
        }
      }
      // Case 2: PAUSED_FOR_PLAYBACK (Transient state invariant validation)
      else if (state === NormalizationState.PAUSED_FOR_PLAYBACK) {
        if (_existsSync(oldPath)) {
          action = 'paused_unexpected_old_backup_recovery_blocked';
          recovered = false;
        } else if (!checkFp(canonical, recordedFingerprint)) {
          action = 'paused_canonical_mismatch_recovery_blocked';
          recovered = false;
        } else {
          if (_existsSync(partialPath)) {
            try {
              _unlinkSync(partialPath);
              action = 'paused_cleaned_partial';
            } catch (e) {
              action = `paused_failed_clean_partial: ${e.message}`;
              recovered = false;
            }
          }
          if (recovered) {
            action = action === 'paused_cleaned_partial' ? 'paused_clean_partial_verified' : 'paused_clean_state_verified';
            targetTerminalState = NormalizationState.CANCELLED;
          }
        }
      }
      // Case 3: RECOVERY_REQUIRED or Interrupted Swap States (SWAP_STEP1, SWAP_STEP2, FINAL_VERIFYING)
      else if (
        state === NormalizationState.RECOVERY_REQUIRED ||
        state === NormalizationState.SWAP_STEP1_RENAME_ORIGINAL ||
        state === NormalizationState.SWAP_STEP2_RENAME_PARTIAL ||
        state === NormalizationState.FINAL_VERIFYING
      ) {
        if (_existsSync(oldPath)) {
          const oldMatchesOriginal = checkFp(oldPath, recordedFingerprint);
          if (!oldMatchesOriginal) {
            action = 'artifact_fingerprint_mismatch_recovery_blocked';
            recovered = false;
          } else {
            try {
              if (_existsSync(canonical)) {
                _unlinkSync(canonical);
              }
              _renameSync(oldPath, canonical);
              if (_existsSync(partialPath)) {
                try {
                  _unlinkSync(partialPath);
                } catch (partialErr) {
                  action = `rollback_failed_clean_partial: ${partialErr.message}`;
                  recovered = false;
                }
              }
              if (recovered) {
                if (checkFp(canonical, recordedFingerprint)) {
                  action = 'rolled_back_to_proven_original';
                  targetTerminalState = NormalizationState.FAILED_SAFE;
                } else {
                  action = 'rollback_canonical_fingerprint_mismatch_recovery_blocked';
                  recovered = false;
                }
              }
            } catch (e) {
              action = `failed_rollback: ${e.message}`;
              recovered = false;
            }
          }
        } else if (!_existsSync(oldPath) && _existsSync(canonical)) {
          if (state === NormalizationState.SWAP_STEP1_RENAME_ORIGINAL || state === NormalizationState.RECOVERY_REQUIRED) {
            if (checkFp(canonical, recordedFingerprint)) {
              if (_existsSync(partialPath)) {
                try {
                  _unlinkSync(partialPath);
                  action = 'canonical_intact_cleaned_partial';
                } catch (partialErr) {
                  action = `canonical_intact_failed_clean_partial: ${partialErr.message}`;
                  recovered = false;
                }
              } else {
                action = 'canonical_intact_old_missing';
              }
              if (recovered) {
                targetTerminalState = NormalizationState.FAILED_SAFE;
              }
            } else {
              action = 'step1_canonical_mismatch_recovery_blocked';
              recovered = false;
            }
          } else {
            action = 'swap_incomplete_old_backup_missing_recovery_blocked';
            recovered = false;
          }
        } else {
          action = 'unexpected_file_state_after_swap';
          recovered = false;
        }
      }
      // Case 4: Pre-swap states (REMUXING, STRUCTURE_VERIFYING, PENDING, VERIFIED)
      else if (
        state === NormalizationState.REMUXING ||
        state === NormalizationState.STRUCTURE_VERIFYING ||
        state === NormalizationState.PENDING ||
        state === NormalizationState.VERIFIED
      ) {
        if (!checkFp(canonical, recordedFingerprint)) {
          action = 'canonical_corrupted_recovery_blocked';
          recovered = false;
        } else {
          if (_existsSync(partialPath)) {
            try {
              _unlinkSync(partialPath);
              action = 'cleaned_orphan_partial';
            } catch (e) {
              action = `failed_clean_partial: ${e.message}`;
              recovered = false;
            }
          } else {
            action = 'no_artifacts_original_intact';
          }
          if (recovered) {
            targetTerminalState = NormalizationState.FAILED_SAFE;
          }
        }
      }
      // Case 5: Unknown or unrecognized state
      else {
        action = 'unknown_state_recovery_blocked';
        recovered = false;
      }

      if (recovered) {
        this.recordState(canonical, targetTerminalState, {
          recoveryAction: action,
          recoveredAt: new Date().toISOString(),
          recoveredFrom: state,
          recoverySuccess: true,
          ...extraDoneMeta
        });
      } else {
        // If state was CLEANUP_PENDING or FINAL_VERIFIED and canonical matches replacement (and not forced RECOVERY_REQUIRED), keep CLEANUP_PENDING!
        const nextState = !forceRecoveryRequired && (state === NormalizationState.CLEANUP_PENDING || state === NormalizationState.FINAL_VERIFIED) && checkFp(canonical, replacementFingerprint)
          ? NormalizationState.CLEANUP_PENDING
          : NormalizationState.RECOVERY_REQUIRED;

        // If state is known, record failure transition; if state is unknown/corrupt, do not mutate journal entry
        if (state && Object.values(NormalizationState).includes(state)) {
          this.recordState(canonical, nextState, {
            recoveryAction: action,
            recoveredAt: new Date().toISOString(),
            recoveredFrom: state,
            recoverySuccess: false
          });
        }
        unrecovered.push(canonical);
      }

      actions.push({ originalPath: canonical, action, recovered, stateBeforeRecovery: state });
    }

    return {
      ok: unrecovered.length === 0,
      status: unrecovered.length === 0 ? 'RECOVERED_SAFE' : 'RECOVERY_BLOCKED',
      actions,
      unrecovered
    };
  }
}
