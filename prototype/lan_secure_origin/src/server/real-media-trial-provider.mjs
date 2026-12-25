import fs from 'node:fs';
import path from 'node:path';
import {
  ADAPTER_STATUS,
  IDENTITY_STATUS,
  transformCatalogRecords
} from '../catalog/catalog-snapshot-provider.mjs';
import { DEFAULT_PILOT_INSTANCE_ID } from './pilot-trial-catalog-provider.mjs';

export const DEFAULT_REAL_MEDIA_TRIAL_INSTANCE_ID = 'vreconder-real-media-trial';
export const REAL_MEDIA_TRIAL_CONFIG_FILENAME = 'real_media_trial_config.json';
export const DEFAULT_MAX_TRIAL_ITEMS = 25;
const DEFAULT_TRIAL_DURATION_SECONDS = 30.0;

export const REAL_MEDIA_REUSE_ASSESSMENT = Object.freeze({
  sharedCatalogContract: 'transformCatalogRecords (src/catalog/catalog-snapshot-provider.mjs)',
  mediaRootAndVideos:
    'Reuses /api/media-root + /api/videos (cert-helper.mjs getCachedVideos) root-scoping semantics without spawning a second media scanner.',
  playbackAdmission:
    'Reuses preflight-router.mjs checkPlaybackAdmission evidence keyed by file fingerprint/path; already-admitted files are never re-probed.',
  stashGraphqlContract:
    `createStashGraphQLReader remains ${ADAPTER_STATUS.HOLD_PENDING_SCHEMA_EVIDENCE} until pinned Stash schema evidence is established.`,
  queueAndHistoryIsolation:
    'Feeds PlaybackQueuePolicy + WatchHistoryLedger + PersistentWatchHistoryStore under isolated instanceId vreconder-real-media-trial, separate from vreconder-pilot-trial.'
});

function normalizePathSlashes(rawPath) {
  return String(rawPath || '').replace(/\\/g, '/').trim().replace(/\/+$/, '');
}

function normalizeRoots(roots) {
  if (!Array.isArray(roots)) return [];
  const seen = new Set();
  const normalized = [];
  for (let i = 0; i < roots.length; i++) {
    const entry = roots[i];
    if (!entry || typeof entry !== 'object') continue;
    const rawPath = typeof entry.path === 'string' ? entry.path.trim() : '';
    if (!rawPath) continue;
    const rootId = (typeof entry.rootId === 'string' && entry.rootId.trim() !== '') ? entry.rootId.trim() : `real-root-${i + 1}`;
    if (seen.has(rootId)) continue;
    seen.add(rootId);
    normalized.push({ rootId, path: normalizePathSlashes(rawPath), accessible: entry.accessible !== false });
  }
  return normalized;
}

function normalizeRestrictedFiles(restrictedFiles) {
  if (!Array.isArray(restrictedFiles)) return [];
  return restrictedFiles
    .map((item) => {
      if (typeof item === 'string') {
        const cleaned = normalizePathSlashes(item);
        return cleaned ? { path: cleaned } : null;
      }
      if (item && typeof item === 'object' && typeof item.path === 'string' && item.path.trim() !== '') {
        return { ...item, path: normalizePathSlashes(item.path) };
      }
      return null;
    })
    .filter(Boolean);
}

function normalizeMaxTrialItems(value) {
  return (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) ? value : DEFAULT_MAX_TRIAL_ITEMS;
}

export function normalizeRealMediaTrialConfig(raw = {}) {
  const cfg = (raw && typeof raw === 'object') ? raw : {};
  return {
    enabled: cfg.enabled === true,
    roots: normalizeRoots(cfg.roots),
    restrictedFiles: normalizeRestrictedFiles(cfg.restrictedFiles),
    maxTrialItems: normalizeMaxTrialItems(cfg.maxTrialItems)
  };
}

