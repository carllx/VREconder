/**
 * Priority iPhone L1+L2 Batch-Probe Launcher (Isolated, non-colliding ports 18082/18445)
 *
 * Reads media_health_facts_cache.json (+ optional device_probe_cache.json) strictly
 * read-only, builds the 16-item priority queue (10 historical incomplete + 6 distinct
 * 10-bit Main 10 spec-group reps = 2 batches of 8) via buildPriorityProbeQueue, and
 * uses isolated temp storage so it never touches port 18444 production/temp registries.
 *
 * Usage:
 *   node prototype/lan_secure_origin/start-priority-probe.mjs --dry-run
 *   node prototype/lan_secure_origin/start-priority-probe.mjs [--http-port 18082] [--https-port 18445]
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildPriorityProbeQueue, createMultiBatchProbeSession } from './src/server/batch-probe-runner.mjs';
import { setActiveBatchProbeSession } from './src/server/preflight-router.mjs';
import { AuditCategory, classifyAuditAsset } from './src/normalization/library-auto-audit.mjs';
import { DeviceProbeCache, POLICY_VERSION } from './src/preflight/device-probe-cache.mjs';
import { getLocalIPs } from './src/server/cert-helper.mjs';
import { createVreconderServer } from './server.mjs';

const DEFAULT_CACHE_DIR = 'E:\\PROJECTS\\VREconder\\prototype\\lan_secure_origin';
const DEFAULT_MEDIA_ROOT = 'G:\\Media\\VR\\Render';
const DEFAULT_HTTP_PORT = 18082;
const DEFAULT_HTTPS_PORT = 18445;

export function parseLauncherArgs(argv) {
  const args = {
    cacheDir: DEFAULT_CACHE_DIR,
    mediaRoot: DEFAULT_MEDIA_ROOT,
    httpPort: DEFAULT_HTTP_PORT,
    httpsPort: DEFAULT_HTTPS_PORT,
    dryRun: false,
    maxHistorical: 10,
    maxTenBitReps: 6,
    batchSize: 8
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run') args.dryRun = true;
    else if (a === '--cache-dir' && argv[i + 1]) args.cacheDir = path.resolve(argv[++i]);
    else if (a === '--root' && argv[i + 1]) args.mediaRoot = path.resolve(argv[++i]);
    else if (a === '--certs-dir' && argv[i + 1]) args.certsDir = path.resolve(argv[++i]);
    else if (a === '--http-port' && argv[i + 1]) args.httpPort = Number(argv[++i]) || DEFAULT_HTTP_PORT;
    else if (a === '--https-port' && argv[i + 1]) args.httpsPort = Number(argv[++i]) || DEFAULT_HTTPS_PORT;
  }
  return args;
}

function hasPassVideo(probeCache, fpId) {
  if (!probeCache || !fpId) return false;
  const cached = probeCache.get(fpId, 'safari-ios', POLICY_VERSION);
  const r = cached?.result;
  return Boolean(r && r.videoWidth > 0 && r.videoHeight > 0 && ((r.rvfcFrameCount || 0) > 0 || (r.rVFC || 0) > 0));
}

function makeRelPath(canonicalPath, mediaRoot) {
  if (!canonicalPath) return null;
  const normRoot = path.normalize(path.resolve(mediaRoot));
  const normFile = path.normalize(path.resolve(canonicalPath));
  if (normFile.toLowerCase().startsWith(normRoot.toLowerCase())) {
    return path.relative(normRoot, normFile).replace(/\\/g, '/');
  }
  return null;
}

/**
 * Selects up to 10 historical incomplete + 6 distinct 10-bit Main 10 spec-group reps
 * from cached facts without rescanning media on disk.
 */
