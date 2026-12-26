/**
 * Content Identity & Continuity Resolver (Worker C / Issue #18, #30, #34, #35, #36)
 *
 * Clearly distinguishes the four identity dimensions:
 *   1. logicalMediaKey — Permanent logical media identity (survives rename/move)
 *   2. contentAssetId  — Concrete file asset identity (derived from full content SHA-256)
 *   3. canonicalPath   — Physical file location on disk (mutable)
 *   4. fingerprintId   — Compatibility probe fingerprint (path + size + mtime;
 *                        MUST stay fail-closed for DeviceProbeCache!)
 *
 * Performance & safety invariants:
 *   - Fast pre-filter uses sizeBytes + 64 KiB head/tail streaming SHA-256.
 *     Full library scans NEVER full-hash every file.
 *   - Full streaming SHA-256 runs ONLY when resolving a candidate match,
 *     on a size+partial signature match/collision, or when explicitly registering.
 *   - Ambiguity protection: if 2+ distinct existing logical assets match identically,
 *     returns { status: 'AMBIGUOUS', logicalMediaKey: null } and NEVER auto-merges.
 *   - DeviceProbeCache safety: probeInvalidated is ALWAYS true when fingerprintId
 *     changes (path, size, or mtime change), requiring independent re-verification.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { getMediaFingerprint } from './fingerprint.mjs';

export const PARTIAL_WINDOW_BYTES = 64 * 1024;
export const FULL_HASH_CHUNK_BYTES = 1024 * 1024;

export const IDENTITY_RESOLUTION_STATUS = Object.freeze({
  RESOLVED: 'RESOLVED',
  MATCHED_REBOUND: 'MATCHED_REBOUND',
  NEW: 'NEW',
  AMBIGUOUS: 'AMBIGUOUS',
  MISSING_FILE: 'MISSING_FILE'
});

function normalizeCanonicalPath(filePath) {
  return path.normalize(path.resolve(filePath));
}

function readSliceExact(fd, buffer, length, position) {
  let totalRead = 0;
  while (totalRead < length) {
    const bytesRead = fs.readSync(fd, buffer, totalRead, length - totalRead, position + totalRead);
    if (bytesRead === 0) break;
    totalRead += bytesRead;
  }
  return totalRead;
}

/**
 * Create a frozen descriptor separating all four identity dimensions.
 */
export function createIdentityDescriptor({
  logicalMediaKey = null,
  contentAssetId = null,
  canonicalPath = null,
  fingerprintId = null
} = {}) {
  return Object.freeze({
    logicalMediaKey: logicalMediaKey || null,
    contentAssetId: contentAssetId || null,
    canonicalPath: canonicalPath ? normalizeCanonicalPath(canonicalPath) : null,
    fingerprintId: fingerprintId || null
  });
}

/**
 * Compute fast pre-filter signature: sizeBytes + SHA-256(head 64 KiB + tail 64 KiB).
 * Never reads the middle bytes of large files.
 */
export function computePartialContentSignature(filePath, options = {}) {
  const windowBytes = (Number.isInteger(options.windowBytes) && options.windowBytes > 0)
    ? options.windowBytes
    : PARTIAL_WINDOW_BYTES;

  const canonicalPath = normalizeCanonicalPath(filePath);
  if (!fs.existsSync(canonicalPath)) return null;

  const stat = fs.statSync(canonicalPath);
  if (!stat.isFile()) return null;

  const sizeBytes = stat.size;
  const mtimeMs = Math.floor(stat.mtimeMs);
  const hash = crypto.createHash('sha256');
  hash.update(`v1|${sizeBytes}|${windowBytes}|`);

  let fd = null;
  try {
    fd = fs.openSync(canonicalPath, 'r');
    const headLen = Math.min(windowBytes, sizeBytes);
    if (headLen > 0) {
      const headBuf = Buffer.allocUnsafe(headLen);
      const read = readSliceExact(fd, headBuf, headLen, 0);
      hash.update('H:');
      hash.update(headBuf.subarray(0, read));
    }

    const tailStart = Math.max(headLen, sizeBytes - windowBytes);
    const tailLen = sizeBytes - tailStart;
    if (tailLen > 0) {
      const tailBuf = Buffer.allocUnsafe(tailLen);
      const read = readSliceExact(fd, tailBuf, tailLen, tailStart);
      hash.update('T:');
      hash.update(tailBuf.subarray(0, read));
    }
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }

  const partialHash = hash.digest('hex');
  return {
    canonicalPath,
    sizeBytes,
    mtimeMs,
    windowBytes,
    partialHash,
    partialSignature: `${sizeBytes}:${partialHash}`
  };
}

