import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getMediaFingerprint } from './fingerprint.mjs';

export function writeAtomicJson(targetPath, obj) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.tmp.${process.pid}`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, JSON.stringify(obj, null, 2), null, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, targetPath);
}

export function sha256FileSync(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  const buf = Buffer.allocUnsafe(1024 * 1024);
  try {
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(n === buf.length ? buf : buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

export function verifyOldOnGIdentity(oldOnG, { expectedBackupSha256, expectedOldFp, fingerprintFn = getMediaFingerprint } = {}) {
  if (!oldOnG || !fs.existsSync(oldOnG)) return { ok: false, actual: 'MISSING' };
  if (expectedOldFp) {
    const actualFp = fingerprintFn(oldOnG)?.fingerprintId || null;
    if (actualFp === expectedOldFp) return { ok: true, actual: actualFp };
  }
  if (expectedBackupSha256) {
    try {
      const actualSha = sha256FileSync(oldOnG);
      return { ok: actualSha === expectedBackupSha256, actual: actualSha };
    } catch {
      return { ok: false, actual: 'SHA256_READ_ERROR' };
    }
  }
  return { ok: false, actual: 'NO_EXPECTED_IDENTITY' };
}

export function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 })
      .on('data', chunk => hash.update(chunk))
      .on('end', () => resolve(hash.digest('hex')))
      .on('error', reject);
  });
}

/**
 * Append-only strict JSONL writer (O_APPEND + fsync).
 * Safe against concurrent multi-process writers without full-file read-rewrite.
 */
export function appendRegistryRecordStrict(registryPath, record) {
  fs.mkdirSync(path.dirname(registryPath), { recursive: true });
  const fd = fs.openSync(registryPath, 'a');
  try {
    fs.writeSync(fd, JSON.stringify(record) + '\n', null, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function findMatchingRegistryEntry(registryPath, { replacesFingerprintId, fingerprintId, backupSha256 }) {
  if (!fs.existsSync(registryPath)) return null;
  const lines = fs.readFileSync(registryPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    if (!line.trim()) continue;
    try {
      const o = JSON.parse(line);
      if (
        o.replacesFingerprintId === replacesFingerprintId &&
        o.fingerprintId === fingerprintId &&
        (!backupSha256 || o.backupSha256 === backupSha256)
      ) {
        return o;
      }
    } catch {
      // Ignore malformed unrelated line during lookup
    }
  }
  return null;
}

/**
 * Checks disk free space >= requiredBytes via fs.statfsSync (fail-closed if unavailable).
 */
export function assertSufficientDiskSpace(targetDir, requiredBytes, label = 'disk') {
  fs.mkdirSync(targetDir, { recursive: true });
  if (typeof fs.statfsSync !== 'function') {
    throw new Error(`DISK_SPACE_CHECK_UNAVAILABLE:${label}`);
  }
  const st = fs.statfsSync(targetDir);
  const availBytes = Number(st.bavail) * Number(st.bsize);
  if (!Number.isFinite(availBytes) || availBytes < requiredBytes) {
    throw new Error(`INSUFFICIENT_DISK_SPACE:${label}:avail=${availBytes}:required=${requiredBytes}`);
  }
  return availBytes;
}

/**
 * Safe cross-drive backup copy: NEVER overwrites an existing backup file.
 * - If dst exists and SHA-256 matches src: REUSE cleanly.
 * - If dst exists and SHA-256 differs: THROW immediately (BACKUP_EXISTS_SHA256_MISMATCH).
 * - Otherwise copies to temp sibling, verifies size + SHA-256, then atomically renames to dst.
 */
export async function copyBackupNoOverwrite(src, dst) {
  const srcSize = fs.statSync(src).size;
  if (fs.existsSync(dst)) {
    const [srcSha, dstSha] = await Promise.all([sha256File(src), sha256File(dst)]);
    const dstSize = fs.statSync(dst).size;
    if (dstSize === srcSize && dstSha === srcSha) {
      return { sha256: dstSha, bytes: dstSize, reused: true };
    }
    throw new Error(`BACKUP_EXISTS_SHA256_MISMATCH:${dst}`);
  }

  fs.mkdirSync(path.dirname(dst), { recursive: true });
  const partial = `${dst}.copying.${process.pid}`;
  if (fs.existsSync(partial)) fs.unlinkSync(partial);

  await new Promise((resolve, reject) => {
    const srcHash = crypto.createHash('sha256');
    const rs = fs.createReadStream(src, { highWaterMark: 1024 * 1024 });
    const ws = fs.createWriteStream(partial, { flags: 'wx' });
    rs.on('data', chunk => srcHash.update(chunk));
    rs.on('error', reject);
    ws.on('error', reject);
    ws.on('finish', async () => {
      try {
        const expected = srcHash.digest('hex');
        const actualSize = fs.statSync(partial).size;
        if (actualSize !== srcSize) throw new Error(`BACKUP_SIZE_MISMATCH:${actualSize}!=${srcSize}`);
        const actual = await sha256File(partial);
        if (actual !== expected) throw new Error('BACKUP_SHA256_MISMATCH_AFTER_COPY');
        resolve({ sha256: actual, bytes: actualSize });
      } catch (err) {
        try { if (fs.existsSync(partial)) fs.unlinkSync(partial); } catch {}
        reject(err);
      }
    });
    rs.pipe(ws);
  });

  // Never overwrite if another process raced to create dst
  if (fs.existsSync(dst)) {
    const [existingSha, partialSha] = await Promise.all([sha256File(dst), sha256File(partial)]);
    fs.unlinkSync(partial);
    if (existingSha === partialSha) return { sha256: existingSha, bytes: srcSize, reused: true };
    throw new Error(`BACKUP_EXISTS_SHA256_MISMATCH_RACE:${dst}`);
  }
  fs.renameSync(partial, dst);
  const finalSha = await sha256File(dst);
  return { sha256: finalSha, bytes: srcSize, reused: false };
}

/**
 * Startup crash recovery for persisted tx_journal.json.
 * Handles interruption at every phase without ever deleting the sole surviving copy.
 */
export function recoverPendingRollingTransaction({
  txJournalPath,
  manifestPath,
  registryPath,
  unlinkFn = fs.unlinkSync,
  writeJsonFn = writeAtomicJson
}) {
  if (!fs.existsSync(txJournalPath)) return { recovered: false, action: 'NO_JOURNAL' };
  const tx = JSON.parse(fs.readFileSync(txJournalPath, 'utf8'));
  if (!tx || !tx.phase || tx.phase === 'CLEANED_UP' || tx.phase === 'ROLLED_BACK') {
    return { recovered: false, action: 'ALREADY_TERMINAL', phase: tx?.phase || null };
  }

  const { origPath, oldOnG, tmpOut, origFp, newFp, backupSha256 } = tx;
  const hasOrig = origPath && fs.existsSync(origPath);
  const hasOld = oldOnG && fs.existsSync(oldOnG);
  const hasTmp = tmpOut && fs.existsSync(tmpOut);

  const loadManifest = () => fs.existsSync(manifestPath)
    ? JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    : { entries: [] };

  // Case 1: Registry already has this exact committed entry
  const existingReg = newFp
    ? findMatchingRegistryEntry(registryPath, { replacesFingerprintId: origFp, fingerprintId: newFp, backupSha256 })
    : null;
  const origActualFp = hasOrig ? getMediaFingerprint(origPath)?.fingerprintId : null;
  const oldCheck = hasOld
    ? verifyOldOnGIdentity(oldOnG, { expectedBackupSha256: backupSha256, expectedOldFp: tx.oldOnGFp || origFp })
    : { ok: false, actual: 'MISSING' };

  if (existingReg) {
    if (!hasOrig || !origActualFp || origActualFp !== newFp) {
      throw new Error(`RECOVERY_IDENTITY_CONFLICT_REGISTRY_COMMITTED:expected=${newFp}:actual=${origActualFp || 'MISSING_OR_UNREADABLE'}`);
    }
    const manifest = loadManifest();
    const entry = manifest.entries.findLast(e => e.origFp === origFp);
    if (entry && entry.status !== 'SWAPPED_OK') {
      entry.status = 'SWAPPED_OK';
      entry.newFp = newFp;
      entry.recoveredAt = new Date().toISOString();
      writeJsonFn(manifestPath, manifest);
    }
    let cleanupWarning = null;
    if (hasOld) {
      if (!oldCheck.ok) {
        cleanupWarning = `OLD_FILE_IDENTITY_MISMATCH:expected=${origFp}:actual=${oldCheck.actual}`;
      } else {
        try {
          unlinkFn(oldOnG);
        } catch (err) {
          cleanupWarning = err.message;
        }
      }
    }
    tx.phase = cleanupWarning ? 'SWAPPED_OK' : 'CLEANED_UP';
    if (cleanupWarning) tx.cleanupError = cleanupWarning;
    tx.recoveredAt = new Date().toISOString();
    writeJsonFn(txJournalPath, tx);
    return { recovered: true, action: 'COMPLETED_COMMIT_FROM_REGISTRY', origFp, newFp, cleanupWarning };
  }

  // Case 2: Pre-commit crash — oldOnG exists -> verify identity of BOTH oldOnG and origPath before rollback
  if (hasOld) {
    if (!oldCheck.ok) {
      throw new Error(`RECOVERY_OLD_FILE_IDENTITY_MISMATCH:expected=${origFp}:actual=${oldCheck.actual}`);
    }
    if (hasOrig) {
      if (!newFp || !origActualFp || origActualFp !== newFp) {
        throw new Error(`RECOVERY_ORIG_PATH_IDENTITY_UNKNOWN:expected=${newFp || 'MISSING_NEW_FP'}:actual=${origActualFp || 'UNREADABLE'}`);
      }
      if (tmpOut && !hasTmp) fs.renameSync(origPath, tmpOut);
      else unlinkFn(origPath);
    }
    fs.renameSync(oldOnG, origPath);
    const manifest = loadManifest();
    const entry = manifest.entries.findLast(e => e.origFp === origFp);
    if (entry && entry.status !== 'SWAPPED_OK') {
      entry.status = 'ROLLED_BACK';
      entry.recoveredAt = new Date().toISOString();
      writeJsonFn(manifestPath, manifest);
    }
    tx.phase = 'ROLLED_BACK';
    tx.recoveredAt = new Date().toISOString();
    writeJsonFn(txJournalPath, tx);
    return { recovered: true, action: 'ROLLED_BACK_TO_ORIGINAL', origFp };
  }

  // Case 3: Original still in place, no oldOnG (interrupted before swap) — verify origPath matches origFp
  if (hasOrig && !hasOld) {
    if (!origActualFp || origActualFp !== origFp) {
      throw new Error(`RECOVERY_PRE_SWAP_IDENTITY_UNKNOWN:expected=${origFp}:actual=${origActualFp || 'UNREADABLE'}`);
    }
    tx.phase = 'ROLLED_BACK';
    tx.recoveredAt = new Date().toISOString();
    writeJsonFn(txJournalPath, tx);
    return { recovered: true, action: 'CLEARED_PRE_SWAP_JOURNAL', origFp };
  }

  // Ambiguous state: neither origPath nor oldOnG exists -> fail loudly!
  throw new Error(`UNRECOVERABLE_TX_STATE:${tx.phase}:orig=${origFp}`);
}