export function buildPriorityPlanFromCache({
  factsCache = {},
  probeCache = null,
  mediaRoot = DEFAULT_MEDIA_ROOT,
  maxHistorical = 10,
  maxTenBitReps = 6,
  batchSize = 8,
  verifyOnDisk = false
} = {}) {
  const normRoot = path.normalize(path.resolve(mediaRoot)).toLowerCase();
  const historicalIncomplete = [];
  const tenBitRepresentatives = [];
  let scopedEntries = 0;
  let skippedMissingOrDrifted = 0;

  for (const [fpId, entry] of Object.entries(factsCache)) {
    const canonicalPath = entry?.fingerprint?.canonicalPath;
    if (!canonicalPath) continue;
    const normFile = path.normalize(path.resolve(canonicalPath)).toLowerCase();
    if (!normFile.startsWith(normRoot)) continue;
    if (verifyOnDisk) {
      if (!fs.existsSync(canonicalPath)) {
        skippedMissingOrDrifted += 1;
        continue;
      }
      try {
        const st = fs.statSync(canonicalPath);
        if (st.size !== entry.fingerprint.sizeBytes || Math.floor(st.mtimeMs) !== Math.floor(entry.fingerprint.mtimeMs)) {
          skippedMissingOrDrifted += 1;
          continue;
        }
      } catch {
        skippedMissingOrDrifted += 1;
        continue;
      }
    }
    scopedEntries += 1;

    const ext = path.extname(canonicalPath).toLowerCase();
    const classified = classifyAuditAsset({
      filePath: canonicalPath,
      facts: entry,
      hasPassVideo: hasPassVideo(probeCache, fpId),
      ext
    });

    if (classified.category === AuditCategory.NEEDS_DEVICE_PROBE_HISTORICAL_INCOMPLETE) {
      const relPath = makeRelPath(canonicalPath, mediaRoot);
      historicalIncomplete.push({
        id: `hist_${fpId}`,
        sampleId: `hist_${fpId}`,
        fingerprintId: fpId,
        category: 'historical_evidence_incomplete',
        specGroup: classified.envelopeKey || classified.subType || 'HISTORICAL_INCOMPLETE',
        relPath,
        filePath: canonicalPath,
        streamUrl: relPath ? `/video?path=${encodeURIComponent(relPath)}` : `/video?id=${fpId}`
      });
    } else if (classified.category === AuditCategory.NEEDS_DEVICE_PROBE_10BIT) {
      const relPath = makeRelPath(canonicalPath, mediaRoot);
      tenBitRepresentatives.push({
        id: `tenbit_${fpId}`,
        sampleId: `tenbit_${fpId}`,
        fingerprintId: fpId,
        category: 'tenbit_main10_spec_group_rep',
        specGroup: classified.envelopeKey || 'MAIN10_UNKNOWN',
        relPath,
        filePath: canonicalPath,
        streamUrl: relPath ? `/video?path=${encodeURIComponent(relPath)}` : `/video?id=${fpId}`
      });
    }
  }

  historicalIncomplete.sort((a, b) => a.fingerprintId.localeCompare(b.fingerprintId));
  tenBitRepresentatives.sort((a, b) => a.specGroup.localeCompare(b.specGroup) || a.fingerprintId.localeCompare(b.fingerprintId));

  const plan = buildPriorityProbeQueue({
    historicalIncomplete,
    tenBitRepresentatives,
    maxHistorical,
    maxTenBitReps,
    batchSize
  });

  return {
    scopedEntries,
    skippedMissingOrDrifted,
    historicalCandidates: historicalIncomplete.length,
    tenBitCandidates: tenBitRepresentatives.length,
    ...plan
  };
}

export function sanitizePlanForOutput(plan) {
  return {
    version: plan.version,
    scopedEntries: plan.scopedEntries,
    historicalCandidates: plan.historicalCandidates,
    tenBitCandidates: plan.tenBitCandidates,
    totalSelected: plan.totalSelected,
    historicalCount: plan.historicalCount,
    tenBitRepCount: plan.tenBitRepCount,
    batchSize: plan.batchSize,
    batchCount: plan.batches.length,
    batches: plan.batches.map((batch, idx) => ({
      batchIndex: idx + 1,
      size: batch.length,
      items: batch.map((item) => ({
        sampleId: item.sampleId,
        fingerprintId: item.fingerprintId,
        priorityTier: item.priorityTier,
        priorityRank: item.priorityRank,
        specGroup: item.specGroup
      }))
    }))
  };
}

