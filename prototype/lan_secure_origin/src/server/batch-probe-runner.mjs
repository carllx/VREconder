/**
 * Sequential iPhone Batch-Probe Execution Runner
 *
 * Executes a bounded (<= 8 samples) batch-probe manifest from a single trigger:
 * - Runs samples sequentially, skipping failed/timed-out samples without aborting
 * - Enforces per-sample timeoutMs
 * - Persists each sample outcome (PASS_VIDEO / FAIL / TIMEOUT)
 * - Yields between samples and guards SSE/progress hooks so PC Controller stays responsive
 * - Auto-finishes with summarizeBatchProbeResults
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_PROBE_TIMEOUT_MS,
  PROBE_OUTCOMES,
  buildBatchProbeManifest,
  summarizeBatchProbeResults,
  validateBatchProbeManifest
} from './batch-probe-manifest.mjs';

const PASS_VERDICTS = new Set(['PASS_VIDEO', 'PASS', 'PLAYABLE']);
export const FAILURE_CATEGORIES = Object.freeze({
  AUTOPLAY_POLICY_BLOCKED: 'AUTOPLAY_POLICY_BLOCKED',
  TRANSPORT_ERROR: 'TRANSPORT_ERROR',
  DECODE_ERROR: 'DECODE_ERROR',
  TIMEOUT: 'TIMEOUT',
  UNKNOWN: 'UNKNOWN'
});
const VALID_FAILURE_CATEGORIES = new Set(Object.values(FAILURE_CATEGORIES));

function yieldToEventLoop(delayMs = 0) {
  return new Promise((resolve) => (delayMs > 0 ? setTimeout(resolve, delayMs) : setImmediate(resolve)));
}

function safeNotify(fn, ...args) {
  if (typeof fn !== 'function') return;
  try {
    const out = fn(...args);
    if (out && typeof out.then === 'function') out.catch(() => {});
  } catch { /* Never interrupt batch probe loop on observer failure. */ }
}

