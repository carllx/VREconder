/**
 * Read-Only Automated Library Classification & Dry-Run Batch Planner.
 *
 * Reuses:
 * - media_health_facts_cache.json (incremental stat check: size + mtimeMs)
 * - evaluateMediaFacts (src/preflight/intake-preflight.mjs)
 * - findRepairCandidate (src/normalization/repair-rules.mjs)
 * - DeviceProbeCache (src/preflight/device-probe-cache.mjs)
 * - BatchNormalizationRunner (src/normalization/batch-runner.mjs)
 *
 * Strictly read-only: never modifies media, never re-runs ffprobe on
 * unchanged files, and emits sanitized manifests with NO titles, paths, or IPs.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { evaluateMediaFacts, IntakeClassification } from '../preflight/intake-preflight.mjs';
import { DeviceProbeCache, POLICY_VERSION } from '../preflight/device-probe-cache.mjs';
import { findRepairCandidate } from './repair-rules.mjs';
import { isDerivativeFile } from './classification.mjs';
import { getDiskFreeSpace } from './inventory-scanner.mjs';
import { BatchNormalizationRunner, BatchStatus } from './batch-runner.mjs';

export const AuditCategory = {
  NO_REPAIR_NEEDED: 'NO_REPAIR_NEEDED',
  NEEDS_REPAIR_CERTIFIED_8BIT: 'NEEDS_REPAIR_CERTIFIED_8BIT',
  NEEDS_DEVICE_PROBE_10BIT: 'NEEDS_DEVICE_PROBE_10BIT',
  BLOCKED_COMPLEX_TOPOLOGY: 'BLOCKED_COMPLEX_TOPOLOGY',
  NEEDS_BUCKET_CERTIFICATION: 'NEEDS_BUCKET_CERTIFICATION',
  NEEDS_DEVICE_PROBE_HISTORICAL_INCOMPLETE: 'NEEDS_DEVICE_PROBE_HISTORICAL_INCOMPLETE',
  CACHE_MISS_OR_DRIFT: 'CACHE_MISS_OR_DRIFT'
};

export const VIDEO_EXTENSIONS = new Set([
  '.mp4', '.mkv', '.webm', '.mov', '.avi', '.m4v', '.ts', '.wmv',
  '.flv', '.mpg', '.mpeg', '.mts', '.m2ts', '.3gp', '.ogv'
]);

const DEFAULT_THROUGHPUT_BYTES_PER_SEC = 250 * 1024 * 1024; // conservative 250 MB/s stream-copy
const DEFAULT_PER_FILE_OVERHEAD_SEC = 2;

export function computeFingerprintId(canonicalPath, sizeBytes, mtimeMs) {
  return crypto
    .createHash('sha256')
    .update(`${canonicalPath}|${sizeBytes}|${Math.floor(mtimeMs)}`)
    .digest('hex')
    .substring(0, 16);
}

function formatGiB(bytes) {
  return Number((bytes / (1024 * 1024 * 1024)).toFixed(2));
}

function formatMiB(bytes) {
  return Number((bytes / (1024 * 1024)).toFixed(2));
}

function getProbeEvidence(probeCache, fingerprintId, clientFamily = 'safari-ios') {
  if (!probeCache || !fingerprintId) return { hasL1Pass: false, hasL2Pass: false, hasFail: false };
  const cached = probeCache.get(fingerprintId, clientFamily, POLICY_VERSION);
  const r = cached?.result;
  if (!r) return { hasL1Pass: false, hasL2Pass: false, hasFail: false };
  const hasL1Pass = r.l1Verdict === 'L1_PASS' ||
    (r.videoWidth > 0 && r.videoHeight > 0 && ((r.rvfcFrameCount || 0) > 0 || (r.rVFC || 0) > 0));
  const hasL2Pass = r.l2Verdict === 'L2_PASS' ||
    (Number(r.sustainedPlaySec) > 0 && r.seekRecovered === true);
  const hasFail = r.l1Verdict === 'L1_FAIL' || r.l2Verdict === 'L2_FAIL' ||
    r.verdict === 'FAIL' || r.canPlay === false || Boolean(r.failureCategory);
  return { hasL1Pass, hasL2Pass, hasFail };
}

function buildEnvelopeKey(facts) {
  const v = facts?.video || {};
  return [
    `${v.width || 0}x${v.height || 0}`,
    v.profile || 'unknown',
    `L${v.level ?? 'unknown'}`,
    `${v.bitDepth ?? 'unknown'}bit`,
    `rFps=${v.rFps || 'missing'}`,
    `avgFps=${v.avgFps || 'missing'}`,
    facts?.moovLocation || 'unknown'
  ].join('|');
}

function buildComplexTopologyKey(facts) {
  const v = facts?.video || {};
  const other = Array.isArray(facts?.otherStreams)
    ? facts.otherStreams.map(s => s.codecName || s.codecType || 'other').join('+')
    : 'none';
  if (facts?.audioCount === 0) return 'no-audio';
  if (facts?.chapterCount > 0 && other.includes('bin_data')) return 'chapters+bin_data';
  if (facts?.chapterCount > 0) return 'chapters';
  if (other !== 'none' && other !== '') return `extra-stream:${other}`;
  if ((facts?.subtitleCount || 0) > 0) return 'subtitles';
  return `topology:v=${facts?.videoCount ?? 0},a=${facts?.audioCount ?? 0},tag=${v.codecTag || 'none'}`;
}

/**
 * Pure single-asset classifier producing one of the closed AuditCategory buckets.
 */
