import {
  transformCatalogRecords,
  HISTORY_STATUS,
  IDENTITY_STATUS,
  QUARANTINE_REASON
} from './catalog-snapshot-provider.mjs';
import {
  buildPlaybackQueue,
  QUEUE_MODE
} from '../queue/playback-queue-policy.mjs';

export { QUEUE_MODE, HISTORY_STATUS, IDENTITY_STATUS, QUARANTINE_REASON };

/**
 * Strictly validate an externally injected preference boolean.
 * Only true, false, undefined, and null are accepted.
 * Rejects loose/coercible values such as 0, "0", "false", 1, etc.
 */
export function parseStrictPreferenceBoolean(val) {
  if (val === true) return { valid: true, value: true };
  if (val === false) return { valid: true, value: false };
  if (val === undefined || val === null) return { valid: true, value: false, absent: true };

  let repr;
  try {
    repr = JSON.stringify(val);
  } catch {
    repr = String(val);
  }

  return {
    valid: false,
    error: `INVALID_PREFERENCE_TYPE: expected strict boolean, got ${typeof val} (${repr})`
  };
}

/**
 * Match a file path against externally injected rootAvailability using
 * longest component-boundary basePath match.
 * Returns null if no configured root matches.
 */
function resolveRootIdForPath(rawPath, rootAvailability) {
  if (typeof rawPath !== 'string' || rawPath.trim() === '') return null;

  let normPath = rawPath.replace(/\\/g, '/').trim();
  if (normPath.includes('?')) {
    normPath = normPath.split('?')[0];
  }
  const normLower = normPath.toLowerCase();

  let bestRootId = null;
  let bestLen = -1;
  const entries = Object.entries(rootAvailability || {}).sort(([a], [b]) => a.localeCompare(b));

  for (const [rootId, info] of entries) {
    if (!info || typeof info.basePath !== 'string') continue;
    const base = info.basePath.replace(/\\/g, '/').trim().replace(/\/+$/, '').toLowerCase();
    if (!base) continue;
    if (normLower.startsWith(base + '/') && base.length > bestLen) {
      bestLen = base.length;
      bestRootId = rootId;
    }
  }

  return bestRootId;
}

/**
 * Pure Offline Mapper:
 * Stash GraphQL Response -> Scene.files[] expansion -> Observation[] ->
 * transformCatalogRecords -> buildPlaybackQueue.
 *
 * Zero network, DB, or filesystem I/O.
 */