/**
 * Compute full streaming SHA-256 with bounded memory.
 * Intended ONLY for candidate confirmation, collision resolution, or explicit registration.
 */
export function computeFullContentHash(filePath, options = {}) {
  const chunkBytes = (Number.isInteger(options.chunkBytes) && options.chunkBytes > 0)
    ? options.chunkBytes
    : FULL_HASH_CHUNK_BYTES;

  const canonicalPath = normalizeCanonicalPath(filePath);
  if (!fs.existsSync(canonicalPath)) return null;

  const stat = fs.statSync(canonicalPath);
  if (!stat.isFile()) return null;

  const hash = crypto.createHash('sha256');
  const buf = Buffer.allocUnsafe(Math.min(chunkBytes, Math.max(1, stat.size)));
  let fd = null;
  let offset = 0;
  try {
    fd = fs.openSync(canonicalPath, 'r');
    while (offset < stat.size) {
      const bytesToRead = Math.min(buf.length, stat.size - offset);
      const bytesRead = fs.readSync(fd, buf, 0, bytesToRead, offset);
      if (bytesRead === 0) break;
      hash.update(buf.subarray(0, bytesRead));
      offset += bytesRead;
    }
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }

  const fullSha256 = hash.digest('hex');
  return {
    canonicalPath,
    sizeBytes: stat.size,
    mtimeMs: Math.floor(stat.mtimeMs),
    fullSha256,
    contentAssetId: `cnt:${fullSha256.slice(0, 32)}`
  };
}

/**
 * In-memory content identity registry mapping physical files to permanent logicalMediaKey.
 */