export function classifyAuditAsset({ filePath, facts, hasPassVideo = false, ext }) {
  const resolvedExt = (ext || path.extname(filePath || '') || '.mp4').toLowerCase();
  const decision = evaluateMediaFacts(facts, filePath || `asset${resolvedExt}`, { ext: resolvedExt });
  const repairRule = findRepairCandidate(facts, resolvedExt);
  const v = facts?.video || {};
  const isMain10 = v.profile === 'Main 10' || v.bitDepth === 10;

  if (decision.classification === IntakeClassification.READY_DIRECT) {
    return { category: AuditCategory.NO_REPAIR_NEEDED, subType: 'STATIC_DIRECT', policy: decision.matchedPolicy || null, bucketId: decision.matchedEnvelopeId || null, note: 'Compatible for direct playback under static/certified policy' };
  }
  if (hasPassVideo) {
    return { category: AuditCategory.NO_REPAIR_NEEDED, subType: 'BRIDGED_PASS_VIDEO', policy: 'cached-device-probe-positive', bucketId: decision.matchedEnvelopeId || null, note: 'Verified positive video playback via cached device probe' };
  }
  if (repairRule && repairRule.status === 'CERTIFIED_FOR_TESTED_ENVELOPE') {
    return { category: AuditCategory.NEEDS_REPAIR_CERTIFIED_8BIT, subType: 'CERTIFIED_8BIT_STREAMCOPY', ruleId: repairRule.ruleId, bucketId: repairRule.matchedBucket?.bucketId || decision.matchedEnvelopeId || 'UNKNOWN_BUCKET', note: 'Container tag remux candidate (stream-copy compatible; media payload unchanged)' };
  }
  if (decision.classification === IntakeClassification.NORMALIZATION_CANDIDATE_CERTIFIED && isMain10) {
    return { category: AuditCategory.NEEDS_DEVICE_PROBE_10BIT, subType: 'MAIN10_PREFLIGHT_ENVELOPE', envelopeKey: buildEnvelopeKey(facts), bucketId: decision.matchedEnvelopeId || null, note: 'Main 10 candidate matching preflight envelope; pending repair-rule promotion' };
  }
  if (decision.classification === IntakeClassification.NEEDS_BUCKET_CERTIFICATION) {
    return { category: AuditCategory.NEEDS_BUCKET_CERTIFICATION, subType: 'UNCERTIFIED_8BIT_HEV1', envelopeKey: buildEnvelopeKey(facts), bucketId: null, note: 'Uncertified 8-bit hev1 envelope requiring bucket certification' };
  }
  if (decision.classification === IntakeClassification.UNSUPPORTED_UNKNOWN_FIX) {
    return { category: AuditCategory.BLOCKED_COMPLEX_TOPOLOGY, subType: buildComplexTopologyKey(facts), bucketId: null, note: 'Complex stream topology excluded from standard stream-copy batch' };
  }
  if (decision.classification === IntakeClassification.NEEDS_DEVICE_PROBE) {
    return { category: AuditCategory.NEEDS_DEVICE_PROBE_HISTORICAL_INCOMPLETE, subType: isMain10 ? 'MAIN10_UNCERTIFIED_ENVELOPE' : 'INCOMPLETE_OR_UNCERTIFIED_FACTS', envelopeKey: buildEnvelopeKey(facts), bucketId: null, note: 'Requires target device probe before admission or repair authorization' };
  }
  return { category: AuditCategory.NEEDS_DEVICE_PROBE_HISTORICAL_INCOMPLETE, subType: decision.classification || 'UNCLASSIFIED', envelopeKey: buildEnvelopeKey(facts), bucketId: null, note: 'Fail-closed routing for uncertified media' };
}