export function mapStashGraphQLResponse(gqlPayload, options = {}) {
  const graphqlErrors = Array.isArray(gqlPayload?.errors) ? gqlPayload.errors : [];

  // Fail closed when instanceId namespace is missing, empty, or non-string.
  if (!options || typeof options.instanceId !== 'string' || options.instanceId.trim() === '') {
    const quarantinedItems = Object.freeze([{
      assetId: 'stash-missing-instance-namespace',
      reason: QUARANTINE_REASON.AMBIGUOUS_IDENTITY,
      code: 'MISSING_INSTANCE_NAMESPACE',
      details: 'MISSING_INSTANCE_NAMESPACE: options.instanceId must be a non-empty string'
    }]);

    return {
      ok: false,
      isCompleteSnapshot: false,
      snapshotCompletenessReason: graphqlErrors.length > 0 ? 'GRAPHQL_ERRORS' : 'MISSING_INSTANCE_NAMESPACE',
      graphqlErrors: Object.freeze([...graphqlErrors]),
      counts: {
        inputScenes: 0,
        declaredSceneCount: null,
        inputFileRefs: 0,
        expandedObservations: 0,
        preRejectedFileCount: 0,
        sceneErrorCount: 0,
        quarantinedGroups: 1,
        quarantinedObservations: 1,
        emittedItems: 0,
        uniqueAssets: 0
      },
      items: Object.freeze([]),
      quarantinedItems
    };
  }

  const instanceId = options.instanceId.trim();
  const rootAvailability = (options.rootAvailability && typeof options.rootAvailability === 'object')
    ? options.rootAvailability
    : {};
  const verifiedHistoryByAssetId = (options.verifiedHistoryByAssetId && typeof options.verifiedHistoryByAssetId === 'object')
    ? options.verifiedHistoryByAssetId
    : {};
  const verifiedPrefsByAssetId = (options.verifiedPrefsByAssetId && typeof options.verifiedPrefsByAssetId === 'object')
    ? options.verifiedPrefsByAssetId
    : {};
  const verifiedLogicalKeyByAssetId = (options.verifiedLogicalKeyByAssetId && typeof options.verifiedLogicalKeyByAssetId === 'object')
    ? options.verifiedLogicalKeyByAssetId
    : {};

  const dataRoot = (gqlPayload && typeof gqlPayload === 'object' && 'data' in gqlPayload)
    ? gqlPayload.data
    : gqlPayload;
  const declaredCount = dataRoot?.findScenes?.count;
  const validCount = Number.isSafeInteger(declaredCount) && declaredCount >= 0;
  const scenes = dataRoot?.findScenes?.scenes;

  if (!Array.isArray(scenes)) {
    const quarantinedItems = Object.freeze([{
      assetId: `stash:${instanceId}:invalid-response`,
      reason: QUARANTINE_REASON.INVALID_ATTRIBUTES,
      details: graphqlErrors.length > 0
        ? 'GraphQL errors and missing findScenes.scenes'
        : 'Missing findScenes.scenes array'
    }]);

    return {
      ok: false,
      isCompleteSnapshot: false,
      snapshotCompletenessReason: graphqlErrors.length > 0 ? 'GRAPHQL_ERRORS' : 'MISSING_FIND_SCENES_ARRAY',
      graphqlErrors: Object.freeze([...graphqlErrors]),
      counts: {
        inputScenes: 0,
        declaredSceneCount: validCount ? declaredCount : null,
        inputFileRefs: 0,
        expandedObservations: 0,
        preRejectedFileCount: 0,
        sceneErrorCount: 0,
        quarantinedGroups: 1,
        quarantinedObservations: 1,
        emittedItems: 0,
        uniqueAssets: 0
      },
      items: Object.freeze([]),
      quarantinedItems
    };
  }

  let inputFileRefs = 0;
  let sceneErrorCount = 0;
  let preRejectedFileCount = 0;
  const rawObservations = [];
  const preQuarantined = [];

  for (let sIdx = 0; sIdx < scenes.length; sIdx++) {
    const scene = scenes[sIdx];
    if (!scene || typeof scene !== 'object') {
      sceneErrorCount++;
      preQuarantined.push({
        assetId: `stash:${instanceId}:invalid-scene-${sIdx}`,
        reason: QUARANTINE_REASON.INVALID_ATTRIBUTES,
        details: 'Scene entry is null or not an object'
      });
      continue;
    }

    const files = scene.files;
    if (!Array.isArray(files)) {
      sceneErrorCount++;
      preQuarantined.push({
        assetId: `stash:${instanceId}:scene-missing-files-${scene.id ?? sIdx}`,
        reason: QUARANTINE_REASON.INVALID_ATTRIBUTES,
        details: 'Scene.files is missing or not an array'
      });
      continue;
    }

    for (let fIdx = 0; fIdx < files.length; fIdx++) {
      inputFileRefs++;
      const file = files[fIdx];
      if (!file || typeof file !== 'object') {
        preRejectedFileCount++;
        preQuarantined.push({
          assetId: `stash:${instanceId}:invalid-file-${sIdx}-${fIdx}`,
          reason: QUARANTINE_REASON.INVALID_ATTRIBUTES,
          details: 'VideoFile entry is null or not an object'
        });
        continue;
      }

      // Scene.id MUST NOT be assetId; VideoFile.id is instance-scoped temporary ID.
      const rawFileId = (typeof file.id === 'string' || (typeof file.id === 'number' && Number.isFinite(file.id)))
        ? String(file.id).trim()
        : '';
      if (!rawFileId) {
        preRejectedFileCount++;
        preQuarantined.push({
          assetId: `stash:${instanceId}:missing-file-id-${sIdx}-${fIdx}`,
          reason: QUARANTINE_REASON.AMBIGUOUS_IDENTITY,
          details: 'VideoFile.id is missing or empty'
        });
        continue;
      }
      const assetId = `stash:${instanceId}:file:${rawFileId}`;

      // Validate file.path, file.size (non-negative safe integer), file.duration (non-negative finite number).
      if (typeof file.path !== 'string' || file.path.trim() === '') {
        preRejectedFileCount++;
        preQuarantined.push({
          assetId,
          reason: QUARANTINE_REASON.INVALID_ATTRIBUTES,
          details: 'Missing or non-string VideoFile.path'
        });
        continue;
      }
      if (typeof file.size !== 'number' || !Number.isSafeInteger(file.size) || file.size < 0) {
        preRejectedFileCount++;
        preQuarantined.push({
          assetId,
          reason: QUARANTINE_REASON.INVALID_ATTRIBUTES,
          details: 'Invalid VideoFile.size: must be a non-negative safe integer'
        });
        continue;
      }
      if (typeof file.duration !== 'number' || !Number.isFinite(file.duration) || file.duration < 0) {
        preRejectedFileCount++;
        preQuarantined.push({
          assetId,
          reason: QUARANTINE_REASON.INVALID_ATTRIBUTES,
          details: 'Invalid VideoFile.duration: must be a non-negative finite number'
        });
        continue;
      }

      // Match rootAvailability; unknown roots map to __unlisted_root__ (never online).
      const matchedRootId = resolveRootIdForPath(file.path, rootAvailability);
      const rootId = matchedRootId || '__unlisted_root__';

      // Never inherit preferences from Stash tags, rating100, or custom_fields.
      const extPrefs = Object.prototype.hasOwnProperty.call(verifiedPrefsByAssetId, assetId)
        ? (verifiedPrefsByAssetId[assetId] || {})
        : {};
      const favCheck = parseStrictPreferenceBoolean(extPrefs.isFavorite);
      const disCheck = parseStrictPreferenceBoolean(extPrefs.isDisliked);
      if (!favCheck.valid || !disCheck.valid) {
        preRejectedFileCount++;
        preQuarantined.push({
          assetId,
          reason: QUARANTINE_REASON.INVALID_ATTRIBUTES,
          details: favCheck.error || disCheck.error
        });
        continue;
      }

      // Ignore Scene.play_count / play_duration; require independent verified file-level history.
      const extHist = Object.prototype.hasOwnProperty.call(verifiedHistoryByAssetId, assetId)
        ? verifiedHistoryByAssetId[assetId]
        : null;
      const hasVerifiedAssetHistory = Boolean(
        extHist && typeof extHist === 'object' && extHist.hasVerifiedAssetHistory === true
      );

      // logicalMediaKey defaults to null (UNRESOLVED) unless explicitly provided via verifiedLogicalKeyByAssetId.
      const extLogical = Object.prototype.hasOwnProperty.call(verifiedLogicalKeyByAssetId, assetId)
        ? verifiedLogicalKeyByAssetId[assetId]
        : null;
      const rawLogicalKey = typeof extLogical === 'string'
        ? extLogical
        : (extLogical && typeof extLogical === 'object' && typeof extLogical.logicalMediaKey === 'string'
          ? extLogical.logicalMediaKey
          : '');
      const identityStatus = rawLogicalKey.trim() !== ''
        ? IDENTITY_STATUS.RESOLVED
        : IDENTITY_STATUS.UNRESOLVED;

      rawObservations.push({
        assetId,
        rootId,
        filePath: file.path,
        fileSize: file.size,
        durationSeconds: file.duration,
        identityStatus,
        logicalMediaKey: identityStatus === IDENTITY_STATUS.RESOLVED ? rawLogicalKey.trim() : null,
        hasVerifiedAssetHistory,
        historyStatus: hasVerifiedAssetHistory ? extHist.historyStatus : HISTORY_STATUS.UNKNOWN,
        effectivePlayCount: hasVerifiedAssetHistory ? extHist.effectivePlayCount : 0,
        totalWatchSeconds: hasVerifiedAssetHistory ? extHist.totalWatchSeconds : 0,
        lastPlayedAt: hasVerifiedAssetHistory ? extHist.lastPlayedAt : null,
        isFavorite: favCheck.value,
        isDisliked: disCheck.value
      });
    }
  }

  // Ensure deterministic output order regardless of input scene/file ordering.
  rawObservations.sort((a, b) =>
    a.assetId.localeCompare(b.assetId) ||
    a.rootId.localeCompare(b.rootId) ||
    a.filePath.localeCompare(b.filePath)
  );
  preQuarantined.sort((a, b) =>
    a.assetId.localeCompare(b.assetId) ||
    a.reason.localeCompare(b.reason) ||
    a.details.localeCompare(b.details)
  );

  // Delegate path containment, normalization, and conflict quarantine to catalog-snapshot-provider.
  const snapshot = transformCatalogRecords(rawObservations, rootAvailability);
  const allQuarantined = Object.freeze([...preQuarantined, ...snapshot.quarantinedItems]);
  const quarantinedGroups = snapshot.quarantinedItems.length;
  const quarantinedObservations = snapshot.quarantinedItems.reduce(
    (sum, q) => sum + ((Number.isInteger(q.candidateCount) && q.candidateCount > 0) ? q.candidateCount : 1),
    0
  );
  const emittedItems = snapshot.items.length;
  const uniqueAssets = new Set(snapshot.items.map(item => item.assetId)).size;
  const hasErrors = graphqlErrors.length > 0;
  const isCompleteSnapshot = !hasErrors && validCount && scenes.length === declaredCount && sceneErrorCount === 0;

  let snapshotCompletenessReason = 'COMPLETE';
  if (hasErrors) {
    snapshotCompletenessReason = 'GRAPHQL_ERRORS';
  } else if (!validCount) {
    snapshotCompletenessReason = 'MISSING_OR_INVALID_SCENE_COUNT';
  } else if (scenes.length < declaredCount) {
    snapshotCompletenessReason = 'INCOMPLETE_SCENE_PAGE';
  } else if (scenes.length > declaredCount) {
    snapshotCompletenessReason = 'SCENE_COUNT_MISMATCH';
  } else if (sceneErrorCount > 0) {
    snapshotCompletenessReason = 'SCENE_STRUCTURAL_ERRORS';
  }

  return {
    ok: !hasErrors,
    isCompleteSnapshot,
    snapshotCompletenessReason,
    graphqlErrors: Object.freeze([...graphqlErrors]),
    counts: {
      inputScenes: scenes.length,
      declaredSceneCount: validCount ? declaredCount : null,
      inputFileRefs,
      expandedObservations: rawObservations.length,
      preRejectedFileCount,
      sceneErrorCount,
      quarantinedGroups,
      quarantinedObservations,
      emittedItems,
      uniqueAssets
    },
    items: snapshot.items,
    quarantinedItems: allQuarantined
  };
}

/**
 * Build an immutable playback queue from a mapped Stash snapshot.
 */
export function buildQueueFromStashSnapshot(mappedResult, queueOptions = {}) {
  if (!mappedResult || !Array.isArray(mappedResult.items)) {
    throw new TypeError('mappedResult must be a valid mapped Stash snapshot with an items array');
  }
  if (mappedResult.ok !== true || mappedResult.isCompleteSnapshot !== true) {
    throw new Error('INCOMPLETE_STASH_SNAPSHOT: Cannot build playback queue from partial or failed GraphQL snapshot');
  }
  return buildPlaybackQueue(mappedResult.items, queueOptions);
}
