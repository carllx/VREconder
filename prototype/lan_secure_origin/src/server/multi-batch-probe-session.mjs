import path from 'node:path';
import { DEFAULT_PROBE_TIMEOUT_MS, summarizeBatchProbeResults } from './batch-probe-manifest.mjs';

/**
 * Multi-batch sequential remote probe session (e.g., 16 = 2x8).
 * Supports:
 * - WAITING_FOR_CLIENT initial state (indefinite wait before any sample timer starts)
 * - Explicit client-start trigger (startByClient)
 * - Per-sample timeout armed ONLY when the client claims the sample (claimSample)
 * - Client heartbeat disconnect auto-pause & reconnect resume without dropping samples
 */
export function createMultiBatchProbeSession(createBatchProbeRunner, {
  batches = [],
  manifestIdPrefix = 'priority_probe',
  registryBaseDir,
  probeSample,
  defaultTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  resumeFromCheckpoint = true,
  resolveMediaPath,
  getFingerprint,
  waitForClientStart = false,
  startTimeoutOnClaim = false,
  clientDisconnectTimeoutMs = 0
} = {}) {
  const metaById = new Map();
  const validBatches = batches.filter((b) => Array.isArray(b) && b.length > 0).map((b, bi) => b.map((raw, si) => {
    const relPath = String(raw.relPath || raw.path || '').trim() || null;
    const filePath = raw.filePath || raw.fullPath || (relPath && typeof resolveMediaPath === 'function' ? resolveMediaPath(relPath) : null);
    const fp = raw.fingerprintId || (filePath && typeof getFingerprint === 'function' ? getFingerprint(filePath)?.fingerprintId : null);
    const id = String(raw.sampleId || raw.id || relPath || fp || `b${bi + 1}_s${si + 1}`).trim();
    const streamUrl = String(raw.streamUrl || raw.url || (relPath ? `/video?path=${encodeURIComponent(relPath)}` : `/video?id=${encodeURIComponent(id)}`)).trim();
    const origTimeoutMs = Number.isFinite(Number(raw.timeoutMs)) && Number(raw.timeoutMs) > 0 ? Number(raw.timeoutMs) : defaultTimeoutMs;
    metaById.set(id, { relPath, filePath, fingerprintId: fp || null, category: raw.category, origTimeoutMs });
    return { ...raw, id, streamUrl, timeoutMs: origTimeoutMs };
  }));

  const totalSamples = validBatches.reduce((sum, b) => sum + b.length, 0);
  const completedResults = [];
  const completedIdSet = new Set();
  const reportedIdSet = new Set();
  let currentBatchIndex = 0;
  let status = totalSamples === 0 ? 'COMPLETED' : (waitForClientStart ? 'WAITING_FOR_CLIENT' : 'IDLE');
  let activeRunner = null;
  let startPromise = null;
  let pendingSample = null;
  let lastHeartbeatAt = 0;
  let watchdogTimer = null;

  const clearWatchdog = () => {
    if (watchdogTimer) { clearInterval(watchdogTimer); watchdogTimer = null; }
  };
  const touchHeartbeat = () => { lastHeartbeatAt = Date.now(); };
  const startWatchdog = () => {
    clearWatchdog();
    if (!(clientDisconnectTimeoutMs > 0)) return;
    watchdogTimer = setInterval(() => {
      if (status !== 'RUNNING' || !lastHeartbeatAt) return;
      if (Date.now() - lastHeartbeatAt >= clientDisconnectTimeoutMs) {
        if (pendingSample?.timer) { clearTimeout(pendingSample.timer); pendingSample.timer = null; }
        if (pendingSample) pendingSample.claimedAt = null;
        status = 'PAUSED';
        if (activeRunner) activeRunner.pause();
      }
    }, Math.min(2000, Math.max(250, Math.floor(clientDisconnectTimeoutMs / 4))));
    watchdogTimer.unref?.();
  };

  const armSampleTimer = (ps) => {
    if (!ps || ps.timer || ps.settled) return;
    const ms = Number.isFinite(ps.timeoutMs) && ps.timeoutMs > 0 ? ps.timeoutMs : defaultTimeoutMs;
    ps.claimedAt = new Date().toISOString();
    ps.timer = setTimeout(() => {
      if (ps.settled) return;
      ps.settled = true;
      if (pendingSample === ps) pendingSample = null;
      const err = new Error(`Sample "${ps.sampleId}" timed out`);
      err.code = 'PROBE_TIMEOUT';
      ps.reject(err);
    }, ms);
    ps.timer.unref?.();
  };

  const makeRemoteProbe = (entry, { signal }) => new Promise((resolve, reject) => {
    const meta = metaById.get(entry.id) || {};
    const realTimeoutMs = meta.origTimeoutMs || entry.timeoutMs || defaultTimeoutMs;
    const ps = {
      sampleId: entry.id,
      timeoutMs: realTimeoutMs,
      claimedAt: null,
      timer: null,
      settled: false,
      sampleInfo: {
        index: entry.index,
        sampleId: entry.id,
        id: entry.id,
        relPath: meta.relPath || entry.id,
        streamUrl: entry.streamUrl,
        category: meta.category || entry.category,
        fingerprintId: meta.fingerprintId,
        filePath: meta.filePath,
        timeoutMs: realTimeoutMs
      },
      resolve: (res) => { if (ps.settled) return; ps.settled = true; if (ps.timer) clearTimeout(ps.timer); signal.removeEventListener('abort', onAbort); resolve(res); },
      reject: (err) => { if (ps.settled) return; ps.settled = true; if (ps.timer) clearTimeout(ps.timer); signal.removeEventListener('abort', onAbort); reject(err); }
    };
    const onAbort = () => {
      if (pendingSample === ps) pendingSample = null;
      const err = new Error(`Sample "${entry.id}" timed out`);
      err.code = 'PROBE_TIMEOUT';
      ps.reject(err);
    };
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    pendingSample = ps;
    if (!startTimeoutOnClaim) armSampleTimer(ps);
  });

  const executeAll = async () => {
    status = 'RUNNING';
    touchHeartbeat();
    startWatchdog();
    for (let idx = 0; idx < validBatches.length; idx += 1) {
      currentBatchIndex = idx;
      const mId = `${manifestIdPrefix}_b${idx + 1}`;
      const persistPath = registryBaseDir ? path.join(registryBaseDir, `${mId}_checkpoint.json`) : null;
      activeRunner = createBatchProbeRunner({
        items: validBatches[idx],
        maxSamples: 8,
        manifestId: mId,
        defaultTimeoutMs,
        persistPath,
        resumeFromCheckpoint,
        disableRunnerTimeout: startTimeoutOnClaim,
        probeSample: typeof probeSample === 'function' ? probeSample : makeRemoteProbe
      });
      const done = await activeRunner.start();
      for (const r of done.results) {
        if (!completedIdSet.has(r.id)) {
          completedIdSet.add(r.id);
          completedResults.push(r);
        }
      }
      activeRunner = null;
    }
    clearWatchdog();
    status = 'COMPLETED';
    pendingSample = null;
    return {
      status,
      totalBatches: validBatches.length,
      totalSamples,
      completedSamples: completedResults.length,
      results: completedResults.slice(),
      summary: summarizeBatchProbeResults(completedResults)
    };
  };

  return {
    registryBaseDir,
    start() {
      return startPromise || (startPromise = totalSamples > 0
        ? executeAll()
        : Promise.resolve({ status: 'COMPLETED', totalBatches: 0, totalSamples: 0, completedSamples: 0, results: [], summary: summarizeBatchProbeResults([]) }));
    },
    startByClient() {
      touchHeartbeat();
      if (status === 'WAITING_FOR_CLIENT' || status === 'IDLE') return this.start();
      if (status === 'PAUSED') return this.resume();
      return startPromise;
    },
    claimSample(sampleId) {
      touchHeartbeat();
      if (status !== 'RUNNING' || !pendingSample || pendingSample.sampleId !== sampleId) {
        return { ok: false, error: `No claimable sample matching "${sampleId}"` };
      }
      armSampleTimer(pendingSample);
      return { ok: true, sampleId, claimedAt: pendingSample.claimedAt, timeoutMs: pendingSample.timeoutMs };
    },
    heartbeat() { touchHeartbeat(); return true; },
    pause: () => (activeRunner ? (status = activeRunner.pause() ? 'PAUSED' : status, status === 'PAUSED') : false),
    resume() {
      touchHeartbeat();
      if (activeRunner && activeRunner.resume()) {
        status = 'RUNNING';
        if (pendingSample && !pendingSample.claimedAt && !startTimeoutOnClaim) armSampleTimer(pendingSample);
        return true;
      }
      return false;
    },
    submitReport(sampleId, outcome) {
      touchHeartbeat();
      if (completedIdSet.has(sampleId) || reportedIdSet.has(sampleId)) {
        return { ok: true, duplicate: true, sampleInfo: { sampleId, id: sampleId } };
      }
      const liveResults = activeRunner ? activeRunner.getState().results : [];
      if (liveResults.some((r) => r.id === sampleId)) {
        reportedIdSet.add(sampleId);
        return { ok: true, duplicate: true, sampleInfo: { sampleId, id: sampleId } };
      }
      if (!pendingSample || pendingSample.sampleId !== sampleId) {
        return { ok: false, error: `No active sample matching "${sampleId}"` };
      }
      const target = pendingSample;
      pendingSample = null;
      reportedIdSet.add(sampleId);
      target.resolve(outcome);
      return { ok: true, duplicate: false, sampleInfo: target.sampleInfo };
    },
    getState() {
      const live = activeRunner ? activeRunner.getState().results : [];
      const results = completedResults.concat(live);
      const curBatch = activeRunner ? activeRunner.getState() : null;
      const effectiveStatus = curBatch?.status === 'PAUSED' ? 'PAUSED' : status;
      return {
        manifestId: `${manifestIdPrefix}_b${Math.min(currentBatchIndex + 1, Math.max(1, validBatches.length))}`,
        manifestIdPrefix,
        status: effectiveStatus,
        currentBatchIndex,
        totalBatches: validBatches.length,
        totalSamples,
        completedSamples: results.length,
        currentSample: (effectiveStatus === 'RUNNING' && pendingSample) ? pendingSample.sampleInfo : null,
        results
      };
    }
  };
}