export function scanDirectoryRecursive(rootDir, { readdirFn = fs.readdirSync } = {}) {
  const videoFiles = [];
  const meta = {
    subdirectories: 0, maxDepth: 0, totalFiles: 0, filesInSubdirs: 0,
    videoFilesCount: 0, nonVideoCount: 0, hiddenFiles: 0, symlinks: 0,
    readErrors: [], allExtensionCounts: {}, videoExtensionCounts: {},
    nonVideoExtensionCounts: {}, hiddenExtensionCounts: {}
  };
  if (!rootDir || !fs.existsSync(rootDir)) return { videoFiles, meta };

  const inc = (obj, k) => { obj[k] = (obj[k] || 0) + 1; };
  function walk(dir, depth, parentHidden) {
    let entries;
    try {
      entries = readdirFn(dir, { withFileTypes: true });
    } catch (err) {
      meta.readErrors.push({ depth, code: err?.code || 'READ_ERROR' });
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      const isHidden = parentHidden || ent.name.startsWith('.');
      if (ent.isSymbolicLink?.()) meta.symlinks++;
      if (ent.isDirectory()) {
        meta.subdirectories++;
        if (depth + 1 > meta.maxDepth) meta.maxDepth = depth + 1;
        walk(full, depth + 1, isHidden);
      } else if (ent.isFile()) {
        const ext = path.extname(ent.name).toLowerCase() || '<none>';
        meta.totalFiles++;
        if (depth > 0) meta.filesInSubdirs++;
        if (isHidden) { meta.hiddenFiles++; inc(meta.hiddenExtensionCounts, ext); }
        inc(meta.allExtensionCounts, ext);
        if (VIDEO_EXTENSIONS.has(ext)) {
          meta.videoFilesCount++;
          inc(meta.videoExtensionCounts, ext);
          videoFiles.push(full);
        } else {
          meta.nonVideoCount++;
          inc(meta.nonVideoExtensionCounts, ext);
        }
      }
    }
  }
  walk(rootDir, 0, false);
  videoFiles.sort();
  return { videoFiles, meta };
}

function indexFactsCacheByPath(factsCache, rootDir) {
  const byPath = new Map();
  const rootNorm = rootDir ? path.normalize(path.resolve(rootDir)).toLowerCase() : null;
  const rootPrefix = rootNorm ? (rootNorm.endsWith(path.sep) ? rootNorm : rootNorm + path.sep) : null;
  let cacheTotalEntries = 0;
  let cacheOtherRootsCount = 0;
  let cacheWithoutPathCount = 0;
  for (const [fpId, entry] of Object.entries(factsCache || {})) {
    cacheTotalEntries++;
    const cp = entry?.fingerprint?.canonicalPath;
    if (!cp) { cacheWithoutPathCount++; continue; }
    const norm = path.normalize(path.resolve(cp)).toLowerCase();
    if (rootPrefix && !norm.startsWith(rootPrefix)) { cacheOtherRootsCount++; continue; }
    byPath.set(norm, { fpId, entry });
  }
  return { byPath, cacheTotalEntries, cacheOtherRootsCount, cacheWithoutPathCount };
}

