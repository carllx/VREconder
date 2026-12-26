import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runDryRunInventory } from '../normalization/inventory-scanner.mjs';
import { NormalizationEngine } from '../normalization/normalization-engine.mjs';
import { DeviceProbeCache, hydrateDeviceProbeCacheFromRegistry } from '../preflight/device-probe-cache.mjs';
import { preflightIncomingMedia } from '../preflight/intake-preflight.mjs';
import { getMediaFingerprint } from '../normalization/fingerprint.mjs';
import { recordIncident } from '../telemetry/incident-store.mjs';
import { isLoopbackIp } from './cert-helper.mjs';
import { createMultiBatchProbeSession, createRemoteBatchProbeSession } from './batch-probe-runner.mjs';
import { loadHealthRegistry, recordHealthResult } from '../health/media-health-store.mjs';

const PROTOTYPE_BASE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const probeCache = new DeviceProbeCache();
const engine = new NormalizationEngine({ executionEnabled: false });
const admissionCache = new Map();
let activeBatchSession = null;

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-cache, no-store' });
  res.end(JSON.stringify(data));
  return true;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

export function hydrateAdmissionFromRegistry(options = {}) {
  const targetCache = options.probeCache || probeCache;
  const stats = hydrateDeviceProbeCacheFromRegistry({
    probeCache: targetCache,
    baseDir: options.baseDir || PROTOTYPE_BASE_DIR,
    factsCachePath: options.factsCachePath,
    clientFamily: options.clientFamily
  });
  if (targetCache === probeCache) {
    admissionCache.clear();
  }
  return stats;
}

try {
  const initStats = hydrateAdmissionFromRegistry();
  if (initStats.imported > 0 || initStats.invalidated > 0) {
    console.log(`[PreflightRouter] Hydrated ${initStats.imported} PASS_VIDEO records from media_health_registry.jsonl (invalidated: ${initStats.invalidated})`);
  }
} catch (err) {
  console.warn('[PreflightRouter] Failed to hydrate probe cache from registry:', err.message);
}

export { hydrateDeviceProbeCacheFromRegistry };

/**
 * Check if a file is admitted for Safari playback based on Issue #21 compatibility authority.
 * Keyed in-memory by file fingerprint (canonicalPath, size, mtimeMs).
 *
 * @param {string} filePath
 * @param {object} [options]
 * @returns {Promise<{ allowed: boolean, classification: string, reason: string, matchedEnvelopeId: string | null, allowedNextActions: string[] }>}
 */
export async function checkPlaybackAdmission(filePath, options = {}) {
  if (!filePath || !fs.existsSync(filePath)) {
    return {
      allowed: false,
      classification: 'UNREADABLE_MEDIA',
      reason: 'File not found or unreadable',
      matchedEnvelopeId: null,
      allowedNextActions: []
    };
  }

  const fp = getMediaFingerprint(filePath);
  if (!fp) {
    return {
      allowed: false,
      classification: 'UNREADABLE_MEDIA',
      reason: 'Could not generate fingerprint for file',
      matchedEnvelopeId: null,
      allowedNextActions: []
    };
  }

  const activeProbeCache = options.probeCache || probeCache;
  const clientFamily = options.clientFamily || 'safari-ios';
  const useAdmissionCache = !options.probeCache && !options.bypassAdmissionCache;

  if (useAdmissionCache && admissionCache.has(fp.fingerprintId)) {
    return admissionCache.get(fp.fingerprintId);
  }

  try {
    const decision = await preflightIncomingMedia(fp.canonicalPath, { probeCache: activeProbeCache, clientFamily });
    const allowed = Boolean(decision && decision.mayPromoteToVrReady);
    const result = {
      allowed,
      classification: (decision && decision.classification) || 'UNKNOWN',
      reason: (decision && decision.reason) || 'No policy reason provided',
      matchedEnvelopeId: (decision && decision.matchedEnvelopeId) || null,
      allowedNextActions: (decision && decision.allowedNextActions) || []
    };
    if (useAdmissionCache) {
      admissionCache.set(fp.fingerprintId, result);
    }

    if (!allowed) {
      try {
        recordIncident({
          eventType: 'PLAYBACK_ADMISSION_DENIED',
          severity: 'WARN',
          fingerprintId: fp.fingerprintId,
          localMediaName: path.basename(filePath),
          localMediaPath: filePath,
          classification: result.classification,
          reason: result.reason,
          matchedEnvelopeId: result.matchedEnvelopeId,
          allowedNextActions: result.allowedNextActions,
          occurrenceSource: 'server_admission_gate'
        });
      } catch (logErr) {
        console.warn('[PreflightRouter] Failed to persist denied admission incident:', logErr.message);
      }
    }

    return result;
  } catch (err) {
    const errResult = {
      allowed: false,
      classification: 'PREFLIGHT_ERROR',
      reason: err.message || 'Error executing preflight check',
      matchedEnvelopeId: null,
      allowedNextActions: []
    };
    try {
      recordIncident({
        eventType: 'PREFLIGHT_ERROR',
        severity: 'ERROR',
        fingerprintId: fp ? fp.fingerprintId : null,
        localMediaName: path.basename(filePath),
        localMediaPath: filePath,
        classification: 'PREFLIGHT_ERROR',
        reason: err.message || 'Error executing preflight check',
        matchedEnvelopeId: null,
        allowedNextActions: [],
        occurrenceSource: 'server_admission_gate'
      });
    } catch (_) {}
    return errResult;
  }
}