/** Persists real_media_trial_config.json with enabled: false by default. */
export function createRealMediaTrialStore({ storageDir } = {}) {
  if (typeof storageDir !== 'string' || storageDir.trim() === '') {
    throw new TypeError('createRealMediaTrialStore requires a non-empty storageDir');
  }
  const resolvedDir = path.resolve(storageDir);
  const configPath = path.join(resolvedDir, REAL_MEDIA_TRIAL_CONFIG_FILENAME);

  function readFromDisk() {
    if (!fs.existsSync(configPath)) return normalizeRealMediaTrialConfig({ enabled: false });
    return normalizeRealMediaTrialConfig(JSON.parse(fs.readFileSync(configPath, 'utf8')));
  }

  function writeToDisk(nextConfig) {
    fs.mkdirSync(resolvedDir, { recursive: true });
    const normalized = normalizeRealMediaTrialConfig(nextConfig);
    const tmpPath = `${configPath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(normalized, null, 2), 'utf8');
    fs.renameSync(tmpPath, configPath);
    return normalized;
  }

  let currentConfig = readFromDisk();

  return {
    configPath,
    getConfig: () => normalizeRealMediaTrialConfig(currentConfig),
    setConfig: (nextConfig) => {
      currentConfig = writeToDisk(nextConfig);
      return normalizeRealMediaTrialConfig(currentConfig);
    },
    updateConfig: (patch = {}) => {
      currentConfig = writeToDisk({ ...currentConfig, ...(patch && typeof patch === 'object' ? patch : {}) });
      return normalizeRealMediaTrialConfig(currentConfig);
    },
    reload: () => {
      currentConfig = readFromDisk();
      return normalizeRealMediaTrialConfig(currentConfig);
    }
  };
}

function getAdmissionRecord(existingAdmissionsByPath, fullPath) {
  if (!existingAdmissionsByPath || !fullPath) return null;
  const norm = normalizePathSlashes(fullPath);
  const normLower = norm.toLowerCase();
  if (existingAdmissionsByPath instanceof Map) {
    return existingAdmissionsByPath.get(fullPath) || existingAdmissionsByPath.get(norm) || existingAdmissionsByPath.get(normLower) || null;
  }
  if (typeof existingAdmissionsByPath === 'object') {
    if (Object.prototype.hasOwnProperty.call(existingAdmissionsByPath, fullPath)) return existingAdmissionsByPath[fullPath];
    if (Object.prototype.hasOwnProperty.call(existingAdmissionsByPath, norm)) return existingAdmissionsByPath[norm];
    for (const [k, v] of Object.entries(existingAdmissionsByPath)) {
      if (normalizePathSlashes(k).toLowerCase() === normLower) return v;
    }
  }
  return null;
}

function hasValidAdmissionEvidence(record) {
  return Boolean(record && typeof record === 'object' && (record.allowed === true || record.alreadyAdmitted === true || record.admitted === true));
}

function resolveRootForPath(filePath, roots) {
  const normLower = normalizePathSlashes(filePath).toLowerCase();
  let best = null;
  for (const root of roots) {
    const baseLower = root.path.toLowerCase();
    if (baseLower && normLower.startsWith(`${baseLower}/`) && (!best || baseLower.length > best.path.length)) {
      best = root;
    }
  }
  return best;
}

function buildRootAvailability(roots) {
  const rootAvailability = {};
  for (const root of roots) {
    rootAvailability[root.rootId] = {
      rootId: root.rootId,
      basePath: root.path,
      accessible: root.accessible === true,
      status: root.accessible === true ? 'ONLINE' : 'OFFLINE'
    };
  }
  return rootAvailability;
}

function extractVerifiedStrongIdentity(entry) {
  if (entry && entry.identityStatus === IDENTITY_STATUS.RESOLVED && typeof entry.verifiedStrongIdentity === 'string' && entry.verifiedStrongIdentity.trim() !== '') {
    return { identityStatus: IDENTITY_STATUS.RESOLVED, logicalMediaKey: entry.verifiedStrongIdentity.trim() };
  }
  return { identityStatus: IDENTITY_STATUS.UNRESOLVED, logicalMediaKey: null };
}

/**
 * Explicitly enabled, read-only real-media trial provider.
 * Reuses existing admission/catalog contracts without scanning or touching real media.
 */
export function createRealMediaTrialProvider({
  config = {},
  existingAdmissionsByPath = null,
  readDirFn = null,
  probeFn = null,
  instanceId = DEFAULT_REAL_MEDIA_TRIAL_INSTANCE_ID
} = {}) {
  if (typeof instanceId !== 'string' || instanceId.trim() === '') {
    throw new TypeError('createRealMediaTrialProvider requires a non-empty instanceId');
  }
  const cleanInstanceId = instanceId.trim();
  if (cleanInstanceId === DEFAULT_PILOT_INSTANCE_ID) {
    throw new Error(`instanceId must be isolated from ${DEFAULT_PILOT_INSTANCE_ID}`);
  }

  const normalizedConfig = normalizeRealMediaTrialConfig(config);
  const rootAvailability = buildRootAvailability(normalizedConfig.roots);
  const diagnostics = {
    totalConfiguredRoots: normalizedConfig.roots.length,
    skippedReprobeCount: 0,
    limitedItemCount: 0,
    isolatedNamespace: cleanInstanceId
  };

  function collectCandidates() {
    if (!normalizedConfig.enabled) return [];
    const restricted = normalizedConfig.restrictedFiles;
    const restrictedSet = new Set(restricted.map((r) => r.path.toLowerCase()));
    const candidates = [];

    if (typeof readDirFn === 'function' && normalizedConfig.roots.length > 0) {
      for (const root of normalizedConfig.roots) {
        if (!root.accessible) continue;
        for (const item of (readDirFn(root.path, root) || [])) {
          const entry = typeof item === 'string' ? { path: item } : item;
          if (!entry || typeof entry.path !== 'string') continue;
          const rawPath = normalizePathSlashes(entry.path);
          const fullPath = rawPath.toLowerCase().startsWith(`${root.path.toLowerCase()}/`)
            ? rawPath : `${root.path}/${rawPath.replace(/^\.\//, '')}`;
          if (restrictedSet.size > 0 && !restrictedSet.has(fullPath.toLowerCase())) continue;
          candidates.push({ ...entry, path: fullPath, rootId: root.rootId });
        }
      }
    } else if (restricted.length > 0) {
      for (const item of restricted) {
        const matchedRoot = item.rootId
          ? normalizedConfig.roots.find((r) => r.rootId === item.rootId)
          : resolveRootForPath(item.path, normalizedConfig.roots);
        if (matchedRoot && !matchedRoot.accessible) continue;
        candidates.push({ ...item, rootId: matchedRoot ? matchedRoot.rootId : (item.rootId || '__unlisted_root__') });
      }
    }

    candidates.sort((a, b) => a.path.localeCompare(b.path));
    return candidates.slice(0, normalizedConfig.maxTrialItems);
  }

  function stashSnapshotProvider() {
    const limited = collectCandidates();
    let skippedReprobeCount = 0;

    const scenes = limited.map((entry, idx) => {
      const ordinal = idx + 1;
      const alreadyAdmitted = hasValidAdmissionEvidence(getAdmissionRecord(existingAdmissionsByPath, entry.path));
      if (alreadyAdmitted) skippedReprobeCount++;
      else if (typeof probeFn === 'function') probeFn(entry);

      const identity = extractVerifiedStrongIdentity(entry);
      const size = Number.isSafeInteger(entry.size) && entry.size >= 0 ? entry.size : 1024;
      const duration = (typeof entry.duration === 'number' && Number.isFinite(entry.duration) && entry.duration >= 0)
        ? entry.duration : DEFAULT_TRIAL_DURATION_SECONDS;
      const basename = path.posix.basename(entry.path);

      return {
        id: `real-trial-scene-${ordinal}`,
        title: path.posix.basename(basename, path.posix.extname(basename)),
        o_counter: 0,
        play_count: 0,
        play_duration: 0,
        last_played_at: null,
        files: [{
          id: `real-trial-file-${ordinal}`,
          path: entry.path,
          basename,
          size,
          duration,
          alreadyAdmitted,
          identityStatus: identity.identityStatus,
          logicalMediaKey: identity.logicalMediaKey,
          fingerprints: Array.isArray(entry.fingerprints) ? entry.fingerprints : []
        }]
      };
    });

    diagnostics.skippedReprobeCount = skippedReprobeCount;
    diagnostics.limitedItemCount = scenes.length;
    return { data: { findScenes: { count: scenes.length, scenes } } };
  }

  function getCatalogSnapshot() {
    const payload = stashSnapshotProvider();
    const observations = payload.data.findScenes.scenes.map((scene) => {
      const file = scene.files[0];
      const matchedRoot = resolveRootForPath(file.path, normalizedConfig.roots);
      return {
        assetId: `stash:${cleanInstanceId}:file:${file.id}`,
        rootId: matchedRoot ? matchedRoot.rootId : '__unlisted_root__',
        filePath: file.path,
        fileSize: file.size,
        durationSeconds: file.duration,
        identityStatus: file.identityStatus,
        logicalMediaKey: file.logicalMediaKey,
        hasVerifiedAssetHistory: false
      };
    });
    return transformCatalogRecords(observations, rootAvailability);
  }

  return { stashSnapshotProvider, getCatalogSnapshot, rootAvailability, instanceId: cleanInstanceId, diagnostics };
}