/**
 * Builds a strictly sanitized read-only execution manifest summary for the
 * certified 8-bit stream-copy batch. Never includes paths, titles, or IPs.
 */
export function buildSanitizedExecutionManifest(certifiedItems, options = {}) {
  const throughput = options.throughputBytesPerSec || DEFAULT_THROUGHPUT_BYTES_PER_SEC;
  const overheadSec = options.perFileOverheadSec ?? DEFAULT_PER_FILE_OVERHEAD_SEC;
  const targetFreeBytes = options.targetFreeBytes ?? -1;
  const backupFreeBytes = options.backupFreeBytes ?? -1;
  const backupDriveLabel = options.backupDriveLabel || 'E:';

  const bucketCounts = {};
  let totalBytes = 0;
  let largestFileBytes = 0;
  let totalEstimatedRuntimeSec = 0;

  const entries = certifiedItems
    .slice()
    .sort((a, b) => a.fingerprintId.localeCompare(b.fingerprintId))
    .map((item) => {
      const sizeBytes = item.sizeBytes || 0;
      const peakTempBytes = Math.ceil(sizeBytes * 1.2);
      const estimatedRuntimeSec = Math.max(1, Math.ceil(sizeBytes / throughput + overheadSec));
      totalBytes += sizeBytes;
      if (sizeBytes > largestFileBytes) largestFileBytes = sizeBytes;
      totalEstimatedRuntimeSec += estimatedRuntimeSec;
      bucketCounts[item.bucketId] = (bucketCounts[item.bucketId] || 0) + 1;

      return {
        fingerprintId: item.fingerprintId,
        bucketId: item.bucketId,
        ruleId: item.ruleId,
        sizeBytes,
        sizeMiB: formatMiB(sizeBytes),
        peakTempBytes,
        estimatedRuntimeSec
      };
    });

  const peakTempRequiredBytes = Math.ceil(largestFileBytes * 1.2);
  const crossDriveBackupRequiredBytes = totalBytes;
  const crossDrivePeakRequiredBytes = totalBytes + peakTempRequiredBytes;

  return {
    mode: 'READ_ONLY_DRY_RUN',
    executionAuthorized: false,
    compatibilityLabel: 'COMPATIBILITY_REMUX_CANDIDATE',
    totalCandidates: entries.length,
    totalBytes,
    totalGiB: formatGiB(totalBytes),
    largestFileBytes,
    largestFileGiB: formatGiB(largestFileBytes),
    peakTemp1_2xBytes: peakTempRequiredBytes,
    peakTemp1_2xGiB: formatGiB(peakTempRequiredBytes),
    targetFreeBytes,
    targetFreeGiB: targetFreeBytes >= 0 ? formatGiB(targetFreeBytes) : null,
    targetSpaceSufficient: targetFreeBytes >= 0 ? targetFreeBytes >= peakTempRequiredBytes : null,
    backupDrive: backupDriveLabel,
    crossDriveBackupRequiredBytes,
    crossDriveBackupRequiredGiB: formatGiB(crossDriveBackupRequiredBytes),
    crossDriveBackupPlusPeakBytes: crossDrivePeakRequiredBytes,
    crossDriveBackupPlusPeakGiB: formatGiB(crossDrivePeakRequiredBytes),
    backupFreeBytes,
    backupFreeGiB: backupFreeBytes >= 0 ? formatGiB(backupFreeBytes) : null,
    backupSpaceSufficient: backupFreeBytes >= 0 ? backupFreeBytes >= crossDriveBackupRequiredBytes : null,
    estimatedRuntimeSec: totalEstimatedRuntimeSec,
    estimatedRuntimeMin: Number((totalEstimatedRuntimeSec / 60).toFixed(1)),
    bucketBreakdown: bucketCounts,
    rollbackReadiness: {
      journalRequired: true,
      keepBackupRequired: true,
      crossDriveBackupRequired: true,
      concurrency: 1,
      atomicSwapVerification: true,
      dryRunPlannerModule: 'BatchNormalizationRunner',
      dryRunStatus: BatchStatus.IDLE
    },
    entries
  };
}

