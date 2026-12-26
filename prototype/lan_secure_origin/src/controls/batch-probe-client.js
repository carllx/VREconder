/**
 * Real iPhone <video> Batch-Probe Client (?mode=batch on /compat-preflight)
 * Polls GET /api/batch-probe/state, probes each sample via /video?path=...,
 * verifies range + metadata + non-zero dimensions + rVFC/currentTime,
 * and posts results to POST /api/batch-probe/report until COMPLETED.
 */

const DEFAULT_TIMEOUT_MS = 15000;

async function checkRangeStatus(videoUrl, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.min(timeoutMs, 5000));
  try {
    const res = await fetch(videoUrl, { headers: { Range: 'bytes=0-1' }, signal: ctrl.signal });
    const status = res.status;
    try { await res.body?.cancel(); } catch {}
    return { rangeStatus: status, rangeOk: status === 206 || status === 200 };
  } catch (err) {
    return { rangeStatus: 0, rangeOk: false, rangeError: err.message };
  } finally {
    clearTimeout(timer);
  }
}

export async function probeSampleVideo(videoEl, sample, { onProgress } = {}) {
  const sampleId = sample.sampleId || sample.id;
  const baseVideoUrl = sample.streamUrl || `/video?path=${encodeURIComponent(sample.relPath || sampleId)}`;
  const videoUrl = baseVideoUrl.includes('batchProbe=1')
    ? baseVideoUrl
    : `${baseVideoUrl}${baseVideoUrl.includes('?') ? '&' : '?'}batchProbe=1`;
  const timeoutMs = Number(sample.timeoutMs) > 0 ? Number(sample.timeoutMs) : DEFAULT_TIMEOUT_MS;

  const rangeInfo = await checkRangeStatus(videoUrl, timeoutMs);
  if (!rangeInfo.rangeOk) {
    return {
      sampleId,
      verdict: 'FAIL',
      rangeStatus: rangeInfo.rangeStatus,
      rangeOk: false,
      metadataLoaded: false,
      readyState: 0,
      videoWidth: 0,
      videoHeight: 0,
      rvfcFrameCount: 0,
      currentTimeSec: 0,
      durationSec: 0,
      errorCode: `HTTP_${rangeInfo.rangeStatus || 'RANGE_ERR'}`,
      reason: rangeInfo.rangeError || `Range probe returned HTTP ${rangeInfo.rangeStatus}`
    };
  }

  return new Promise((resolve) => {
    let settled = false;
    let metadataLoaded = false;
    let rvfcFrameCount = 0;
    let rvfcHandle = null;
    let timerId = null;
    let pollId = null;

    const cleanup = () => {
      if (timerId) clearTimeout(timerId);
      if (pollId) clearInterval(pollId);
      if (rvfcHandle !== null && typeof videoEl.cancelVideoFrameCallback === 'function') {
        try { videoEl.cancelVideoFrameCallback(rvfcHandle); } catch {}
      }
      videoEl.removeEventListener('loadedmetadata', onMeta);
      videoEl.removeEventListener('timeupdate', checkPass);
      videoEl.removeEventListener('error', onError);
      try {
        videoEl.pause();
        videoEl.removeAttribute('src');
        videoEl.load();
      } catch {}
    };

    const finish = (verdict, errorCode = null, reason = null) => {
      if (settled) return;
      settled = true;
      const payload = {
        sampleId,
        verdict,
        rangeStatus: rangeInfo.rangeStatus,
        rangeOk: rangeInfo.rangeOk,
        metadataLoaded,
        readyState: videoEl.readyState || 0,
        videoWidth: videoEl.videoWidth || 0,
        videoHeight: videoEl.videoHeight || 0,
        rvfcFrameCount,
        currentTimeSec: Number((videoEl.currentTime || 0).toFixed(3)),
        durationSec: Number.isFinite(videoEl.duration) ? Number(videoEl.duration.toFixed(3)) : 0,
        errorCode,
        reason
      };
      cleanup();
      resolve(payload);
    };

    const checkPass = () => {
      if (settled) return;
      const vw = videoEl.videoWidth || 0;
      const vh = videoEl.videoHeight || 0;
      const ct = videoEl.currentTime || 0;
      if (typeof onProgress === 'function') {
        onProgress({ videoWidth: vw, videoHeight: vh, readyState: videoEl.readyState, networkState: videoEl.networkState, rvfcFrameCount, currentTimeSec: ct });
      }
      if (metadataLoaded && vw > 0 && vh > 0 && (rvfcFrameCount > 0 || ct > 0.2)) {
        finish('PASS_VIDEO');
      }
    };

    const scheduleRvfc = () => {
      if (settled || typeof videoEl.requestVideoFrameCallback !== 'function') return;
      rvfcHandle = videoEl.requestVideoFrameCallback(() => {
        rvfcFrameCount += 1;
        checkPass();
        if (!settled) scheduleRvfc();
      });
    };

    const onMeta = () => {
      metadataLoaded = true;
      checkPass();
    };

    const onError = () => {
      const err = videoEl.error;
      finish('FAIL', err ? `MEDIA_ERR_${err.code}` : 'MEDIA_ERR', err?.message || 'Video element error');
    };

    videoEl.addEventListener('loadedmetadata', onMeta);
    videoEl.addEventListener('timeupdate', checkPass);
    videoEl.addEventListener('error', onError);

    timerId = setTimeout(() => finish('TIMEOUT', 'PROBE_TIMEOUT', `Timed out after ${timeoutMs}ms`), timeoutMs);
    pollId = setInterval(checkPass, 150);
    scheduleRvfc();

    videoEl.muted = true;
    videoEl.playsInline = true;
    videoEl.src = videoUrl;
    videoEl.load();
    videoEl.play().catch(() => {});
  });
}