export function clearAdmissionCache() {
  admissionCache.clear();
}

// Initialize engine asynchronously on startup
export const engineInitPromise = engine.initialize().then(initResult => {
  console.log(`[NormalizationEngine] Startup initialization complete. Status: ${initResult.status}`);
  return initResult;
}).catch(err => {
  console.error(`[NormalizationEngine] Startup initialization error:`, err);
  return { ok: false, status: 'INITIALIZATION_FAILED', error: err.message };
});

export function setActiveBatchProbeSession(session) {
  activeBatchSession = session || null;
  return activeBatchSession;
}

export function getActiveBatchProbeSession() {
  return activeBatchSession;
}

function buildReportOutcome(p, req, finalVerdict, metaOk, rangeOk, vw, vh, rvfc, curT) {
  const decode = p.decode && typeof p.decode === 'object' ? p.decode : {};
  const deviceEnv = p.deviceEnv && typeof p.deviceEnv === 'object'
    ? p.deviceEnv
    : (req.headers['user-agent'] ? { userAgent: String(req.headers['user-agent']).slice(0, 300) } : null);
  return {
    verdict: finalVerdict,
    errorCode: p.errorCode || null,
    errorMessage: p.reason || p.errorMessage || null,
    failureCategory: p.failureCategory || null,
    mediaErrorCode: p.mediaErrorCode || null,
    l1Verdict: p.l1Verdict ?? null,
    l2Verdict: p.l2Verdict ?? null,
    sustainedPlaySec: p.sustainedPlaySec ?? null,
    sustainedRvfcDelta: p.sustainedRvfcDelta ?? null,
    seekRecovered: typeof p.seekRecovered === 'boolean' ? p.seekRecovered : null,
    seekTargetSec: p.seekTargetSec ?? null,
    seekLandedSec: p.seekLandedSec ?? null,
    postSeekRvfcDelta: p.postSeekRvfcDelta ?? null,
    deviceEnv,
    fingerprintId: p.fingerprintId || null,
    videoWidth: vw || decode.videoWidth || 0,
    videoHeight: vh || decode.videoHeight || 0,
    rvfcFrameCount: rvfc || decode.rVFC || 0,
    rVFC: rvfc || decode.rVFC || 0,
    currentTimeSec: curT || decode.currentTime || 0,
    currentTime: curT || decode.currentTime || 0,
    durationSec: Number(p.durationSec ?? decode.durationSec ?? 0),
    readyState: p.readyState ?? decode.readyState ?? null,
    metadataLoaded: metaOk,
    rangeOk,
    rangeStatus: p.rangeStatus ?? null
  };
}