/**
 * Verifies closed-accounting invariants on an audit summary.
 */
export function verifyClosedAccounting(summary) {
  const c = summary.counts;
  const bucketSum =
    c.NO_REPAIR_NEEDED +
    c.NEEDS_REPAIR_CERTIFIED_8BIT +
    c.NEEDS_DEVICE_PROBE_10BIT +
    c.BLOCKED_COMPLEX_TOPOLOGY +
    c.NEEDS_BUCKET_CERTIFICATION +
    c.NEEDS_DEVICE_PROBE_HISTORICAL_INCOMPLETE +
    (c.CACHE_MISS_OR_DRIFT || 0);
  const subSum =
    summary.noRepairBreakdown.staticDirect + summary.noRepairBreakdown.bridgedPassVideo;
  return {
    ok: bucketSum === summary.uniqueLogicalCount && subSum === c.NO_REPAIR_NEEDED,
    bucketSum,
    uniqueLogicalCount: summary.uniqueLogicalCount,
    noRepairSubSum: subSum,
    noRepairTotal: c.NO_REPAIR_NEEDED
  };
}

/**
 * Runs an incremental, read-only audit using live stat checks against cached facts.
 * Does NOT call ffprobe on unchanged files and does NOT mutate any files.
 */
export function runLibraryAutoAudit(options = {}) {
  const {
    rootDir,
    files: injectedFiles,
    factsCache = null,
    factsCachePath = null,
    probeCache = null,
    deviceProbeCachePath = null,
    backupDir = null,
    clientFamily = 'safari-ios',
    statFn = fs.statSync,
    readdirFn = fs.readdirSync,
    getFreeSpaceFn = getDiskFreeSpace
  } = options;

  const loadedFacts = factsCache || (factsCachePath && fs.existsSync(factsCachePath)
    ? JSON.parse(fs.readFileSync(factsCachePath, 'utf8'))
    : {});
  const loadedProbeCache = probeCache || (deviceProbeCachePath && fs.existsSync(deviceProbeCachePath)
    ? new DeviceProbeCache(deviceProbeCachePath)
    : null);

  const { byPath, cacheTotalEntries, cacheOtherRootsCount, cacheWithoutPathCount } = indexFactsCacheByPath(loadedFacts, rootDir);
  const scanned = Array.isArray(injectedFiles)
    ? { videoFiles: injectedFiles, meta: null }
    : scanDirectoryRecursive(rootDir, { readdirFn });
  const allFiles = scanned.videoFiles;
  const inc = (obj, k) => { obj[k] = (obj[k] || 0) + 1; };

  const counts = {
    NO_REPAIR_NEEDED: 0,
    NEEDS_REPAIR_CERTIFIED_8BIT: 0,
    NEEDS_DEVICE_PROBE_10BIT: 0,
    BLOCKED_COMPLEX_TOPOLOGY: 0,
    NEEDS_BUCKET_CERTIFICATION: 0,
    NEEDS_DEVICE_PROBE_HISTORICAL_INCOMPLETE: 0,
    CACHE_MISS_OR_DRIFT: 0
  };
  const noRepairBreakdown = { staticDirect: 0, bridgedPassVideo: 0 };
  const main10Envelopes = {};
  const complexTopologyBreakdown = {};
  const bucketCertEnvelopes = {};
  const historicalIncompleteBreakdown = {};
  const certifiedItems = [];
  const diskOnlyByExt = {};
  const seenFingerprints = new Set();
  const seenDiskPaths = new Set();
  let derivativesExcluded = 0;
  let duplicateFingerprints = 0;
  let cacheHits = 0;
  let cacheMisses = 0;
  let driftCount = 0;
  let statErrors = 0;
  let l1Passed = 0;
  let l2Passed = 0;
  let probeFailed = 0;
  let unknownPlayback = 0;

  for (const item of allFiles) {
    const filePath = typeof item === 'string' ? item : item.filePath;
    const ext = path.extname(filePath).toLowerCase() || '<none>';
    if (isDerivativeFile(filePath)) {
      derivativesExcluded++;
      continue;
    }

    const canonicalPath = path.normalize(path.resolve(filePath));
    seenDiskPaths.add(canonicalPath.toLowerCase());
    let stat;
    try {
      stat = typeof item === 'object' && item.stat ? item.stat : statFn(filePath);
    } catch {
      statErrors++;
      unknownPlayback++;
      continue;
    }
    const mtimeMs = Math.floor(stat.mtimeMs);
    const fingerprintId = computeFingerprintId(canonicalPath, stat.size, mtimeMs);

    if (seenFingerprints.has(fingerprintId)) {
      duplicateFingerprints++;
      continue;
    }
    seenFingerprints.add(fingerprintId);

    let facts = loadedFacts[fingerprintId] || null;
    if (facts) {
      cacheHits++;
    } else {
      const pathHit = byPath.get(canonicalPath.toLowerCase());
      if (pathHit?.entry?.fingerprint) {
        const cf = pathHit.entry.fingerprint;
        if (cf.sizeBytes === stat.size && Math.floor(cf.mtimeMs) === mtimeMs) {
          facts = pathHit.entry;
          cacheHits++;
        } else {
          driftCount++;
          counts.CACHE_MISS_OR_DRIFT++;
          unknownPlayback++;
          continue;
        }
      } else {
        cacheMisses++;
        inc(diskOnlyByExt, ext);
        counts.CACHE_MISS_OR_DRIFT++;
        unknownPlayback++;
        continue;
      }
    }

    const ev = getProbeEvidence(loadedProbeCache, fingerprintId, clientFamily);
    if (ev.hasL1Pass) l1Passed++;
    if (ev.hasL2Pass) l2Passed++;
    if (ev.hasFail) probeFailed++;

    const classified = classifyAuditAsset({
      filePath,
      facts,
      hasPassVideo: ev.hasL1Pass,
      ext
    });

    counts[classified.category]++;
    if (classified.category === AuditCategory.NO_REPAIR_NEEDED) {
      if (classified.subType === 'STATIC_DIRECT') noRepairBreakdown.staticDirect++;
      else noRepairBreakdown.bridgedPassVideo++;
    } else if (!ev.hasL1Pass && !ev.hasL2Pass && !ev.hasFail) {
      unknownPlayback++;
    }
    if (classified.category === AuditCategory.NEEDS_REPAIR_CERTIFIED_8BIT) {
      certifiedItems.push({
        fingerprintId,
        bucketId: classified.bucketId,
        ruleId: classified.ruleId,
        sizeBytes: stat.size
      });
    } else if (classified.category === AuditCategory.NEEDS_DEVICE_PROBE_10BIT) {
      main10Envelopes[classified.envelopeKey] = (main10Envelopes[classified.envelopeKey] || 0) + 1;
    } else if (classified.category === AuditCategory.BLOCKED_COMPLEX_TOPOLOGY) {
      complexTopologyBreakdown[classified.subType] = (complexTopologyBreakdown[classified.subType] || 0) + 1;
    } else if (classified.category === AuditCategory.NEEDS_BUCKET_CERTIFICATION) {
      bucketCertEnvelopes[classified.envelopeKey] = (bucketCertEnvelopes[classified.envelopeKey] || 0) + 1;
    } else if (classified.category === AuditCategory.NEEDS_DEVICE_PROBE_HISTORICAL_INCOMPLETE) {
      historicalIncompleteBreakdown[classified.subType] = (historicalIncompleteBreakdown[classified.subType] || 0) + 1;
    }
  }

  let cacheOnly = 0;
  let cacheOnlyDerivatives = 0;
  const cacheOnlyByExt = {};
  for (const [normPath, { entry }] of byPath.entries()) {
    if (!seenDiskPaths.has(normPath)) {
      cacheOnly++;
      const cp = entry?.fingerprint?.canonicalPath || normPath;
      if (isDerivativeFile(cp)) cacheOnlyDerivatives++;
      inc(cacheOnlyByExt, path.extname(cp).toLowerCase() || '<none>');
    }
  }

  const uniqueLogicalCount = seenFingerprints.size;
  const targetFreeBytes = rootDir && fs.existsSync(rootDir) ? getFreeSpaceFn(rootDir) : -1;
  const backupRoot = backupDir || null;
  const backupDriveLabel = backupRoot ? path.parse(path.resolve(backupRoot)).root : 'E:\\';
  const backupFreeBytes = backupDriveLabel && fs.existsSync(backupDriveLabel)
    ? getFreeSpaceFn(backupDriveLabel)
    : -1;
  const classifiedCount = uniqueLogicalCount - counts.CACHE_MISS_OR_DRIFT;

  const summary = {
    generatedAt: new Date().toISOString(),
    readOnly: true,
    totalDiscoveredFiles: allFiles.length,
    derivativesExcluded,
    duplicateFingerprints,
    statErrors,
    uniqueLogicalCount,
    cacheHits,
    cacheMisses,
    driftCount,
    scan: scanned.meta,
    cacheDiff: {
      cacheTotalEntries,
      cacheScopedEntries: byPath.size,
      cacheOtherRootsCount,
      cacheWithoutPathCount,
      matched: cacheHits,
      drifted: driftCount,
      diskOnlyVideo: cacheMisses,
      diskOnlyByExt,
      cacheOnly,
      cacheOnlyDerivatives,
      cacheOnlyByExt
    },
    metrics: {
      scanned: uniqueLogicalCount,
      classificationCoverage: `${classifiedCount}/${uniqueLogicalCount}`,
      staticAdmitted: noRepairBreakdown.staticDirect,
      l1Passed,
      l2Passed,
      l2Status: l2Passed > 0 ? 'EVIDENCE_PRESENT' : 'NO_L2_EVIDENCE_YET',
      failed: probeFailed,
      unknown: unknownPlayback,
      note: 'classificationCoverage measures static rule bucketing only; it is NOT playback success rate.'
    },
    counts,
    noRepairBreakdown,
    main10Envelopes,
    complexTopologyBreakdown,
    bucketCertEnvelopes,
    historicalIncompleteBreakdown,
    manifestSummary: buildSanitizedExecutionManifest(certifiedItems, {
      targetFreeBytes,
      backupFreeBytes,
      backupDriveLabel
    })
  };

  summary.closedAccounting = verifyClosedAccounting(summary);
  return summary;
}