export function formatBatchProbeSseEvent(eventName, payload) {
  return `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
}

export function broadcastBatchProbeSse(clients, eventName, payload) {
  if (!clients || typeof clients[Symbol.iterator] !== 'function') return;
  const frame = formatBatchProbeSseEvent(eventName, payload);
  for (const res of clients) {
    if (!res || res.destroyed || res.writableEnded) continue;
    try { res.write(frame); } catch { /* Keep remaining SSE clients and runner uninterrupted. */ }
  }
}

export function classifyProbeFailure(rawResult = null, error = null) {
  const errCode = String(rawResult?.errorCode || error?.code || '').trim().toUpperCase();
  const errName = String(error?.name || '').trim();
  const errMsg = String(rawResult?.errorMessage || rawResult?.reason || error?.message || '');
  const rawVerdict = String(rawResult?.verdict || error?.rawVerdict || '').trim().toUpperCase();
  const explicitCat = String(rawResult?.failureCategory || error?.failureCategory || '').trim().toUpperCase();
  if (VALID_FAILURE_CATEGORIES.has(explicitCat)) return explicitCat;
  if (rawVerdict === PROBE_OUTCOMES.TIMEOUT || rawResult?.timedOut === true || errCode === 'PROBE_TIMEOUT' || errName === 'TimeoutError') return FAILURE_CATEGORIES.TIMEOUT;
  if (errName === 'NotAllowedError' || errCode === 'AUTOPLAY_POLICY_BLOCKED' || errCode === 'NOT_ALLOWED_ERROR' || /autoplay|notallowederror|user gesture|play\(\)\s*failed/i.test(errMsg)) return FAILURE_CATEGORIES.AUTOPLAY_POLICY_BLOCKED;
  if (rawResult?.rangeOk === false || errCode.startsWith('HTTP_') || errCode.startsWith('NETWORK_') || errCode === 'MEDIA_ERR_NETWORK' || errCode === 'MEDIA_ERR_ABORTED' || /econnreset|network|fetch\s*fail|range probe|socket/i.test(errMsg)) return FAILURE_CATEGORIES.TRANSPORT_ERROR;
  if (errCode === 'MEDIA_ERR_DECODE' || errCode === 'MEDIA_ERR_SRC_NOT_SUPPORTED' || errCode === 'ZERO_FRAMES' || errCode === 'NO_VIDEO_FRAME' || errCode === 'DECODE_FAIL' || rawVerdict === 'NO_VIDEO_FRAME' || /decode|src_not_supported|zero.?frame|codec|no video/i.test(errMsg)) return FAILURE_CATEGORIES.DECODE_ERROR;
  return FAILURE_CATEGORIES.UNKNOWN;
}

function toFiniteOrNull(val) {
  const n = Number(val);
  return val !== null && val !== undefined && Number.isFinite(n) ? n : null;
}

function extractDecodeMetrics(rawResult) {
  if (!rawResult || typeof rawResult !== 'object') return null;
  const videoWidth = toFiniteOrNull(rawResult.videoWidth), videoHeight = toFiniteOrNull(rawResult.videoHeight);
  const rVFC = toFiniteOrNull(rawResult.rVFC ?? rawResult.rvfcFrameCount), currentTime = toFiniteOrNull(rawResult.currentTime ?? rawResult.currentTimeSec);
  const readyState = toFiniteOrNull(rawResult.readyState), durationSec = toFiniteOrNull(rawResult.durationSec);
  const metadataLoaded = typeof rawResult.metadataLoaded === 'boolean' ? rawResult.metadataLoaded : null;
  if (videoWidth === null && videoHeight === null && rVFC === null && currentTime === null && readyState === null) return null;
  return { videoWidth, videoHeight, rVFC, currentTime, readyState, durationSec, metadataLoaded };
}

function sanitizeDeviceEnv(rawEnv) {
  if (!rawEnv || typeof rawEnv !== 'object') return null;
  const userAgent = rawEnv.userAgent ? String(rawEnv.userAgent).slice(0, 300) : null;
  const platform = rawEnv.platform ? String(rawEnv.platform).slice(0, 80) : null;
  const os = rawEnv.os ? String(rawEnv.os).slice(0, 80) : null;
  const osVersion = rawEnv.osVersion ? String(rawEnv.osVersion).slice(0, 40) : null;
  return (!userAgent && !platform && !os && !osVersion) ? null : { userAgent, platform, os, osVersion };
}

function extractL2Fields(raw = null) {
  const s = raw && typeof raw === 'object' ? raw : {};
  return {
    l1Verdict: s.l1Verdict ? String(s.l1Verdict) : null, l2Verdict: s.l2Verdict ? String(s.l2Verdict) : null,
    sustainedPlaySec: toFiniteOrNull(s.sustainedPlaySec), sustainedRvfcDelta: toFiniteOrNull(s.sustainedRvfcDelta),
    seekRecovered: typeof s.seekRecovered === 'boolean' ? s.seekRecovered : null,
    seekTargetSec: toFiniteOrNull(s.seekTargetSec), seekLandedSec: toFiniteOrNull(s.seekLandedSec),
    postSeekRvfcDelta: toFiniteOrNull(s.postSeekRvfcDelta)
  };
}

function normalizeOutcome(rawResult, error, entry = null) {
  const defaultFp = entry?.fingerprintId || null;
  if (error) {
    const failureCategory = classifyProbeFailure(null, error);
    const isTimeout = failureCategory === FAILURE_CATEGORIES.TIMEOUT;
    const errorCode = error.code ? String(error.code) : (isTimeout ? 'PROBE_TIMEOUT' : 'PROBE_ERROR');
    return {
      verdict: isTimeout ? PROBE_OUTCOMES.TIMEOUT : PROBE_OUTCOMES.FAIL,
      rawVerdict: error.rawVerdict ? String(error.rawVerdict) : (isTimeout ? 'TIMEOUT' : 'FAIL'),
      failureCategory, errorCode, mediaErrorCode: /^MEDIA_ERR_/i.test(errorCode) ? errorCode.toUpperCase() : null,
      errorMessage: error.message ? String(error.message) : 'Probe failed',
      fingerprintId: defaultFp, decode: null, ...extractL2Fields(null), deviceEnv: null
    };
  }
  if (rawResult && typeof rawResult === 'object') {
    const rawVerdict = String(rawResult.verdict || (rawResult.passed === true ? PROBE_OUTCOMES.PASS_VIDEO : PROBE_OUTCOMES.FAIL)).trim().toUpperCase();
    const isTimeout = rawVerdict === PROBE_OUTCOMES.TIMEOUT || rawResult.timedOut === true;
    const isPass = !isTimeout && (PASS_VERDICTS.has(rawVerdict) || rawResult.passed === true);
    const errorCode = rawResult.errorCode ? String(rawResult.errorCode) : (isTimeout ? 'PROBE_TIMEOUT' : null);
    const mediaErrorCode = rawResult.mediaErrorCode ? String(rawResult.mediaErrorCode) : (errorCode && /^MEDIA_ERR_/i.test(errorCode) ? errorCode.toUpperCase() : null);
    return {
      verdict: isTimeout ? PROBE_OUTCOMES.TIMEOUT : (isPass ? PROBE_OUTCOMES.PASS_VIDEO : PROBE_OUTCOMES.FAIL),
      rawVerdict, failureCategory: isPass ? null : classifyProbeFailure(rawResult, null), errorCode, mediaErrorCode,
      errorMessage: rawResult.errorMessage ? String(rawResult.errorMessage) : (rawResult.reason ? String(rawResult.reason) : null),
      fingerprintId: rawResult.fingerprintId ? String(rawResult.fingerprintId) : defaultFp,
      decode: extractDecodeMetrics(rawResult), ...extractL2Fields(rawResult), deviceEnv: sanitizeDeviceEnv(rawResult.deviceEnv)
    };
  }
  const passed = rawResult === true;
  return {
    verdict: passed ? PROBE_OUTCOMES.PASS_VIDEO : PROBE_OUTCOMES.FAIL,
    rawVerdict: passed ? PROBE_OUTCOMES.PASS_VIDEO : PROBE_OUTCOMES.FAIL,
    failureCategory: passed ? null : FAILURE_CATEGORIES.UNKNOWN,
    errorCode: passed ? null : 'PROBE_FAILED', mediaErrorCode: null, errorMessage: null,
    fingerprintId: defaultFp, decode: null, ...extractL2Fields(null), deviceEnv: null
  };
}

/**
 * Builds an ordered priority probe queue:
 *   Tier 1: historical evidence-incomplete items (default <= 10)
 *   Tier 2: one representative per distinct specGroup/envelope from 10-bit Main 10 (default <= 6)
 * Chunks into bounded batches (default <= 8) compatible with buildBatchProbeManifest.
 */
export function buildPriorityProbeQueue({
  historicalIncomplete = [],
  tenBitRepresentatives = [],
  maxHistorical = 10,
  maxTenBitReps = 6,
  batchSize = 8
} = {}) {
  const seenKeys = new Set();
  const seenSpecGroups = new Set();
  const queue = [];

  const getKey = (item) => String(item?.fingerprintId || item?.id || item?.sampleId || '').trim();

  let historicalCount = 0;
  for (const item of historicalIncomplete) {
    if (historicalCount >= maxHistorical) break;
    if (!item || typeof item !== 'object') continue;
    const key = getKey(item);
    if (!key || seenKeys.has(key)) continue;
    seenKeys.add(key);
    historicalCount += 1;
    queue.push({ ...item, priorityTier: 'HISTORICAL_INCOMPLETE', priorityRank: queue.length + 1 });
  }

  let tenBitRepCount = 0;
  for (const item of tenBitRepresentatives) {
    if (tenBitRepCount >= maxTenBitReps) break;
    if (!item || typeof item !== 'object') continue;
    const key = getKey(item);
    const specGroup = String(item.specGroup || item.envelopeId || item.specEnvelope || '').trim();
    if (!key || seenKeys.has(key)) continue;
    if (specGroup && seenSpecGroups.has(specGroup)) continue;
    seenKeys.add(key);
    if (specGroup) seenSpecGroups.add(specGroup);
    tenBitRepCount += 1;
    queue.push({ ...item, priorityTier: 'TENBIT_SPEC_GROUP_REP', priorityRank: queue.length + 1 });
  }

  const boundedSize = Math.max(1, Math.min(8, Math.floor(Number(batchSize) || 8)));
  const batches = [];
  for (let i = 0; i < queue.length; i += boundedSize) {
    batches.push(queue.slice(i, i + boundedSize));
  }

  return {
    version: '1.0.0',
    totalSelected: queue.length,
    historicalCount,
    tenBitRepCount,
    batchSize: boundedSize,
    queue,
    batches
  };
}

async function runSampleWithTimeout(entry, probeSample, timeoutMs) {
  const controller = new AbortController();
  let timerId = null;

  const timeoutPromise = new Promise((_, reject) => {
    timerId = setTimeout(() => {
      controller.abort();
      const err = new Error(`Sample "${entry.id}" timed out after ${timeoutMs}ms`);
      err.code = 'PROBE_TIMEOUT';
      reject(err);
    }, timeoutMs);
  });

  try {
    const probePromise = Promise.resolve().then(() =>
      probeSample(entry, { signal: controller.signal, timeoutMs })
    );
    return await Promise.race([probePromise, timeoutPromise]);
  } finally {
    if (timerId !== null) clearTimeout(timerId);
  }
}

function writeSnapshotFile(persistPath, snapshot) {
  if (!persistPath) return;
  const dir = path.dirname(persistPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${persistPath}.tmp-${process.pid}`;
  fs.writeFileSync(tmpPath, JSON.stringify(snapshot, null, 2), 'utf8');
  fs.renameSync(tmpPath, persistPath);
}