export function createContentIdentityRegistry({
  initialEntries = [],
  windowBytes = PARTIAL_WINDOW_BYTES
} = {}) {
  const byLogicalKey = new Map();
  const byPartialSignature = new Map();
  const byFullSha256 = new Map();
  const byCanonicalPath = new Map();

  const stats = {
    partialChecks: 0,
    fullHashCalls: 0,
    rebindCount: 0,
    ambiguityBlocks: 0,
    collisionsAvoided: 0
  };

  function addToSetMap(map, key, value) {
    if (!key) return;
    let set = map.get(key);
    if (!set) {
      set = new Set();
      map.set(key, set);
    }
    set.add(value);
  }

  function removeFromSetMap(map, key, value) {
    if (!key) return;
    const set = map.get(key);
    if (!set) return;
    set.delete(value);
    if (set.size === 0) map.delete(key);
  }

  function indexRecord(record) {
    byLogicalKey.set(record.logicalMediaKey, record);
    addToSetMap(byPartialSignature, record.partialSignature, record.logicalMediaKey);
    addToSetMap(byFullSha256, record.fullSha256, record.logicalMediaKey);
    addToSetMap(byCanonicalPath, record.canonicalPath, record.logicalMediaKey);
  }

  for (const entry of initialEntries) {
    if (!entry || !entry.logicalMediaKey || !entry.fullSha256 || !entry.partialSignature) continue;
    indexRecord({
      logicalMediaKey: String(entry.logicalMediaKey),
      contentAssetId: entry.contentAssetId || `cnt:${entry.fullSha256.slice(0, 32)}`,
      fullSha256: entry.fullSha256,
      sizeBytes: entry.sizeBytes,
      partialSignature: entry.partialSignature,
      canonicalPath: entry.canonicalPath ? normalizeCanonicalPath(entry.canonicalPath) : null,
      fingerprintId: entry.fingerprintId || null,
      aliases: Array.isArray(entry.aliases) ? [...entry.aliases] : [],
      createdAt: entry.createdAt || Date.now(),
      updatedAt: entry.updatedAt || Date.now()
    });
  }

  function mintLogicalMediaKey(fullSha256) {
    const base = `lmk:${fullSha256.slice(0, 16)}`;
    if (!byLogicalKey.has(base)) return base;
    return `lmk:${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`;
  }

  /**
   * Explicitly register a concrete file as a distinct logical media asset.
   * Allows registering duplicate-content files under distinct logicalMediaKey
   * (used to test and enforce ambiguity protection).
   */
  function register(filePath, options = {}) {
    const fp = getMediaFingerprint(filePath);
    if (!fp) return null;

    stats.partialChecks += 1;
    const partial = computePartialContentSignature(fp.canonicalPath, { windowBytes });
    if (!partial) return null;

    stats.fullHashCalls += 1;
    const full = computeFullContentHash(fp.canonicalPath, options);
    if (!full) return null;

    const logicalMediaKey = (typeof options.logicalMediaKey === 'string' && options.logicalMediaKey.trim() !== '')
      ? options.logicalMediaKey.trim()
      : mintLogicalMediaKey(full.fullSha256);

    const now = Date.now();
    const record = {
      logicalMediaKey,
      contentAssetId: full.contentAssetId,
      fullSha256: full.fullSha256,
      sizeBytes: full.sizeBytes,
      partialSignature: partial.partialSignature,
      canonicalPath: fp.canonicalPath,
      fingerprintId: fp.fingerprintId,
      aliases: [],
      createdAt: now,
      updatedAt: now
    };
    indexRecord(record);

    return {
      ...record,
      identity: createIdentityDescriptor(record)
    };
  }

  /**
   * Fast candidate pre-filter using ONLY sizeBytes + 64 KiB head/tail signature.
   * Never computes a full SHA-256.
   */
  function findCandidates(filePath) {
    stats.partialChecks += 1;
    const partial = computePartialContentSignature(filePath, { windowBytes });
    if (!partial) return { partial: null, candidates: [] };

    const keySet = byPartialSignature.get(partial.partialSignature);
    const candidates = keySet
      ? [...keySet].map((k) => byLogicalKey.get(k)).filter(Boolean)
      : [];
    return { partial, candidates };
  }

  /**
   * Resolve a file's logical media identity and rebind its physical path on
   * rename, same-drive move, cross-drive move, or directory rename.
   *
   * Never auto-merges when 2+ logical assets match identically.
   * Always flags probeInvalidated when fingerprintId changes (fail-closed DeviceProbeCache).
   */
  function resolveOrRebindIdentity(filePath, options = {}) {
    const fp = getMediaFingerprint(filePath);
    if (!fp) {
      return {
        status: IDENTITY_RESOLUTION_STATUS.MISSING_FILE,
        logicalMediaKey: null,
        contentAssetId: null,
        canonicalPath: filePath ? normalizeCanonicalPath(filePath) : null,
        fingerprintId: null,
        fullHashComputed: false,
        rebound: false,
        probeInvalidated: true,
        identity: createIdentityDescriptor({ canonicalPath: filePath || null })
      };
    }

    const { partial, candidates } = findCandidates(fp.canonicalPath);
    if (!partial) {
      return {
        status: IDENTITY_RESOLUTION_STATUS.MISSING_FILE,
        logicalMediaKey: null,
        contentAssetId: null,
        canonicalPath: fp.canonicalPath,
        fingerprintId: null,
        fullHashComputed: false,
        rebound: false,
        probeInvalidated: true,
        identity: createIdentityDescriptor({ canonicalPath: fp.canonicalPath })
      };
    }

    // Fast path: no candidate matches sizeBytes + head/tail signature.
    // Do NOT full-hash on routine library scans.
    if (candidates.length === 0) {
      if (options.registerIfNew === true) {
        const created = register(fp.canonicalPath, options);
        return {
          status: IDENTITY_RESOLUTION_STATUS.NEW,
          logicalMediaKey: created.logicalMediaKey,
          contentAssetId: created.contentAssetId,
          fullSha256: created.fullSha256,
          canonicalPath: fp.canonicalPath,
          fingerprintId: fp.fingerprintId,
          partialSignature: partial.partialSignature,
          fullHashComputed: true,
          rebound: false,
          probeInvalidated: true,
          collisionAvoided: false,
          identity: created.identity
        };
      }
      return {
        status: IDENTITY_RESOLUTION_STATUS.NEW,
        logicalMediaKey: null,
        contentAssetId: null,
        canonicalPath: fp.canonicalPath,
        fingerprintId: fp.fingerprintId,
        partialSignature: partial.partialSignature,
        fullHashComputed: false,
        rebound: false,
        probeInvalidated: true,
        collisionAvoided: false,
        identity: createIdentityDescriptor({
          canonicalPath: fp.canonicalPath,
          fingerprintId: fp.fingerprintId
        })
      };
    }

    // Candidate match on size + partial signature: confirm with full streaming SHA-256.
    stats.fullHashCalls += 1;
    const full = computeFullContentHash(fp.canonicalPath, options);
    const exactMatches = candidates.filter((rec) => rec.fullSha256 === full.fullSha256);

    if (exactMatches.length === 0) {
      stats.collisionsAvoided += 1;
      return {
        status: IDENTITY_RESOLUTION_STATUS.NEW,
        logicalMediaKey: null,
        contentAssetId: full.contentAssetId,
        fullSha256: full.fullSha256,
        canonicalPath: fp.canonicalPath,
        fingerprintId: fp.fingerprintId,
        partialSignature: partial.partialSignature,
        fullHashComputed: true,
        rebound: false,
        probeInvalidated: true,
        collisionAvoided: true,
        identity: createIdentityDescriptor({
          contentAssetId: full.contentAssetId,
          canonicalPath: fp.canonicalPath,
          fingerprintId: fp.fingerprintId
        })
      };
    }

    // Ambiguity protection: NEVER auto-merge when 2+ logical assets match identically.
    if (exactMatches.length > 1) {
      stats.ambiguityBlocks += 1;
      return {
        status: IDENTITY_RESOLUTION_STATUS.AMBIGUOUS,
        logicalMediaKey: null,
        contentAssetId: full.contentAssetId,
        fullSha256: full.fullSha256,
        canonicalPath: fp.canonicalPath,
        fingerprintId: fp.fingerprintId,
        partialSignature: partial.partialSignature,
        candidateLogicalKeys: exactMatches.map((rec) => rec.logicalMediaKey).sort(),
        fullHashComputed: true,
        rebound: false,
        probeInvalidated: true,
        collisionAvoided: false,
        identity: createIdentityDescriptor({
          logicalMediaKey: null,
          contentAssetId: full.contentAssetId,
          canonicalPath: fp.canonicalPath,
          fingerprintId: fp.fingerprintId
        })
      };
    }

    // Exactly one logical asset matched full streaming SHA-256.
    const matched = exactMatches[0];
    const previousCanonicalPath = matched.canonicalPath;
    const previousFingerprintId = matched.fingerprintId;
    const pathChanged = previousCanonicalPath !== fp.canonicalPath;
    const fingerprintChanged = previousFingerprintId !== fp.fingerprintId;

    if (!pathChanged && !fingerprintChanged) {
      return {
        status: IDENTITY_RESOLUTION_STATUS.RESOLVED,
        logicalMediaKey: matched.logicalMediaKey,
        contentAssetId: matched.contentAssetId,
        fullSha256: matched.fullSha256,
        canonicalPath: fp.canonicalPath,
        previousCanonicalPath,
        fingerprintId: fp.fingerprintId,
        previousFingerprintId,
        partialSignature: partial.partialSignature,
        fullHashComputed: true,
        rebound: false,
        probeInvalidated: false,
        identity: createIdentityDescriptor({
          logicalMediaKey: matched.logicalMediaKey,
          contentAssetId: matched.contentAssetId,
          canonicalPath: fp.canonicalPath,
          fingerprintId: fp.fingerprintId
        })
      };
    }

    if (options.rebind !== false) {
      if (pathChanged) {
        removeFromSetMap(byCanonicalPath, previousCanonicalPath, matched.logicalMediaKey);
        if (previousCanonicalPath && !matched.aliases.includes(previousCanonicalPath)) {
          matched.aliases.push(previousCanonicalPath);
        }
        matched.canonicalPath = fp.canonicalPath;
        addToSetMap(byCanonicalPath, fp.canonicalPath, matched.logicalMediaKey);
      }
      matched.fingerprintId = fp.fingerprintId;
      matched.updatedAt = Date.now();
      stats.rebindCount += 1;
    }

    return {
      status: IDENTITY_RESOLUTION_STATUS.MATCHED_REBOUND,
      logicalMediaKey: matched.logicalMediaKey,
      contentAssetId: matched.contentAssetId,
      fullSha256: matched.fullSha256,
      canonicalPath: fp.canonicalPath,
      previousCanonicalPath,
      fingerprintId: fp.fingerprintId,
      previousFingerprintId,
      partialSignature: partial.partialSignature,
      fullHashComputed: true,
      rebound: options.rebind !== false,
      probeInvalidated: fingerprintChanged,
      identity: createIdentityDescriptor({
        logicalMediaKey: matched.logicalMediaKey,
        contentAssetId: matched.contentAssetId,
        canonicalPath: fp.canonicalPath,
        fingerprintId: fp.fingerprintId
      })
    };
  }

  return {
    register,
    findCandidates,
    resolveOrRebindIdentity,
    getByLogicalKey: (key) => byLogicalKey.get(key) || null,
    getByCanonicalPath: (filePath) => {
      const norm = normalizeCanonicalPath(filePath);
      const keys = byCanonicalPath.get(norm);
      return keys ? [...keys].map((k) => byLogicalKey.get(k)).filter(Boolean) : [];
    },
    listEntries: () => [...byLogicalKey.values()],
    getStats: () => ({ ...stats, totalEntries: byLogicalKey.size })
  };
}

/**
 * Convenience rebind helper matching the Worker C API contract.
 */
export function resolveOrRebindIdentity({ registry, filePath, options = {} }) {
  if (!registry || typeof registry.resolveOrRebindIdentity !== 'function') {
    throw new TypeError('resolveOrRebindIdentity requires a valid content identity registry');
  }
  return registry.resolveOrRebindIdentity(filePath, options);
}