/**
 * Creates a non-destructive BatchNormalizationRunner configured for dry-run planning.
 */
export function createDryRunBatchPlanner(options = {}) {
  return new BatchNormalizationRunner({
    ...options,
    executionEnabled: false
  });
}

function parseCliArgs(argv) {
  const args = {
    rootDir: 'G:\\Media\\VR\\Render',
    cacheDir: 'E:\\PROJECTS\\VREconder\\prototype\\lan_secure_origin',
    backupDir: 'E:\\VREconder-Backups\\Render',
    summaryOnly: false
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root' && argv[i + 1]) args.rootDir = argv[++i];
    else if (a === '--cache-dir' && argv[i + 1]) args.cacheDir = argv[++i];
    else if (a === '--backup-dir' && argv[i + 1]) args.backupDir = argv[++i];
    else if (a === '--summary-only') args.summaryOnly = true;
  }
  return args;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const args = parseCliArgs(process.argv.slice(2));
  const report = runLibraryAutoAudit({
    rootDir: args.rootDir,
    factsCachePath: path.join(args.cacheDir, 'media_health_facts_cache.json'),
    deviceProbeCachePath: path.join(args.cacheDir, 'device_probe_cache.json'),
    backupDir: args.backupDir
  });
  const output = args.summaryOnly
    ? {
        ...report,
        manifestSummary: { ...report.manifestSummary, entries: `[${report.manifestSummary.entries.length} sanitized entries omitted]` }
      }
    : report;
  console.log(JSON.stringify(output, null, 2));
  process.exit(report.closedAccounting.ok && report.driftCount === 0 && report.cacheMisses === 0 ? 0 : 1);
}
