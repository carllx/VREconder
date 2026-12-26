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

function normalizeOutcome(rawResult, error) {
  if (error) {
    const isTimeout = error.code === 'PROBE_TIMEOUT' || error.name === 'TimeoutError';
    return {
      verdict: isTimeout ? PROBE_OUTCOMES.TIMEOUT : PROBE_OUTCOMES.FAIL,
      rawVerdict: error.rawVerdict ? String(error.rawVerdict) : (isTimeout ? 'TIMEOUT' : 'FAIL'),
      errorCode: error.code ? String(error.code) : (isTimeout ? 'PROBE_TIMEOUT' : 'PROBE_ERROR'),
      errorMessage: error.message ? String(error.message) : 'Probe failed'
    };
  }
  if (rawResult && typeof rawResult === 'object') {
    const rawVerdict = String(
      rawResult.verdict || (rawResult.passed === true ? PROBE_OUTCOMES.PASS_VIDEO : PROBE_OUTCOMES.FAIL)
    ).trim().toUpperCase();
    const isTimeout = rawVerdict === PROBE_OUTCOMES.TIMEOUT || rawResult.timedOut === true;
    const isPass = !isTimeout && (PASS_VERDICTS.has(rawVerdict) || rawResult.passed === true);
    return {
      verdict: isTimeout ? PROBE_OUTCOMES.TIMEOUT : (isPass ? PROBE_OUTCOMES.PASS_VIDEO : PROBE_OUTCOMES.FAIL),
      rawVerdict,
      errorCode: rawResult.errorCode ? String(rawResult.errorCode) : (isTimeout ? 'PROBE_TIMEOUT' : null),
      errorMessage: rawResult.errorMessage ? String(rawResult.errorMessage) : null
    };
  }
  const passed = rawResult === true;
  return {
    verdict: passed ? PROBE_OUTCOMES.PASS_VIDEO : PROBE_OUTCOMES.FAIL,
    rawVerdict: passed ? PROBE_OUTCOMES.PASS_VIDEO : PROBE_OUTCOMES.FAIL,
    errorCode: passed ? null : 'PROBE_FAILED',
    errorMessage: null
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

  const state = {
    manifestId: manifest.manifestId,
    status: 'IDLE',
    totalSamples: manifest.entries.length,
    completedSamples: 0,
    startedAt: null,
    finishedAt: null,
    results: [],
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
      const timeoutMs = Number.isFinite(entry.timeoutMs) && entry.timeoutMs > 0 ? entry.timeoutMs : defaultTimeoutMs;
      emit('batch_probe_sample_start', {
        manifestId: state.manifestId, index: i, totalSamples: state.totalSamples, id: entry.id, category: entry.category, timeoutMs
      });

      const startedMs = Date.now();
      let outcome;
      try {
        outcome = normalizeOutcome(await runSampleWithTimeout(entry, probeSample, timeoutMs), null);
      } catch (err) {
        outcome = normalizeOutcome(null, err);
      }

      const record = {
        index: i,
        id: entry.id,
        category: entry.category,
        verdict: outcome.verdict,
        rawVerdict: outcome.rawVerdict,
        passed: outcome.verdict === PROBE_OUTCOMES.PASS_VIDEO,
        timedOut: outcome.verdict === PROBE_OUTCOMES.TIMEOUT,
        errorCode: outcome.errorCode,
        errorMessage: outcome.errorMessage,
        timeoutMs,
        durationMs: Date.now() - startedMs,
        recordedAt: new Date().toISOString()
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
    persistPath: registryBaseDir ? path.join(registryBaseDir, 'batch_probe_checkpoint.json') : null,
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
