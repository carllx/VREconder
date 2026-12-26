import fs from 'node:fs';
import path from 'node:path';
import { getMediaFingerprint } from '../normalization/fingerprint.mjs';
import { probeMediaFacts } from '../normalization/ffprobe-facts.mjs';
import { evaluateMediaFacts } from '../preflight/intake-preflight.mjs';

export const DEFAULT_VIDEO_EXTENSIONS = Object.freeze(['.mp4', '.mov', '.m4v', '.mkv', '.webm']);
export const INCOMPLETE_DOWNLOAD_EXTENSIONS = Object.freeze([
  '.part',
  '.crdownload',
  '.tmp',
  '.partial',
  '.download'
]);
export const DEFAULT_STABILITY_WINDOW_MS = 5000;

function normalizePathForCompare(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return '';
  const resolved = path.resolve(rawPath.trim()).replace(/\\/g, '/');
  const trimmed = (resolved.length > 1 && !/^[a-zA-Z]:\/$/.test(resolved))
    ? resolved.replace(/\/+$/, '')
    : resolved;
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

function isWithinAuthorizedRoot(candidatePath, authorizedRoot) {
  const c = normalizePathForCompare(candidatePath);
  const r = normalizePathForCompare(authorizedRoot);
  if (!c || !r) return false;
  if (c === r) return true;
  const prefix = r.endsWith('/') ? r : `${r}/`;
  return c.startsWith(prefix);
}

function canonicalizeAuthorizedRoots(authorizedRoots) {
  if (!Array.isArray(authorizedRoots) || authorizedRoots.length === 0) {
    return [];
  }
  const seen = new Set();
  const result = [];
  for (const raw of authorizedRoots) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const resolved = path.resolve(raw.trim());
    if (!path.isAbsolute(resolved)) continue;
    const key = normalizePathForCompare(resolved);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(resolved);
  }
  return result;
}

function isIncompleteExtension(fileName, incompleteSet) {
  const lower = fileName.toLowerCase();
  for (const ext of incompleteSet) {
    if (lower.endsWith(ext)) return ext;
  }
  return null;
}

function extractFrozenQueueIds(frozenQueue) {
  const ids = new Set();
  if (!Array.isArray(frozenQueue)) return ids;
  for (const item of frozenQueue) {
    if (typeof item === 'string') {
      ids.add(item);
    } else if (item && typeof item === 'object') {
      if (item.stableId) ids.add(item.stableId);
      if (item.assetId) ids.add(item.assetId);
      if (item.fingerprintId) ids.add(item.fingerprintId);
      if (item.canonicalPath) ids.add(normalizePathForCompare(item.canonicalPath));
    }
  }
  return ids;
}

function defaultBuildIdentity(fp, filePath) {
  return {
    assetId: `fp:${fp.fingerprintId}`,
    stableId: `fp:${fp.fingerprintId}`,
    logicalMediaKey: null,
    identitySource: 'fingerprint'
  };
}

function resolveFileIdentity(fp, filePath, priorEntry, resolveStableId) {
  const base = defaultBuildIdentity(fp, filePath);
  if (typeof resolveStableId !== 'function') {
    return base;
  }
  const resolved = resolveStableId({
    canonicalPath: fp.canonicalPath,
    sizeBytes: fp.sizeBytes,
    mtimeMs: fp.mtimeMs,
    fingerprintId: fp.fingerprintId,
    priorEntry: priorEntry || null
  });
  if (typeof resolved === 'string' && resolved.trim()) {
    return {
      assetId: resolved.trim(),
      stableId: resolved.trim(),
      logicalMediaKey: resolved.trim(),
      identitySource: 'resolver'
    };
  }
  if (resolved && typeof resolved === 'object') {
    const stableId = resolved.stableId || resolved.logicalMediaKey || resolved.assetId || base.stableId;
    return {
      assetId: resolved.assetId || stableId,
      stableId,
      logicalMediaKey: resolved.logicalMediaKey ?? null,
      identitySource: resolved.identitySource || 'resolver',
      ...(resolved.identityStatus ? { identityStatus: resolved.identityStatus } : {})
    };
  }
  return base;
}