export function startBatchProbeClient({
  videoEl,
  onStateChange,
  onSampleResult,
  onTrace,
  pollIntervalMs = 1200
} = {}) {
  let stopped = false;
  let probing = false;
  const reportedIds = new Set();

  const trace = (msg, type = 'info') => {
    if (typeof onTrace === 'function') onTrace(msg, type);
  };

  async function tick() {
    if (stopped || probing) return;
    try {
      const res = await fetch('/api/batch-probe/state', { cache: 'no-store' });
      const state = await res.json();
      if (typeof onStateChange === 'function') onStateChange(state);

      if (state.status === 'COMPLETED') {
        trace('Batch probe COMPLETED.', 'ok');
        stopped = true;
        return;
      }

      if (state.status === 'RUNNING' && state.currentSample) {
        const sample = state.currentSample;
        const sid = sample.sampleId || sample.id;
        if (reportedIds.has(sid)) return;

        probing = true;
        trace(`Probing ${sid} (${sample.relPath || sample.streamUrl})...`, 'info');
        const result = await probeSampleVideo(videoEl, sample, {
          onProgress: (p) => {
            if (typeof onStateChange === 'function') onStateChange(state, p);
          }
        });
        reportedIds.add(sid);

        const repRes = await fetch('/api/batch-probe/report', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(result)
        });
        const repJson = await repRes.json();
        trace(`${sid} => ${repJson.verdict || result.verdict} (${result.videoWidth}x${result.videoHeight}, rVFC=${result.rvfcFrameCount}, t=${result.currentTimeSec}s)`, repJson.passed ? 'ok' : 'err');
        if (typeof onSampleResult === 'function') onSampleResult(sample, result, repJson);
        probing = false;
        if (!stopped) setTimeout(tick, 150);
        return;
      }
    } catch (err) {
      probing = false;
      trace(`Poll/report error: ${err.message}`, 'warn');
    }
    if (!stopped) setTimeout(tick, pollIntervalMs);
  }

  trace('Batch Probe Client started. Polling /api/batch-probe/state...', 'info');
  void tick();

  return {
    stop() {
      stopped = true;
    }
  };
}