function readCheckpointResults(persistPath, manifestId) {
  if (!persistPath || !fs.existsSync(persistPath)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(persistPath, 'utf8'));
    if (!raw || raw.manifestId !== manifestId || !Array.isArray(raw.results)) return [];
    return raw.results.filter((row) => row && typeof row === 'object' && typeof row.id === 'string');
  } catch {
    return [];
  }
}

/**
 * Creates a single-trigger sequential batch-probe runner for <= 8 samples.
 */
export function createBatchProbeRunner({
  manifest: providedManifest,
  items,
  maxSamples,
  manifestId,
  probeSample,
  defaultTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  yieldBetweenSamplesMs = 0,
  persistPath = null,
  resumeFromCheckpoint = false,
  sseClients = null,
  onProgress = null,
  onPersist = null,
  onComplete = null
} = {}) {
  if (typeof probeSample !== 'function') {
    throw new TypeError('createBatchProbeRunner requires a probeSample function');
  }

  const manifest = providedManifest || buildBatchProbeManifest({ items, maxSamples, manifestId });
  const validation = validateBatchProbeManifest(manifest);
  if (!validation.valid) {
    throw new Error(`Invalid batch-probe manifest: ${validation.errors.join('; ')}`);
  }

  const resumedResults = resumeFromCheckpoint ? readCheckpointResults(persistPath, manifest.manifestId) : [];
  const resumedIds = new Set(resumedResults.map((r) => r.id));

  const state = {
    manifestId: manifest.manifestId,
    status: 'IDLE',
    totalSamples: manifest.entries.length,
    completedSamples: resumedResults.length,
    startedAt: null,
    finishedAt: null,
    results: resumedResults.slice(),
    summary: null
  };

  let activePromise = null;
  let paused = false;
  let resumeWaiters = [];

  function waitIfPaused() {
    if (!paused) return Promise.resolve();
    return new Promise((resolve) => {
      resumeWaiters.push(resolve);
    });
  }

  function emit(eventName, payload) {
    safeNotify(onProgress, { event: eventName, ...payload });
    broadcastBatchProbeSse(sseClients, eventName, payload);
  }

  async function persistRecord(record) {
    const snapshot = {
      manifestId: state.manifestId,
      status: state.status,
      totalSamples: state.totalSamples,
      completedSamples: state.completedSamples,
      updatedAt: new Date().toISOString(),
      results: state.results.slice(),
      summary: state.summary
    };
    try { writeSnapshotFile(persistPath, snapshot); } catch { /* Non-fatal */ }
    if (typeof onPersist === 'function') {
      try { await onPersist(record, snapshot); } catch { /* Non-fatal */ }
    }
  }

  async function executeSequential() {
    state.status = 'RUNNING';
    state.startedAt = new Date().toISOString();
    emit('batch_probe_started', { manifestId: state.manifestId, totalSamples: state.totalSamples, startedAt: state.startedAt });

    for (let i = 0; i < manifest.entries.length; i += 1) {
      await waitIfPaused();
      const entry = manifest.entries[i];
      if (resumedIds.has(entry.id)) continue;
      const timeoutMs = Number.isFinite(entry.timeoutMs) && entry.timeoutMs > 0 ? entry.timeoutMs : defaultTimeoutMs;
      emit('batch_probe_sample_start', {
        manifestId: state.manifestId, index: i, totalSamples: state.totalSamples, id: entry.id, category: entry.category, timeoutMs
      });

      const startedMs = Date.now();
      let outcome;
      try {
        outcome = normalizeOutcome(await runSampleWithTimeout(entry, probeSample, timeoutMs), null, entry);
      } catch (err) {
        outcome = normalizeOutcome(null, err, entry);
      }

      const record = {
        index: i, id: entry.id, fingerprintId: outcome.fingerprintId, category: entry.category,
        verdict: outcome.verdict, rawVerdict: outcome.rawVerdict,
        passed: outcome.verdict === PROBE_OUTCOMES.PASS_VIDEO, timedOut: outcome.verdict === PROBE_OUTCOMES.TIMEOUT,
        failureCategory: outcome.failureCategory, errorCode: outcome.errorCode, mediaErrorCode: outcome.mediaErrorCode,
        errorMessage: outcome.errorMessage, decode: outcome.decode,
        l1Verdict: outcome.l1Verdict, l2Verdict: outcome.l2Verdict,
        sustainedPlaySec: outcome.sustainedPlaySec, sustainedRvfcDelta: outcome.sustainedRvfcDelta,
        seekRecovered: outcome.seekRecovered, seekTargetSec: outcome.seekTargetSec,
        seekLandedSec: outcome.seekLandedSec, postSeekRvfcDelta: outcome.postSeekRvfcDelta,
        deviceEnv: outcome.deviceEnv, timeoutMs, durationMs: Date.now() - startedMs, recordedAt: new Date().toISOString()
      };

      state.results.push(record);
      state.completedSamples = state.results.length;
      await persistRecord(record);
      emit('batch_probe_sample_done', {
        manifestId: state.manifestId, index: i, totalSamples: state.totalSamples, completedSamples: state.completedSamples, record
      });

      if (i < manifest.entries.length - 1) await yieldToEventLoop(yieldBetweenSamplesMs);
    }

    state.summary = summarizeBatchProbeResults(state.results);
    state.status = 'COMPLETED';
    state.finishedAt = new Date().toISOString();
    await persistRecord(null);

    const completionPayload = {
      manifestId: state.manifestId,
      status: state.status,
      totalSamples: state.totalSamples,
      startedAt: state.startedAt,
      finishedAt: state.finishedAt,
      results: state.results.slice(),
      summary: state.summary
    };
    emit('batch_probe_completed', completionPayload);
    safeNotify(onComplete, completionPayload);
    return completionPayload;
  }

  return {
    manifest,
    getState: () => ({ ...state, results: state.results.slice() }),
    start() {
      if (!activePromise) activePromise = executeSequential();
      return activePromise;
    },
    pause() {
      if (state.status !== 'RUNNING') return false;
      paused = true;
      state.status = 'PAUSED';
      void persistRecord(null);
      emit('batch_probe_paused', { manifestId: state.manifestId, completedSamples: state.completedSamples });
      return true;
    },
    resume() {
      if (state.status !== 'PAUSED') return false;
      paused = false;
      state.status = 'RUNNING';
      const waiters = resumeWaiters.splice(0, resumeWaiters.length);
      waiters.forEach((fn) => fn());
      void persistRecord(null);
      emit('batch_probe_resumed', { manifestId: state.manifestId, completedSamples: state.completedSamples });
      return true;
    }
  };
}