function walkAuthorizedRoot(rootPath, { videoExtensionsSet, incompleteExtensionsSet, authorizedRoots }) {
  const files = [];
  const skippedIncomplete = [];
  const rejectedOutsideRoot = [];

  if (!fs.existsSync(rootPath)) {
    return { files, skippedIncomplete, rejectedOutsideRoot, accessible: false };
  }
  let rootStat;
  try {
    rootStat = fs.statSync(rootPath);
  } catch {
    return { files, skippedIncomplete, rejectedOutsideRoot, accessible: false };
  }
  if (!rootStat.isDirectory()) {
    return { files, skippedIncomplete, rejectedOutsideRoot, accessible: false };
  }

  let realRoot = rootPath;
  try {
    realRoot = fs.realpathSync(rootPath);
  } catch {
    realRoot = rootPath;
  }

  function visit(dir, relDir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const fullPath = path.join(dir, ent.name);
      const relPath = (relDir ? path.join(relDir, ent.name) : ent.name).replace(/\\/g, '/');

      if (!isWithinAuthorizedRoot(fullPath, rootPath)) {
        rejectedOutsideRoot.push({ filePath: fullPath, reason: 'OUTSIDE_AUTHORIZED_ROOT' });
        continue;
      }

      let realTarget = fullPath;
      try {
        realTarget = fs.realpathSync(fullPath);
      } catch {
        continue;
      }
      const allowedReal = isWithinAuthorizedRoot(realTarget, realRoot) ||
        authorizedRoots.some((ar) => isWithinAuthorizedRoot(realTarget, ar));
      if (!allowedReal) {
        rejectedOutsideRoot.push({ filePath: fullPath, reason: 'SYMLINK_OUTSIDE_AUTHORIZED_ROOT' });
        continue;
      }

      let stat;
      try {
        stat = fs.statSync(realTarget);
      } catch {
        continue;
      }

      if (stat.isDirectory()) {
        visit(fullPath, relPath);
        continue;
      }
      if (!stat.isFile()) continue;

      const incompleteExt = isIncompleteExtension(ent.name, incompleteExtensionsSet);
      if (incompleteExt) {
        skippedIncomplete.push({
          rootPath,
          name: ent.name,
          relPath,
          canonicalPath: path.normalize(path.resolve(fullPath)),
          sizeBytes: stat.size,
          mtimeMs: Math.floor(stat.mtimeMs),
          reason: 'INCOMPLETE_EXTENSION',
          matchedExtension: incompleteExt
        });
        continue;
      }

      const ext = path.extname(ent.name).toLowerCase();
      if (!videoExtensionsSet.has(ext)) continue;

      files.push({
        rootPath,
        name: ent.name,
        relPath,
        canonicalPath: path.normalize(path.resolve(fullPath)),
        sizeBytes: stat.size,
        mtimeMs: Math.floor(stat.mtimeMs)
      });
    }
  }

  visit(rootPath, '');
  return { files, skippedIncomplete, rejectedOutsideRoot, accessible: true };
}

function buildRenameOrMoveCandidates(removedEntries, addedEntries) {
  const candidates = [];
  if (removedEntries.length === 0 || addedEntries.length === 0) return candidates;

  const addedBySize = new Map();
  for (const entry of addedEntries) {
    if (!addedBySize.has(entry.sizeBytes)) addedBySize.set(entry.sizeBytes, []);
    addedBySize.get(entry.sizeBytes).push(entry);
  }

  for (const prev of removedEntries) {
    const sizeMatches = addedBySize.get(prev.sizeBytes) || [];
    for (const next of sizeMatches) {
      if (normalizePathForCompare(prev.canonicalPath) === normalizePathForCompare(next.canonicalPath)) {
        continue;
      }
      const stableMatch = Boolean(
        prev.logicalMediaKey && next.logicalMediaKey && prev.logicalMediaKey === next.logicalMediaKey
      );
      candidates.push({
        fromPath: prev.canonicalPath,
        toPath: next.canonicalPath,
        fromName: prev.name,
        toName: next.name,
        sizeBytes: prev.sizeBytes,
        matchReason: stableMatch ? 'STABLE_ID_AND_SIZE' : 'SAME_SIZE_CANDIDATE',
        ambiguous: sizeMatches.length > 1
      });
    }
  }
  return candidates;
}