export async function startPriorityProbeServer({
  plan,
  mediaRoot = DEFAULT_MEDIA_ROOT,
  httpPort = DEFAULT_HTTP_PORT,
  httpsPort = DEFAULT_HTTPS_PORT,
  host = '0.0.0.0',
  certsDir,
  dataDir,
  quiet = false,
  disableHttps = false,
  manifestIdPrefix = 'priority_probe',
  resumeFromCheckpoint = true,
  defaultTimeoutMs = 60000,
  waitForClientStart = true,
  startTimeoutOnClaim = true,
  clientDisconnectTimeoutMs = 15000,
  allowPairingFreeProbe = true,
  authorizedRoots
} = {}) {
  const isolatedDataDir = dataDir ? path.resolve(dataDir) : fs.mkdtempSync(path.join(os.tmpdir(), 'vreconder-priority-probe-'));
  fs.mkdirSync(isolatedDataDir, { recursive: true });

  const session = createMultiBatchProbeSession({
    batches: plan?.batches || [],
    manifestIdPrefix,
    registryBaseDir: isolatedDataDir,
    defaultTimeoutMs,
    resumeFromCheckpoint,
    waitForClientStart,
    startTimeoutOnClaim,
    clientDisconnectTimeoutMs
  });
  setActiveBatchProbeSession(session);
  if (!waitForClientStart) {
    void session.start();
    await new Promise((r) => setImmediate(r));
  }

  const srv = await createVreconderServer({
    host,
    httpPort,
    httpsPort,
    certsDir,
    disableHttps,
    mediaRoot,
    dataDir: isolatedDataDir,
    autoScan: false,
    disableHeartbeat: true,
    allowPairingFreeProbe,
    quiet,
    pilot: {
      enabled: true,
      storageDir: isolatedDataDir,
      authorizedRoots: Array.isArray(authorizedRoots) && authorizedRoots.length > 0 ? authorizedRoots : [mediaRoot]
    }
  });

  return { srv, session, dataDir: isolatedDataDir, plan };
}

async function main() {
  const args = parseLauncherArgs(process.argv.slice(2));
  const factsPath = path.join(args.cacheDir, 'media_health_facts_cache.json');
  const probeCachePath = path.join(args.cacheDir, 'device_probe_cache.json');

  if (!fs.existsSync(factsPath)) {
    console.error(`ERROR: facts cache not found at ${factsPath}`);
    process.exit(1);
  }

  const factsCache = JSON.parse(fs.readFileSync(factsPath, 'utf8'));
  const probeCache = fs.existsSync(probeCachePath) ? new DeviceProbeCache(probeCachePath) : null;
  const plan = buildPriorityPlanFromCache({
    factsCache,
    probeCache,
    mediaRoot: args.mediaRoot,
    maxHistorical: args.maxHistorical,
    maxTenBitReps: args.maxTenBitReps,
    batchSize: args.batchSize,
    verifyOnDisk: true
  });

  if (args.dryRun) {
    console.log(JSON.stringify({
      mode: 'DRY_RUN',
      lanOpened: false,
      ports: { httpPort: args.httpPort, httpsPort: args.httpsPort },
      isolatedTempStoragePattern: path.join(os.tmpdir(), 'vreconder-priority-probe-*'),
      plan: sanitizePlanForOutput(plan)
    }, null, 2));
    return;
  }

  const localIps = getLocalIPs();
  const primaryIp = localIps.find((ip) => ip.startsWith('192.168.')) || localIps[0] || '127.0.0.1';
  const { srv, dataDir: tempDataDir } = await startPriorityProbeServer({
    plan,
    mediaRoot: args.mediaRoot,
    certsDir: args.certsDir,
    httpPort: args.httpPort,
    httpsPort: args.httpsPort
  });

  console.log('Priority Probe Server started (isolated storage, non-colliding ports).');
  console.log(`  Isolated dataDir: ${tempDataDir}`);
  console.log(`  Selected: ${plan.totalSelected} items (${plan.historicalCount} historical + ${plan.tenBitRepCount} 10-bit reps) in ${plan.batches.length} batches of ${plan.batchSize}`);
  console.log(`  Active batch state URL: http://127.0.0.1:${srv.httpPort}/api/batch-probe/state`);
  console.log(`  CA onboarding URL: http://${primaryIp}:${srv.httpPort}/`);
  console.log(`  Pairing probe URL: https://${primaryIp}:${srv.httpsPort}/compat-preflight?mode=batch`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(`start-priority-probe failed: ${err.message}`);
    process.exit(1);
  });
}