export function runBatchProbe(options) {
  return createBatchProbeRunner(options).start();
}

export function createRemoteBatchProbeSession({
  items = [],
  manifestId,
  timeoutMs,
  maxSamples = 8,
  registryBaseDir,
  loadRegistry,
  resolveMediaPath,
  getFingerprint
} = {}) {
  const registry = typeof loadRegistry === 'function' ? loadRegistry(registryBaseDir) : new Map();
  const metaById = new Map();
  const pendingItems = [];
  let dedupedCount = 0;

  for (const raw of items) {
    if (!raw || typeof raw !== 'object') continue;
    const relPath = String(raw.relPath || raw.path || '').trim() || null;
    const filePath = raw.filePath || raw.fullPath || (relPath && typeof resolveMediaPath === 'function' ? resolveMediaPath(relPath) : null);
    const fp = raw.fingerprintId || (filePath && typeof getFingerprint === 'function' ? getFingerprint(filePath)?.fingerprintId : null);
    if (fp && registry.has(fp)) { dedupedCount += 1; continue; }
    const id = String(raw.sampleId || raw.id || relPath || fp || `sample_${pendingItems.length}`).trim();
    const streamUrl = String(raw.streamUrl || raw.url || (relPath ? `/video?path=${encodeURIComponent(relPath)}` : '')).trim();
    if (!streamUrl) continue;
    metaById.set(id, { relPath, filePath, fingerprintId: fp || null });
    pendingItems.push({ ...raw, id, streamUrl, timeoutMs: raw.timeoutMs || timeoutMs });
  }

  if (pendingItems.length === 0) {
    const emptyState = {
      manifestId: manifestId || `batch_probe_${Date.now()}`, status: 'COMPLETED',
      totalSamples: 0, completedSamples: 0, dedupedCount, totalCandidates: items.length,
      currentSample: null, results: [], summary: summarizeBatchProbeResults([])
    };
    return {
      registryBaseDir, getState: () => ({ ...emptyState }), start: () => Promise.resolve(emptyState),
      pause: () => false, resume: () => false, submitReport: () => ({ ok: false, error: 'No pending samples' })
    };
  }

  let pendingSample = null;
  const runner = createBatchProbeRunner({
    items: pendingItems, maxSamples, manifestId,
    defaultTimeoutMs: timeoutMs || DEFAULT_PROBE_TIMEOUT_MS,
    resumeFromCheckpoint: true,
    persistPath: registryBaseDir ? path.join(registryBaseDir, `${manifestId || 'batch_probe'}_checkpoint.json`) : null,
    probeSample: (entry, { signal }) => new Promise((resolve, reject) => {
      const meta = metaById.get(entry.id) || {};
      const onAbort = () => {
        if (pendingSample && pendingSample.sampleId === entry.id) pendingSample = null;
        const err = new Error(`Sample "${entry.id}" timed out`);
        err.code = 'PROBE_TIMEOUT';
        reject(err);
      };
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
      pendingSample = {
        sampleId: entry.id,
        sampleInfo: {
          index: entry.index, sampleId: entry.id, id: entry.id, relPath: meta.relPath || entry.id,
          streamUrl: entry.streamUrl, category: entry.category, fingerprintId: meta.fingerprintId,
          filePath: meta.filePath, timeoutMs: entry.timeoutMs
        },
        resolve: (res) => { signal.removeEventListener('abort', onAbort); resolve(res); }
      };
    })
  });

  return {
    registryBaseDir,
    start: () => runner.start(),
    pause: () => runner.pause(),
    resume: () => runner.resume(),
    getState: () => {
      const s = runner.getState();
      return { ...s, dedupedCount, totalCandidates: items.length, currentSample: (s.status === 'RUNNING' && pendingSample) ? pendingSample.sampleInfo : null };
    },
    submitReport: (sampleId, outcome) => {
      if (!pendingSample || pendingSample.sampleId !== sampleId) return { ok: false, error: `No active sample matching "${sampleId}"` };
      const target = pendingSample;
      pendingSample = null;
      target.resolve(outcome);
      return { ok: true, sampleInfo: target.sampleInfo };
    }
  };
}