/**
 * Incrementally scans ONLY explicitly supplied `authorizedRoots`, filters incomplete
 * or unstable downloads, skips unchanged cached entries with zero duplicate probes,
 * checks compatibility only on new/changed files, and emits a new snapshot + diff
 * while keeping any active `frozenQueue` strictly immutable.
 *
 * @param {object} options
 * @param {string[]} options.authorizedRoots - Explicit allowlisted directories (fails closed when empty)
 * @param {object|null} [options.priorSnapshot] - Previous snapshot returned by this function
 * @param {ReadonlyArray<any>|null} [options.frozenQueue] - Active playback queue (never mutated)
 * @param {number} [options.now] - Current epoch ms (injectable for deterministic tests)
 * @param {number} [options.stabilityWindowMs] - Quiet period required before admitting new/changing files
 * @param {string[]} [options.videoExtensions] - Allowed video extensions
 * @param {string[]} [options.incompleteExtensions] - Incomplete download suffixes to exclude
 * @param {Function} [options.probeFacts] - Async/sync probe function `(filePath, meta) => facts|null`
 * @param {Function} [options.evaluateCompatibility] - `(facts, filePath) => compatibilityDecision`
 * @param {Function} [options.resolveStableId] - Optional identity resolver hook
 */
export async function scanIncrementalMediaIntake(options = {}) {
  const authorizedRoots = canonicalizeAuthorizedRoots(options.authorizedRoots);
  const now = typeof options.now === 'number' && Number.isFinite(options.now) ? options.now : Date.now();
  const stabilityWindowMs = typeof options.stabilityWindowMs === 'number' && options.stabilityWindowMs >= 0
    ? options.stabilityWindowMs
    : DEFAULT_STABILITY_WINDOW_MS;
  const videoExtensionsSet = new Set(
    (Array.isArray(options.videoExtensions) && options.videoExtensions.length > 0
      ? options.videoExtensions
      : DEFAULT_VIDEO_EXTENSIONS
    ).map((e) => e.toLowerCase())
  );
  const incompleteExtensionsSet = new Set(
    (Array.isArray(options.incompleteExtensions) && options.incompleteExtensions.length > 0
      ? options.incompleteExtensions
      : INCOMPLETE_DOWNLOAD_EXTENSIONS
    ).map((e) => e.toLowerCase())
  );
  const probeFacts = typeof options.probeFacts === 'function' ? options.probeFacts : probeMediaFacts;
  const evaluateCompatibility = typeof options.evaluateCompatibility === 'function'
    ? options.evaluateCompatibility
    : evaluateMediaFacts;
  const resolveStableId = typeof options.resolveStableId === 'function' ? options.resolveStableId : null;
  const priorSnapshot = options.priorSnapshot || null;
  const frozenQueue = options.frozenQueue ?? null;

  // Fail closed when no explicit authorized roots are supplied.
  if (authorizedRoots.length === 0) {
    const emptySnapshot = Object.freeze({
      version: 1,
      scannedAt: now,
      authorizedRoots: Object.freeze([]),
      entriesByPath: Object.freeze({}),
      pendingObservations: Object.freeze({}),
      items: Object.freeze([]),
      rootStatus: Object.freeze({})
    });
    return {
      snapshot: emptySnapshot,
      diff: Object.freeze({
        added: Object.freeze([]),
        removed: Object.freeze([]),
        updated: Object.freeze([]),
        pendingDownload: Object.freeze([]),
        skippedUnchanged: Object.freeze([]),
        renamedOrMovedCandidates: Object.freeze([]),
        rejectedOutsideRoot: Object.freeze([])
      }),
      frozenQueue,
      nextQueueCandidates: Object.freeze([]),
      metrics: Object.freeze({
        authorizedRootCount: 0,
        discoveredCount: 0,
        probedCount: 0,
        skippedUnchangedCount: 0,
        pendingDownloadCount: 0,
        addedCount: 0,
        updatedCount: 0,
        removedCount: 0,
        rejectedOutsideRootCount: 0
      })
    };
  }

  const priorEntriesByPath = priorSnapshot?.entriesByPath || {};
  const priorPending = priorSnapshot?.pendingObservations || {};

  const nextEntriesByPath = {};
  const nextPendingObservations = {};
  const rootStatus = {};

  const added = [];
  const updated = [];
  const removed = [];
  const pendingDownload = [];
  const skippedUnchanged = [];
  const rejectedOutsideRoot = [];
  const seenPathKeys = new Set();
  let probedCount = 0;

  for (const rootPath of authorizedRoots) {
    const walk = walkAuthorizedRoot(rootPath, {
      videoExtensionsSet,
      incompleteExtensionsSet,
      authorizedRoots
    });
    rootStatus[rootPath] = Object.freeze({ accessible: walk.accessible });
    for (const rej of walk.rejectedOutsideRoot) rejectedOutsideRoot.push(rej);
    for (const inc of walk.skippedIncomplete) {
      pendingDownload.push({
        ...inc,
        status: 'PENDING_DOWNLOAD'
      });
    }

    for (const file of walk.files) {
      const pathKey = normalizePathForCompare(file.canonicalPath);
      seenPathKeys.add(pathKey);

      if (file.sizeBytes === 0) {
        nextPendingObservations[pathKey] = {
          canonicalPath: file.canonicalPath,
          sizeBytes: 0,
          mtimeMs: file.mtimeMs,
          firstSeenAt: priorPending[pathKey]?.firstSeenAt ?? now,
          lastChangedAt: now,
          reason: 'ZERO_BYTE_FILE'
        };
        pendingDownload.push({
          ...file,
          status: 'PENDING_DOWNLOAD',
          reason: 'ZERO_BYTE_FILE'
        });
        continue;
      }

      const priorEntry = priorEntriesByPath[pathKey] || null;
      const priorObs = priorPending[pathKey] || null;

      // Unchanged file already in catalog -> skip probe completely.
      if (priorEntry && priorEntry.sizeBytes === file.sizeBytes && priorEntry.mtimeMs === file.mtimeMs) {
        nextEntriesByPath[pathKey] = priorEntry;
        skippedUnchanged.push(priorEntry);
        continue;
      }

      // Check download/write stability window for newly seen or modified files.
      if (stabilityWindowMs > 0) {
        if (priorObs) {
          const changed = priorObs.sizeBytes !== file.sizeBytes || priorObs.mtimeMs !== file.mtimeMs;
          const lastChangedAt = changed ? now : priorObs.lastChangedAt;
          const reason = changed ? 'UNSTABLE_SIZE_OR_MTIME' : 'STABILITY_WINDOW_PENDING';
          if (changed || (now - lastChangedAt) < stabilityWindowMs) {
            nextPendingObservations[pathKey] = {
              canonicalPath: file.canonicalPath,
              sizeBytes: file.sizeBytes,
              mtimeMs: file.mtimeMs,
              firstSeenAt: priorObs.firstSeenAt,
              lastChangedAt,
              reason
            };
            pendingDownload.push({
              ...file,
              status: 'PENDING_DOWNLOAD',
              reason,
              firstSeenAt: priorObs.firstSeenAt,
              lastChangedAt
            });
            continue;
          }
        } else if ((now - file.mtimeMs) < stabilityWindowMs) {
          nextPendingObservations[pathKey] = {
            canonicalPath: file.canonicalPath,
            sizeBytes: file.sizeBytes,
            mtimeMs: file.mtimeMs,
            firstSeenAt: now,
            lastChangedAt: now,
            reason: 'STABILITY_WINDOW_PENDING'
          };
          pendingDownload.push({
            ...file,
            status: 'PENDING_DOWNLOAD',
            reason: 'STABILITY_WINDOW_PENDING',
            firstSeenAt: now,
            lastChangedAt: now
          });
          continue;
        }
      }

      // File is stable and either new or modified -> compute fingerprint & run probe once.
      const fp = getMediaFingerprint(file.canonicalPath);
      if (!fp) {
        pendingDownload.push({
          ...file,
          status: 'PENDING_DOWNLOAD',
          reason: 'UNREADABLE_OR_DISAPPEARED'
        });
        continue;
      }

      probedCount += 1;
      const facts = await probeFacts(fp.canonicalPath, {
        sizeBytes: fp.sizeBytes,
        mtimeMs: fp.mtimeMs,
        fingerprintId: fp.fingerprintId
      });
      const compatibility = evaluateCompatibility(facts, fp.canonicalPath);
      const identity = resolveFileIdentity(fp, fp.canonicalPath, priorEntry, resolveStableId);

      const entry = Object.freeze({
        name: file.name,
        relPath: file.relPath,
        rootPath: file.rootPath,
        canonicalPath: fp.canonicalPath,
        sizeBytes: fp.sizeBytes,
        mtimeMs: fp.mtimeMs,
        fingerprintId: fp.fingerprintId,
        ...identity,
        compatibility: Object.freeze({
          classification: compatibility?.classification || 'UNKNOWN',
          mayPromoteToVrReady: Boolean(compatibility?.mayPromoteToVrReady),
          reason: compatibility?.reason || '',
          matchedEnvelopeId: compatibility?.matchedEnvelopeId || null
        }),
        discoveredAt: priorEntry ? priorEntry.discoveredAt : now,
        updatedAt: now
      });

      nextEntriesByPath[pathKey] = entry;
      if (priorEntry) {
        updated.push(entry);
      } else {
        added.push(entry);
      }
    }
  }

  // Entries present in prior snapshot but no longer seen under authorizedRoots.
  for (const [pathKey, prevEntry] of Object.entries(priorEntriesByPath)) {
    if (!seenPathKeys.has(pathKey)) {
      removed.push(prevEntry);
    }
  }

  const renamedOrMovedCandidates = buildRenameOrMoveCandidates(removed, added);
  const items = Object.values(nextEntriesByPath).sort((a, b) => a.canonicalPath.localeCompare(b.canonicalPath));

  // Keep any active frozenQueue strictly untouched; expose new items as nextQueueCandidates only.
  const frozenIds = extractFrozenQueueIds(frozenQueue);
  const nextQueueCandidates = items.filter((item) => {
    const key = normalizePathForCompare(item.canonicalPath);
    return !frozenIds.has(item.stableId) &&
      !frozenIds.has(item.assetId) &&
      !frozenIds.has(item.fingerprintId) &&
      !frozenIds.has(key);
  });

  const snapshot = Object.freeze({
    version: 1,
    scannedAt: now,
    authorizedRoots: Object.freeze(authorizedRoots),
    entriesByPath: Object.freeze(nextEntriesByPath),
    pendingObservations: Object.freeze(nextPendingObservations),
    items: Object.freeze(items),
    rootStatus: Object.freeze(rootStatus)
  });

  return {
    snapshot,
    diff: Object.freeze({
      added: Object.freeze(added),
      removed: Object.freeze(removed),
      updated: Object.freeze(updated),
      pendingDownload: Object.freeze(pendingDownload),
      skippedUnchanged: Object.freeze(skippedUnchanged),
      renamedOrMovedCandidates: Object.freeze(renamedOrMovedCandidates),
      rejectedOutsideRoot: Object.freeze(rejectedOutsideRoot)
    }),
    frozenQueue,
    nextQueueCandidates: Object.freeze(nextQueueCandidates),
    metrics: Object.freeze({
      authorizedRootCount: authorizedRoots.length,
      discoveredCount: items.length,
      probedCount,
      skippedUnchangedCount: skippedUnchanged.length,
      pendingDownloadCount: pendingDownload.length,
      addedCount: added.length,
      updatedCount: updated.length,
      removedCount: removed.length,
      rejectedOutsideRootCount: rejectedOutsideRoot.length
    })
  };
}