/**
 * Handles Preflight and Normalization API routes.
 * 
 * @param {import('node:http').IncomingMessage} req 
 * @param {import('node:http').ServerResponse} res 
 * @param {string} pathname 
 * @param {string} __dirname 
 * @param {string[]} allowedRoots 
 * @param {Function} [resolveMediaPath]
 * @returns {boolean} true if request was handled
 */
export function handlePreflightRoutes(req, res, pathname, __dirname, allowedRoots, resolveMediaPath) {
  // 1. Static HTML for /compat-preflight
  if (pathname === '/compat-preflight' || pathname === '/compat-preflight.html') {
    const filePath = path.join(__dirname, 'compat-preflight.html');
    if (fs.existsSync(filePath)) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      fs.createReadStream(filePath).pipe(res);
      return true;
    }
  }

  // 2. Preflight structured results ingestion endpoint
  if (pathname === '/api/preflight/report' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const payload = JSON.parse(body);
        payload.receivedAt = new Date().toISOString();
        payload.remoteIp = req.socket.remoteAddress;

        const resultsFile = path.join(__dirname, 'preflight_results.json');
        let records = [];
        if (fs.existsSync(resultsFile)) {
          try {
            const existing = JSON.parse(fs.readFileSync(resultsFile, 'utf8'));
            if (Array.isArray(existing)) {
              records = existing;
            } else if (existing && typeof existing === 'object') {
              if (Array.isArray(existing.history)) {
                records = existing.history;
              } else {
                records = [existing];
              }
            }
          } catch (_) {
            records = [];
          }
        }
        records.push(payload);
        const fileOutput = {
          latest: payload,
          count: records.length,
          history: records
        };
        fs.writeFileSync(resultsFile, JSON.stringify(fileOutput, null, 2), 'utf8');

        // Log formatted report
        console.log(`\n============================================================`);
        console.log(`📋 [Preflight Report Received from ${payload.remoteIp}]`);
        console.log(`   runId: ${payload.runId || '--'} | testType: ${payload.testType || '--'}`);
        console.log(`   User-Agent: ${payload.userAgent || '--'}`);
        if (payload.pairsTested) {
          for (const [id, data] of Object.entries(payload.pairsTested)) {
            console.log(`   * ${data.pairName}: [Original: ${data.original?.canPlay ? 'OK' : 'ERR'}] [HVC1: ${data.derivative?.canPlay ? 'OK' : 'ERR'}] => Verdict: ${data.verdict}`);
          }
        } else if (payload.pair) {
          console.log(`   * ${payload.pair.name}: [Original: ${payload.pair.original?.canPlay ? 'OK' : 'ERR'}] [Derivative: ${payload.pair.derivative?.canPlay ? 'OK' : 'ERR'}] => Verdict: ${payload.pair.verdict}`);
        }
        console.log(`============================================================\n`);

        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, saved: true, runId: payload.runId || null, totalRecords: records.length }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return true;
  }

  // 3. Retrieve preflight report
  if (pathname === '/api/preflight/results' && req.method === 'GET') {
    const resultsFile = path.join(__dirname, 'preflight_results.json');
    let data = { exists: false, results: null };
    if (fs.existsSync(resultsFile)) {
      try {
        data = { exists: true, results: JSON.parse(fs.readFileSync(resultsFile, 'utf8')) };
      } catch (_) {}
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(data, null, 2));
    return true;
  }

  // 4. Dry-run inventory scan
  if (pathname === '/api/normalization/dry-run' && req.method === 'GET') {
    runDryRunInventory(allowedRoots).then(report => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(report, null, 2));
    }).catch(err => {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: err.message }));
    });
    return true;
  }

  // 5. Normalization engine status
  if (pathname === '/api/normalization/status' && req.method === 'GET') {
    let journalEntries = null;
    let journalError = null;
    try {
      journalEntries = engine.journal.readJournal();
    } catch (e) {
      journalError = e.message;
    }

    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      engineStatus: engine.status,
      executionEnabled: engine.executionEnabled,
      isProcessing: engine.isProcessing,
      isPlaybackActive: engine.isPlaybackActive,
      concurrency: engine.concurrency,
      journal: journalEntries,
      journalError
    }, null, 2));
    return true;
  }

  // 6. Real-time Playback status endpoint
  if (pathname === '/api/playback/status' && req.method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-cache, no-store'
    });
    res.end(JSON.stringify({
      isPlaybackActive: engine.isPlaybackActive,
      serverOnline: true,
      timestamp: new Date().toISOString()
    }));
    return true;
  }

  // 7. Real-time Playback SSE events endpoint
  if (pathname === '/api/playback/events' && req.method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'Access-Control-Allow-Origin': '*'
    });
    res.write(': connected\n\n');
    res.write(`data: ${JSON.stringify({ isPlaybackActive: engine.isPlaybackActive, timestamp: new Date().toISOString() })}\n\n`);
    playbackSseClients.add(res);
    req.on('close', () => { playbackSseClients.delete(res); });
    return true;
  }

  // 8. Playback Admission Gate check endpoint (Issue #23)
  if (pathname === '/api/playback-admission' && req.method === 'GET') {
    const parsedUrl = new URL(req.url, 'http://localhost');
    const relParam = parsedUrl.searchParams.get('path');
    if (!relParam) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        allowed: false,
        error: 'Missing path query parameter',
        classification: 'INVALID_REQUEST'
      }));
      return true;
    }

    let resolvedPath = null;
    if (typeof resolveMediaPath === 'function') {
      resolvedPath = resolveMediaPath(relParam);
    } else {
      for (const root of (allowedRoots || [])) {
        const p = path.resolve(root, relParam);
        if (fs.existsSync(p)) {
          resolvedPath = p;
          break;
        }
      }
    }

    if (!resolvedPath) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        allowed: false,
        classification: 'UNREADABLE_MEDIA',
        reason: 'File not found in media roots',
        matchedEnvelopeId: null,
        allowedNextActions: []
      }));
      return true;
    }

    checkPlaybackAdmission(resolvedPath).then(decision => {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-cache, no-store'
      });
      res.end(JSON.stringify(decision));
    }).catch(err => {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        allowed: false,
        classification: 'INTERNAL_ERROR',
        reason: err.message
      }));
    });
    return true;
  }

  // 9. Remote iPhone Batch-Probe endpoints
  if (pathname.startsWith('/api/batch-probe/')) {
    if (!isLoopbackIp(req.socket?.remoteAddress) && !req.socket?.encrypted) return sendJson(res, 403, { error: 'Batch probe requires loopback or paired HTTPS' });
    if (pathname === '/api/batch-probe/state' && req.method === 'GET') {
      if (activeBatchSession && typeof activeBatchSession.heartbeat === 'function' && req.url?.includes('hb=1')) activeBatchSession.heartbeat();
      return sendJson(res, 200, { ok: true, ...(activeBatchSession ? activeBatchSession.getState() : { status: 'IDLE', totalSamples: 0, completedSamples: 0, currentSample: null, results: [] }) });
    }
    if (pathname === '/api/batch-probe/client-start' && req.method === 'POST') {
      if (!activeBatchSession) return sendJson(res, 409, { ok: false, error: 'No active batch probe session' });
      if (typeof activeBatchSession.startByClient === 'function') void activeBatchSession.startByClient();
      else if (typeof activeBatchSession.resume === 'function') activeBatchSession.resume();
      setImmediate(() => sendJson(res, 200, { ok: true, ...activeBatchSession.getState() }));
      return true;
    }
    if (pathname === '/api/batch-probe/claim' && req.method === 'POST') {
      readJsonBody(req).then((p) => {
        if (!activeBatchSession) return sendJson(res, 409, { ok: false, error: 'No active batch probe session' });
        const sampleId = String(p.sampleId || p.id || '').trim();
        const r = typeof activeBatchSession.claimSample === 'function' ? activeBatchSession.claimSample(sampleId) : { ok: true, sampleId };
        return sendJson(res, r.ok ? 200 : 409, { ...r, ...activeBatchSession.getState() });
      }).catch(err => sendJson(res, 400, { ok: false, error: err.message }));
      return true;
    }
    if ((pathname === '/api/batch-probe/pause' || pathname === '/api/batch-probe/resume') && req.method === 'POST') {
      if (!activeBatchSession) return sendJson(res, 409, { ok: false, error: 'No active batch probe session' });
      const ok = pathname.endsWith('/pause') ? activeBatchSession.pause() : activeBatchSession.resume();
      return sendJson(res, 200, { ok, ...activeBatchSession.getState() });
    }
    if (pathname === '/api/batch-probe/start' && req.method === 'POST') {
      readJsonBody(req).then((p) => {
        const baseDir = p.registryBaseDir ? path.resolve(p.registryBaseDir) : PROTOTYPE_BASE_DIR;
        if (Array.isArray(p.batches)) {
          activeBatchSession = createMultiBatchProbeSession({
            batches: p.batches, manifestIdPrefix: p.manifestIdPrefix || p.manifestId || 'priority_probe',
            registryBaseDir: baseDir, defaultTimeoutMs: p.timeoutMs,
            resumeFromCheckpoint: p.resumeFromCheckpoint !== false, resolveMediaPath, getFingerprint: getMediaFingerprint
          });
        } else {
          if (!Array.isArray(p.items)) return sendJson(res, 400, { ok: false, error: 'items or batches array is required' });
          activeBatchSession = createRemoteBatchProbeSession({
            items: p.items, manifestId: p.manifestId, timeoutMs: p.timeoutMs, maxSamples: p.maxSamples || 8,
            registryBaseDir: baseDir, loadRegistry: loadHealthRegistry, resolveMediaPath, getFingerprint: getMediaFingerprint
          });
        }
        void activeBatchSession.start();
        return sendJson(res, 200, { ok: true, ...activeBatchSession.getState() });
      }).catch(err => sendJson(res, 400, { ok: false, error: err.message }));
      return true;
    }
    if (pathname === '/api/batch-probe/report' && req.method === 'POST') {
      readJsonBody(req).then((p) => {
        if (!activeBatchSession) return sendJson(res, 409, { ok: false, error: 'No active batch probe session' });
        const sampleId = String(p.sampleId || p.id || '').trim();
        if (!sampleId) return sendJson(res, 400, { ok: false, error: 'Missing sampleId' });
        const vw = Number(p.videoWidth ?? p.decode?.videoWidth ?? 0);
        const vh = Number(p.videoHeight ?? p.decode?.videoHeight ?? 0);
        const rvfc = Number(p.rvfcFrameCount ?? p.rVFC ?? p.decode?.rVFC ?? 0);
        const curT = Number(p.currentTimeSec ?? p.currentTime ?? p.decode?.currentTime ?? 0);
        const rangeOk = p.rangeOk === true || Number(p.rangeStatus) === 206 || Number(p.rangeStatus) === 200;
        const metaOk = p.metadataLoaded === true || Number(p.readyState ?? p.decode?.readyState) >= 1;
        const rawV = String(p.verdict || '').trim().toUpperCase();
        const passOk = rawV === 'PASS_VIDEO' && rangeOk && metaOk && vw > 0 && vh > 0 && (rvfc > 0 || curT > 0.2);
        const finalVerdict = passOk ? 'PASS_VIDEO' : (rawV === 'TIMEOUT' ? 'TIMEOUT' : 'FAIL');
        const outcome = buildReportOutcome(p, req, finalVerdict, metaOk, rangeOk, vw, vh, rvfc, curT);
        const sub = activeBatchSession.submitReport(sampleId, outcome);
        if (!sub.ok) return sendJson(res, 409, { ok: false, error: sub.error });
        if (sub.duplicate) {
          return sendJson(res, 200, { ok: true, duplicate: true, verdict: finalVerdict, passed: passOk, sampleId, ...activeBatchSession.getState() });
        }
        const info = sub.sampleInfo || {};
        const resolved = info.filePath || (info.relPath && typeof resolveMediaPath === 'function' ? resolveMediaPath(info.relPath) : null);
        const fpId = info.fingerprintId || outcome.fingerprintId || (resolved ? getMediaFingerprint(resolved)?.fingerprintId : null);
        const targetBaseDir = activeBatchSession.registryBaseDir || PROTOTYPE_BASE_DIR;
        const rec = recordHealthResult({
          fingerprintId: fpId || sampleId, neutralId: sampleId, filePath: resolved || info.relPath || sampleId,
          probeVerdict: finalVerdict, finalHealthState: passOk ? 'HEALTHY_DIRECT' : 'DEVICE_PROBE_FAILED',
          deviceContext: {
            videoWidth: outcome.videoWidth, videoHeight: outcome.videoHeight,
            ...(rvfc > 0 ? { rvfcFrameCount: rvfc } : (passOk ? {} : { rvfcFrameCount: 0 })),
            currentTimeSec: outcome.currentTimeSec, durationSec: outcome.durationSec,
            rangeStatus: outcome.rangeStatus, errorCode: outcome.errorCode, mediaErrorCode: outcome.mediaErrorCode,
            failureCategory: outcome.failureCategory, reason: outcome.errorMessage,
            l1Verdict: outcome.l1Verdict, l2Verdict: outcome.l2Verdict,
            sustainedPlaySec: outcome.sustainedPlaySec, sustainedRvfcDelta: outcome.sustainedRvfcDelta,
            seekRecovered: outcome.seekRecovered, seekTargetSec: outcome.seekTargetSec,
            seekLandedSec: outcome.seekLandedSec, postSeekRvfcDelta: outcome.postSeekRvfcDelta,
            deviceEnv: outcome.deviceEnv, userAgent: req.headers['user-agent'] || ''
          }
        }, targetBaseDir);
        if (fpId) {
          const isIsolated = path.resolve(targetBaseDir).toLowerCase() !== path.resolve(PROTOTYPE_BASE_DIR).toLowerCase();
          const targetProbeCache = isIsolated
            ? new DeviceProbeCache(path.join(targetBaseDir, 'device_probe_cache.json'))
            : probeCache;
          if (passOk) targetProbeCache.set(fpId, { canPlay: true, videoWidth: vw, videoHeight: vh, rvfcFrameCount: rvfc || 1, currentTimeSec: curT, source: 'batch_probe_report', probeTimestamp: rec.timestamp }, 'safari-ios');
          else targetProbeCache.delete(fpId, 'safari-ios');
          if (!isIsolated) admissionCache.delete(fpId);
        }
        return sendJson(res, 200, { ok: true, verdict: finalVerdict, passed: passOk, sampleId, ...activeBatchSession.getState() });
      }).catch(err => sendJson(res, 400, { ok: false, error: err.message }));
      return true;
    }
  }

  return false;
}

const playbackSseClients = new Set();

export function notifyPlaybackChange(activeStreamCount, isActive) {
  const payload = JSON.stringify({
    isPlaybackActive: !!isActive,
    activeStreamCount: activeStreamCount || 0,
    timestamp: new Date().toISOString()
  });
  const msg = `data: ${payload}\n\n`;
  for (const client of playbackSseClients) {
    try {
      client.write(msg);
    } catch (_) {
      playbackSseClients.delete(client);
    }
  }
}

export function isActiveBatchProbeTarget(targetPath) {
  if (!activeBatchSession || !targetPath) return false;
  const st = activeBatchSession.getState();
  if (!st || st.status !== 'RUNNING' || !st.currentSample) return false;
  const curPath = st.currentSample.filePath || st.currentSample.fullPath || '';
  if (!curPath) return false;
  return path.resolve(curPath).toLowerCase() === path.resolve(targetPath).toLowerCase();
}

export function getEngineInstance() {
  return engine;
}