/** Auto-advances through multiple bounded batches (e.g., 16 = 2x8) in a single start() when checkpointed. Supports remote submitReport mode when probeSample is omitted. */
export function createMultiBatchProbeSession({
  batches = [], manifestIdPrefix = 'priority_probe', registryBaseDir, probeSample,
  defaultTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS, resumeFromCheckpoint = true, resolveMediaPath, getFingerprint
} = {}) {
  const metaById = new Map();
  const validBatches = batches.filter((b) => Array.isArray(b) && b.length > 0).map((b, bi) => b.map((raw, si) => {
    const relPath = String(raw.relPath || raw.path || '').trim() || null;
    const filePath = raw.filePath || raw.fullPath || (relPath && typeof resolveMediaPath === 'function' ? resolveMediaPath(relPath) : null);
    const fp = raw.fingerprintId || (filePath && typeof getFingerprint === 'function' ? getFingerprint(filePath)?.fingerprintId : null);
    const id = String(raw.sampleId || raw.id || relPath || fp || `b${bi + 1}_s${si + 1}`).trim();
    const streamUrl = String(raw.streamUrl || raw.url || (relPath ? `/video?path=${encodeURIComponent(relPath)}` : `/video?id=${encodeURIComponent(id)}`)).trim();
    metaById.set(id, { relPath, filePath, fingerprintId: fp || null, category: raw.category });
    return { ...raw, id, streamUrl, timeoutMs: raw.timeoutMs || defaultTimeoutMs };
  }));
  const totalSamples = validBatches.reduce((sum, b) => sum + b.length, 0);
  const completedResults = [];
  let currentBatchIndex = 0, status = totalSamples > 0 ? 'IDLE' : 'COMPLETED', activeRunner = null, startPromise = null, pendingSample = null;
  const makeRemoteProbe = (entry, { signal }) => new Promise((resolve, reject) => {
    const meta = metaById.get(entry.id) || {};
    const onAbort = () => {
      if (pendingSample?.sampleId === entry.id) pendingSample = null;
      const err = new Error(`Sample "${entry.id}" timed out`); err.code = 'PROBE_TIMEOUT'; reject(err);
    };
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    pendingSample = {
      sampleId: entry.id,
      sampleInfo: { index: entry.index, sampleId: entry.id, id: entry.id, relPath: meta.relPath || entry.id, streamUrl: entry.streamUrl, category: meta.category || entry.category, fingerprintId: meta.fingerprintId, filePath: meta.filePath, timeoutMs: entry.timeoutMs },
      resolve: (res) => { signal.removeEventListener('abort', onAbort); resolve(res); }
    };
  });
  const executeAll = async () => {
    status = 'RUNNING';
    for (let idx = 0; idx < validBatches.length; idx += 1) {
      currentBatchIndex = idx;
      const mId = `${manifestIdPrefix}_b${idx + 1}`;
      const persistPath = registryBaseDir ? path.join(registryBaseDir, `${mId}_checkpoint.json`) : null;
      activeRunner = createBatchProbeRunner({
        items: validBatches[idx], maxSamples: 8, manifestId: mId, defaultTimeoutMs, persistPath,
        resumeFromCheckpoint, probeSample: typeof probeSample === 'function' ? probeSample : makeRemoteProbe
      });
      const done = await activeRunner.start();
      completedResults.push(...done.results);
      activeRunner = null;
    }
    status = 'COMPLETED'; pendingSample = null;
    return { status, totalBatches: validBatches.length, totalSamples, completedSamples: completedResults.length, results: completedResults.slice(), summary: summarizeBatchProbeResults(completedResults) };
  };
  return {
    registryBaseDir,
    start() { return startPromise || (startPromise = totalSamples > 0 ? executeAll() : Promise.resolve({ status: 'COMPLETED', totalBatches: 0, totalSamples: 0, completedSamples: 0, results: [], summary: summarizeBatchProbeResults([]) })); },
    pause: () => (activeRunner ? (status = activeRunner.pause() ? 'PAUSED' : status, status === 'PAUSED') : false),
    resume: () => (activeRunner ? (activeRunner.resume() ? (status = 'RUNNING', true) : false) : false),
    submitReport(sampleId, outcome) {
      if (!pendingSample || pendingSample.sampleId !== sampleId) return { ok: false, error: `No active sample matching "${sampleId}"` };
      const target = pendingSample; pendingSample = null; target.resolve(outcome);
      return { ok: true, sampleInfo: target.sampleInfo };
    },
    getState() {
      const live = activeRunner ? activeRunner.getState().results : [];
      const results = completedResults.concat(live);
      const curBatch = activeRunner ? activeRunner.getState() : null;
      return {
        manifestId: `${manifestIdPrefix}_b${Math.min(currentBatchIndex + 1, Math.max(1, validBatches.length))}`,
        manifestIdPrefix, status: curBatch?.status === 'PAUSED' ? 'PAUSED' : status,
        currentBatchIndex, totalBatches: validBatches.length, totalSamples,
        completedSamples: results.length, currentSample: (status === 'RUNNING' && pendingSample) ? pendingSample.sampleInfo : null, results
      };
    }
  };
}
