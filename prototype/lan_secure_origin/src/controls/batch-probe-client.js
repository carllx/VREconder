/**
 * Real iPhone <video> Batch-Probe Client (?mode=batch on /compat-preflight)
 *
 * Implements separate, objective L1 and L2 automated probing:
 * - L1 (l1Verdict): HTTP 206 + loadedmetadata + videoWidth > 0 && videoHeight > 0 + rVFC >= 1
 * - L2 (l2Verdict, runs automatically when verifyL2 !== false and L1 passed):
 *   1. Sustained playback: advancing currentTime + advancing rVFC delta over sustainedTargetSec
 *   2. Midpoint seek recovery: seek to duration * 0.5 (if finite duration > 2s), confirm landed
 *      position near target and >= 1 post-seek rVFC frame
 * Never fabricates subjective audio/comfort acceptance fields.
 */

const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_SUSTAINED_TARGET_SEC = 5.0;
const DEFAULT_SEEK_TIMEOUT_MS = 8000;

async function checkRangeStatus(videoUrl, timeoutMs, { maxRetries = 1, fetchImpl = fetch } = {}) {
  const attemptTimeoutMs = Math.max(1000, Math.min(timeoutMs || 10000, 10000));
  let lastError = null;
  for (let attempt = 1; attempt <= maxRetries + 1; attempt += 1) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), attemptTimeoutMs);
    try {
      const res = await fetchImpl(videoUrl, { headers: { Range: 'bytes=0-1' }, signal: ctrl.signal });
      const status = res.status;
      try { await res.body?.cancel(); } catch {}
      return { rangeStatus: status, rangeOk: status === 206 || status === 200, range206: status === 206, rangeAttempts: attempt, rangeError: null };
    } catch (err) {
      lastError = err?.name === 'AbortError' ? `Range probe timed out after ${attemptTimeoutMs}ms` : (err?.message || 'Range network error');
    } finally {
      clearTimeout(timer);
    }
  }
  return { rangeStatus: 0, rangeOk: false, range206: false, rangeAttempts: maxRetries + 1, rangeError: lastError };
}

function collectDeviceEnv() {
  if (typeof navigator === 'undefined') return null;
  const userAgent = String(navigator.userAgent || '').slice(0, 300) || null;
  const platform = String(navigator.platform || '').slice(0, 80) || null;
  const osMatch = userAgent ? userAgent.match(/OS\s+(\d+[._]\d+(?:[._]\d+)?)/i) : null;
  const isIOS = userAgent ? /iPhone|iPad|iPod/i.test(userAgent) : false;
  return {
    userAgent,
    platform,
    os: isIOS ? 'iOS' : (platform || null),
    osVersion: osMatch ? osMatch[1].replace(/_/g, '.') : null
  };
}

function classifyMediaError(err) {
  const code = Number(err?.code || 0);
  if (code === 1 || code === 2) return 'TRANSPORT_ERROR';
  if (code === 3 || code === 4) return 'DECODE_ERROR';
  return 'UNKNOWN';
}

function round3(n) {
  return Number.isFinite(n) ? Number(n.toFixed(3)) : null;
}

function buildPayload(base) {
  return {
    sampleId: base.sampleId,
    fingerprintId: base.fingerprintId,
    verdict: base.verdict,
    l1Verdict: base.l1Verdict,
    l2Verdict: base.l2Verdict,
    failureCategory: base.verdict === 'PASS_VIDEO' ? null : (base.failureCategory || (base.verdict === 'TIMEOUT' ? 'TIMEOUT' : 'UNKNOWN')),
    rangeStatus: base.rangeStatus,
    rangeOk: base.rangeOk,
    rangeAttempts: base.rangeAttempts ?? 1,
    rangeError: base.rangeError || null,
    metadataLoaded: base.metadataLoaded,
    readyState: base.readyState,
    videoWidth: base.videoWidth,
    videoHeight: base.videoHeight,
    rvfcFrameCount: base.rvfcFrameCount,
    rVFC: base.rvfcFrameCount,
    currentTimeSec: base.currentTimeSec,
    currentTime: base.currentTimeSec,
    durationSec: base.durationSec,
    sustainedPlaySec: base.sustainedPlaySec,
    sustainedRvfcDelta: base.sustainedRvfcDelta,
    seekRecovered: base.seekRecovered,
    seekTargetSec: base.seekTargetSec,
    seekLandedSec: base.seekLandedSec,
    postSeekRvfcDelta: base.postSeekRvfcDelta,
    mediaErrorCode: base.mediaErrorCode,
    deviceEnv: base.deviceEnv,
    errorCode: base.errorCode,
    reason: base.reason
  };
}

function safeResetVideo(videoEl) {
  try {
    videoEl.pause();
    videoEl.removeAttribute?.('src');
    videoEl.load?.();
  } catch {}
}

/**
 * Runs objective L2 verification on an already-playing videoEl that passed L1:
 *   1. Sustained playback (real advancing currentTime + advancing rVFC delta)
 *   2. Midpoint seek recovery (duration * 0.5 when finite duration > 2s)
 */
async function runL2Verification(videoEl, {
  sustainedTargetSec,
  seekTimeoutMs,
  l2TimeoutMs,
  getRvfcCount,
  onProgress
}) {
  const startTimeSec = Number(videoEl.currentTime || 0);
  const startRvfc = getRvfcCount();
  const duration = Number(videoEl.duration);
  const hasFiniteDuration = Number.isFinite(duration) && duration > 0;
  const maxSustainedWaitMs = Math.max(2000, Math.min(l2TimeoutMs, Math.ceil(sustainedTargetSec * 2500) + 2000));

  const sustainedResult = await new Promise((resolve) => {
    let done = false;
    let pollId = null;
    let timerId = null;
    const finish = (ok, reason = null, mediaErrorCode = null) => {
      if (done) return;
      done = true;
      if (pollId) clearInterval(pollId);
      if (timerId) clearTimeout(timerId);
      videoEl.removeEventListener('error', onErr);
      videoEl.removeEventListener('ended', onEnded);
      const elapsed = Math.max(0, Number(videoEl.currentTime || 0) - startTimeSec);
      const rvfcDelta = Math.max(0, getRvfcCount() - startRvfc);
      resolve({ ok, sustainedPlaySec: round3(elapsed), sustainedRvfcDelta: rvfcDelta, reason, mediaErrorCode });
    };
    const check = () => {
      const elapsed = Math.max(0, Number(videoEl.currentTime || 0) - startTimeSec);
      const rvfcDelta = Math.max(0, getRvfcCount() - startRvfc);
      if (typeof onProgress === 'function') {
        onProgress({ phase: 'L2_SUSTAINED', sustainedPlaySec: round3(elapsed), sustainedRvfcDelta: rvfcDelta, currentTimeSec: round3(videoEl.currentTime || 0) });
      }
      if (elapsed >= sustainedTargetSec && rvfcDelta >= 1) finish(true);
    };
    const onEnded = () => {
      const elapsed = Math.max(0, Number(videoEl.currentTime || 0) - startTimeSec);
      const rvfcDelta = Math.max(0, getRvfcCount() - startRvfc);
      const reachedEnd = hasFiniteDuration && elapsed > 0 && Number(videoEl.currentTime || 0) >= duration - 0.5;
      finish(reachedEnd && rvfcDelta >= 1, reachedEnd ? null : 'Video ended before sustained window');
    };
    const onErr = () => {
      const code = videoEl.error ? `MEDIA_ERR_${videoEl.error.code}` : 'MEDIA_ERR';
      finish(false, videoEl.error?.message || 'Video error during L2 sustained playback', code);
    };
    videoEl.addEventListener('error', onErr);
    videoEl.addEventListener('ended', onEnded);
    pollId = setInterval(check, 100);
    timerId = setTimeout(() => {
      const elapsed = Math.max(0, Number(videoEl.currentTime || 0) - startTimeSec);
      const rvfcDelta = Math.max(0, getRvfcCount() - startRvfc);
      finish(false, `Sustained playback incomplete: advanced ${round3(elapsed)}s (target ${sustainedTargetSec}s), rVFC delta=${rvfcDelta}`);
    }, maxSustainedWaitMs);
    check();
  });

  if (!sustainedResult.ok) {
    return {
      l2Verdict: 'L2_FAIL',
      sustainedPlaySec: sustainedResult.sustainedPlaySec,
      sustainedRvfcDelta: sustainedResult.sustainedRvfcDelta,
      seekRecovered: null,
      seekTargetSec: null,
      seekLandedSec: null,
      postSeekRvfcDelta: 0,
      errorCode: sustainedResult.mediaErrorCode || 'L2_SUSTAINED_FAIL',
      mediaErrorCode: sustainedResult.mediaErrorCode,
      reason: sustainedResult.reason
    };
  }

  // Midpoint seek recovery (only when finite duration > 2s)
  if (!hasFiniteDuration || duration <= 2) {
    return {
      l2Verdict: 'L2_PASS',
      sustainedPlaySec: sustainedResult.sustainedPlaySec,
      sustainedRvfcDelta: sustainedResult.sustainedRvfcDelta,
      seekRecovered: null,
      seekTargetSec: null,
      seekLandedSec: null,
      postSeekRvfcDelta: 0,
      errorCode: null,
      mediaErrorCode: null,
      reason: null
    };
  }

  const seekTargetSec = round3(duration * 0.5);
  const toleranceSec = Math.max(2.0, duration * 0.05);
  const seekResult = await new Promise((resolve) => {
    let done = false;
    let seeked = false;
    let rvfcAtSeeked = 0;
    let landedSec = null;
    let pollId = null;
    let timerId = null;

    const finish = (recovered, reason = null, mediaErrorCode = null) => {
      if (done) return;
      done = true;
      if (pollId) clearInterval(pollId);
      if (timerId) clearTimeout(timerId);
      videoEl.removeEventListener('seeked', onSeeked);
      videoEl.removeEventListener('error', onErr);
      const postSeekRvfcDelta = seeked ? Math.max(0, getRvfcCount() - rvfcAtSeeked) : 0;
      resolve({
        seekRecovered: recovered,
        seekTargetSec,
        seekLandedSec: landedSec,
        postSeekRvfcDelta,
        reason,
        mediaErrorCode
      });
    };

    const checkPostSeek = () => {
      if (!seeked) return;
      const postDelta = Math.max(0, getRvfcCount() - rvfcAtSeeked);
      const nearTarget = landedSec !== null && Math.abs(landedSec - seekTargetSec) <= toleranceSec;
      if (typeof onProgress === 'function') {
        onProgress({ phase: 'L2_SEEK', seekTargetSec, seekLandedSec: landedSec, postSeekRvfcDelta: postDelta });
      }
      if (nearTarget && postDelta >= 1) finish(true);
    };

    const onSeeked = () => {
      seeked = true;
      landedSec = round3(Number(videoEl.currentTime || 0));
      rvfcAtSeeked = getRvfcCount();
      if (Math.abs(landedSec - seekTargetSec) > toleranceSec) {
        finish(false, `Seek landed at ${landedSec}s, outside target ${seekTargetSec}s (±${round3(toleranceSec)}s)`);
        return;
      }
      checkPostSeek();
    };

    const onErr = () => {
      const code = videoEl.error ? `MEDIA_ERR_${videoEl.error.code}` : 'MEDIA_ERR';
      finish(false, videoEl.error?.message || 'Video error during L2 seek recovery', code);
    };

    videoEl.addEventListener('seeked', onSeeked);
    videoEl.addEventListener('error', onErr);
    pollId = setInterval(checkPostSeek, 100);
    timerId = setTimeout(() => {
      if (!seeked) finish(false, `Seek to ${seekTargetSec}s timed out after ${seekTimeoutMs}ms`);
      else finish(false, `No post-seek rVFC frame within ${seekTimeoutMs}ms (landed ${landedSec}s)`);
    }, seekTimeoutMs);

    try {
      videoEl.currentTime = seekTargetSec;
    } catch (err) {
      finish(false, err?.message || 'Failed to assign videoEl.currentTime for seek');
    }
  });

  return {
    l2Verdict: seekResult.seekRecovered ? 'L2_PASS' : 'L2_FAIL',
    sustainedPlaySec: sustainedResult.sustainedPlaySec,
    sustainedRvfcDelta: sustainedResult.sustainedRvfcDelta,
    seekRecovered: seekResult.seekRecovered,
    seekTargetSec: seekResult.seekTargetSec,
    seekLandedSec: seekResult.seekLandedSec,
    postSeekRvfcDelta: seekResult.postSeekRvfcDelta,
    errorCode: seekResult.seekRecovered ? null : (seekResult.mediaErrorCode || 'L2_SEEK_FAIL'),
    mediaErrorCode: seekResult.mediaErrorCode,
    reason: seekResult.reason
  };
}

export async function probeSampleVideo(videoEl, sample, options = {}) {
  const { onProgress } = options;
  const sampleId = sample.sampleId || sample.id;
  const fingerprintId = sample.fingerprintId || null;
  const deviceEnv = collectDeviceEnv();
  const baseVideoUrl = sample.streamUrl || `/video?path=${encodeURIComponent(sample.relPath || sampleId)}`;
  const videoUrl = baseVideoUrl.includes('batchProbe=1')
    ? baseVideoUrl
    : `${baseVideoUrl}${baseVideoUrl.includes('?') ? '&' : '?'}batchProbe=1`;
  const timeoutMs = Number(sample.timeoutMs) > 0 ? Number(sample.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const verifyL2 = sample.verifyL2 !== undefined ? sample.verifyL2 !== false : options.verifyL2 !== false;
  const sustainedTargetSec = Number(sample.sustainedTargetSec ?? options.sustainedTargetSec ?? DEFAULT_SUSTAINED_TARGET_SEC);
  const seekTimeoutMs = Number(sample.seekTimeoutMs ?? options.seekTimeoutMs ?? DEFAULT_SEEK_TIMEOUT_MS);
  const l2TimeoutMs = Number(sample.l2TimeoutMs ?? options.l2TimeoutMs ?? Math.max(timeoutMs, Math.ceil(sustainedTargetSec * 2500) + seekTimeoutMs));

  const rangeInfo = await checkRangeStatus(videoUrl, timeoutMs);
  if (!rangeInfo.range206) {
    const isHttp200 = rangeInfo.rangeStatus === 200;
    return buildPayload({
      sampleId,
      fingerprintId,
      verdict: 'FAIL',
      l1Verdict: 'L1_FAIL',
      l2Verdict: 'L2_SKIPPED',
      failureCategory: 'TRANSPORT_ERROR',
      rangeStatus: rangeInfo.rangeStatus,
      rangeOk: rangeInfo.rangeOk,
      metadataLoaded: false,
      readyState: 0,
      videoWidth: 0,
      videoHeight: 0,
      rvfcFrameCount: 0,
      currentTimeSec: 0,
      durationSec: 0,
      sustainedPlaySec: null,
      sustainedRvfcDelta: null,
      seekRecovered: null,
      seekTargetSec: null,
      seekLandedSec: null,
      postSeekRvfcDelta: null,
      mediaErrorCode: null,
      deviceEnv,
      errorCode: isHttp200 ? 'HTTP_200_NOT_206' : `HTTP_${rangeInfo.rangeStatus || 'RANGE_ERR'}`,
      reason: rangeInfo.rangeError || (isHttp200
        ? 'Range probe returned HTTP 200 instead of required HTTP 206 for L1'
        : `Range probe returned HTTP ${rangeInfo.rangeStatus}`)
    });
  }

  return new Promise((resolve) => {
    let settled = false;
    let l1Passed = false;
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
      videoEl.removeEventListener('timeupdate', checkL1Pass);
      videoEl.removeEventListener('error', onError);
      safeResetVideo(videoEl);
    };

    const finish = (opts) => {
      if (settled) return;
      settled = true;
      const currentTimeSec = round3(Number(videoEl.currentTime || 0)) ?? 0;
      const durationSec = Number.isFinite(videoEl.duration) ? round3(videoEl.duration) : 0;
      const payload = buildPayload({
        sampleId,
        fingerprintId,
        verdict: opts.verdict,
        l1Verdict: opts.l1Verdict,
        l2Verdict: opts.l2Verdict,
        failureCategory: opts.failureCategory || null,
        rangeStatus: rangeInfo.rangeStatus,
        rangeOk: rangeInfo.rangeOk,
        metadataLoaded,
        readyState: videoEl.readyState || 0,
        videoWidth: videoEl.videoWidth || 0,
        videoHeight: videoEl.videoHeight || 0,
        rvfcFrameCount,
        currentTimeSec,
        durationSec,
        sustainedPlaySec: opts.sustainedPlaySec ?? null,
        sustainedRvfcDelta: opts.sustainedRvfcDelta ?? null,
        seekRecovered: typeof opts.seekRecovered === 'boolean' ? opts.seekRecovered : null,
        seekTargetSec: opts.seekTargetSec ?? null,
        seekLandedSec: opts.seekLandedSec ?? null,
        postSeekRvfcDelta: opts.postSeekRvfcDelta ?? null,
        mediaErrorCode: opts.mediaErrorCode || null,
        deviceEnv,
        errorCode: opts.errorCode || null,
        reason: opts.reason || null
      });
      cleanup();
      resolve(payload);
    };

    const checkL1Pass = () => {
      if (settled || l1Passed) return;
      const vw = videoEl.videoWidth || 0;
      const vh = videoEl.videoHeight || 0;
      if (typeof onProgress === 'function') {
        onProgress({ phase: 'L1', videoWidth: vw, videoHeight: vh, readyState: videoEl.readyState, networkState: videoEl.networkState, rvfcFrameCount, currentTimeSec: videoEl.currentTime || 0 });
      }
      // Strict L1: HTTP 206 + loadedmetadata + non-zero dimensions + rVFC >= 1
      if (metadataLoaded && vw > 0 && vh > 0 && rvfcFrameCount >= 1) {
        l1Passed = true;
        if (timerId) { clearTimeout(timerId); timerId = null; }
        if (pollId) { clearInterval(pollId); pollId = null; }
        videoEl.removeEventListener('timeupdate', checkL1Pass);

        if (!verifyL2) {
          finish({ verdict: 'PASS_VIDEO', l1Verdict: 'L1_PASS', l2Verdict: 'L2_SKIPPED' });
          return;
        }

        void runL2Verification(videoEl, {
          sustainedTargetSec,
          seekTimeoutMs,
          l2TimeoutMs,
          getRvfcCount: () => rvfcFrameCount,
          onProgress
        }).then((l2) => {
          finish({
            verdict: 'PASS_VIDEO',
            l1Verdict: 'L1_PASS',
            l2Verdict: l2.l2Verdict,
            sustainedPlaySec: l2.sustainedPlaySec,
            sustainedRvfcDelta: l2.sustainedRvfcDelta,
            seekRecovered: l2.seekRecovered,
            seekTargetSec: l2.seekTargetSec,
            seekLandedSec: l2.seekLandedSec,
            postSeekRvfcDelta: l2.postSeekRvfcDelta,
            errorCode: l2.errorCode,
            mediaErrorCode: l2.mediaErrorCode,
            reason: l2.reason
          });
        }).catch((err) => {
          finish({
            verdict: 'PASS_VIDEO',
            l1Verdict: 'L1_PASS',
            l2Verdict: 'UNKNOWN',
            errorCode: 'L2_EXCEPTION',
            reason: err?.message || 'Unexpected error during L2 verification'
          });
        });
      }
    };

    const scheduleRvfc = () => {
      if (settled || typeof videoEl.requestVideoFrameCallback !== 'function') return;
      rvfcHandle = videoEl.requestVideoFrameCallback(() => {
        rvfcFrameCount += 1;
        checkL1Pass();
        if (!settled) scheduleRvfc();
      });
    };

    const onMeta = () => {
      metadataLoaded = true;
      checkL1Pass();
    };

    const onError = () => {
      if (l1Passed) return; // L2 handles its own error listener
      const err = videoEl.error;
      const mediaErrorCode = err ? `MEDIA_ERR_${err.code}` : 'MEDIA_ERR';
      finish({
        verdict: 'FAIL',
        l1Verdict: 'L1_FAIL',
        l2Verdict: 'L2_SKIPPED',
        failureCategory: classifyMediaError(err),
        errorCode: mediaErrorCode,
        mediaErrorCode,
        reason: err?.message || 'Video element error'
      });
    };

    videoEl.addEventListener('loadedmetadata', onMeta);
    videoEl.addEventListener('timeupdate', checkL1Pass);
    videoEl.addEventListener('error', onError);

    timerId = setTimeout(() => finish({
      verdict: 'TIMEOUT',
      l1Verdict: 'UNKNOWN',
      l2Verdict: 'L2_SKIPPED',
      failureCategory: 'TIMEOUT',
      errorCode: 'PROBE_TIMEOUT',
      reason: `Timed out after ${timeoutMs}ms waiting for L1 (HTTP 206 + metadata + dimensions + rVFC >= 1)`
    }), timeoutMs);
    pollId = setInterval(checkL1Pass, 150);
    scheduleRvfc();

    videoEl.muted = true;
    videoEl.playsInline = true;
    videoEl.src = videoUrl;
    videoEl.load?.();
    Promise.resolve(videoEl.play?.()).catch((err) => {
      if (settled || l1Passed) return;
      const name = String(err?.name || '');
      const msg = String(err?.message || '');
      if (name === 'NotAllowedError' || /notallowed|user gesture|autoplay/i.test(msg)) {
        finish({
          verdict: 'FAIL',
          l1Verdict: 'L1_FAIL',
          l2Verdict: 'L2_SKIPPED',
          failureCategory: 'AUTOPLAY_POLICY_BLOCKED',
          errorCode: 'AUTOPLAY_POLICY_BLOCKED',
          reason: msg || 'Playback blocked by autoplay policy'
        });
      }
    });
  });
}

function makeClientExceptionResult(sid, sample, probeErr) {
  return buildPayload({
    sampleId: sid, fingerprintId: sample.fingerprintId || null, verdict: 'FAIL', l1Verdict: 'UNKNOWN', l2Verdict: 'L2_SKIPPED',
    failureCategory: 'UNKNOWN', errorCode: 'CLIENT_PROBE_EXCEPTION', rangeStatus: 0, rangeOk: false, metadataLoaded: false,
    readyState: 0, videoWidth: 0, videoHeight: 0, rvfcFrameCount: 0, currentTimeSec: 0, durationSec: 0,
    sustainedPlaySec: null, sustainedRvfcDelta: null, seekRecovered: null, seekTargetSec: null, seekLandedSec: null,
    postSeekRvfcDelta: null, mediaErrorCode: null, deviceEnv: collectDeviceEnv(), reason: probeErr?.message || 'Client probe exception'
  });
}

export function startBatchProbeClient({
  videoEl, onStateChange, onSampleResult, onTrace, onAuthRequired,
  pollIntervalMs = 1200, verifyL2 = true, sustainedTargetSec = DEFAULT_SUSTAINED_TARGET_SEC,
  fetchImpl = (...args) => fetch(...args), probeImpl = probeSampleVideo
} = {}) {
  let stopped = false, probing = false;
  const reportedIds = new Set(), pendingReports = new Map();
  const trace = (msg, type = 'info') => { if (typeof onTrace === 'function') onTrace(msg, type); };
  async function runBoundedProbe(sample, state) {
    const outerMs = Math.max(20000, Number(sample.timeoutMs || 60000) + 5000);
    let timer = null;
    try {
      return await Promise.race([
        probeImpl(videoEl, sample, { verifyL2, sustainedTargetSec, onProgress: (p) => { if (typeof onStateChange === 'function') onStateChange(state, p); } }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Client probe outer timeout after ${outerMs}ms`)), outerMs); })
      ]);
    } finally { if (timer) clearTimeout(timer); }
  }
  async function tick() {
    if (stopped || probing) return;
    let nextDelay = pollIntervalMs;
    try {
      const res = await fetchImpl('/api/batch-probe/state?hb=1', { cache: 'no-store' });
      if (!res.ok) throw new Error(`State poll HTTP ${res.status}`);
      const state = await res.json();
      if (typeof onStateChange === 'function') onStateChange(state);
      if (state.status === 'COMPLETED') { trace('Batch probe COMPLETED.', 'ok'); stopped = true; return; }
      if (state.status === 'RUNNING' && state.currentSample) {
        const sample = state.currentSample, sid = sample.sampleId || sample.id;
        if (reportedIds.has(sid)) { if (!stopped) setTimeout(tick, pollIntervalMs); return; }
        probing = true;
        try {
          let result = pendingReports.get(sid);
          if (!result) {
            const claimRes = await fetchImpl('/api/batch-probe/claim', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sampleId: sid }) });
            const claimJson = await claimRes.json().catch(() => ({}));
            if (!claimRes.ok || claimJson?.ok !== true) {
              trace(`Claim failed for ${sid} (HTTP ${claimRes.status}): ${claimJson?.error || 'not confirmed'}`, 'warn');
            } else {
              trace(`Probing ${sid} (L1${verifyL2 ? '+L2' : ''})...`, 'info');
              try { result = await runBoundedProbe(sample, state); }
              catch (probeErr) { safeResetVideo(videoEl); result = makeClientExceptionResult(sid, sample, probeErr); }
              if (result.rangeStatus === 401 && typeof onAuthRequired === 'function') onAuthRequired(result);
              pendingReports.set(sid, result);
            }
          }
          if (result) {
            const repRes = await fetchImpl('/api/batch-probe/report', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(result) });
            const repJson = await repRes.json().catch(() => ({}));
            if (!repRes.ok || repJson?.ok !== true) {
              trace(`Report failed for ${sid} (HTTP ${repRes.status}), will retry`, 'warn');
            } else {
              pendingReports.delete(sid); reportedIds.add(sid);
              trace(`${sid} => ${repJson.verdict || result.verdict} [L1=${result.l1Verdict}, L2=${result.l2Verdict}] (${result.videoWidth}x${result.videoHeight}, rVFC=${result.rvfcFrameCount}, sust=${result.sustainedPlaySec ?? '-'}s, seek=${result.seekRecovered ?? '-'})`, repJson.passed ? 'ok' : 'err');
              if (typeof onSampleResult === 'function') onSampleResult(sample, result, repJson);
              nextDelay = 150;
            }
          }
        } finally { probing = false; }
      }
    } catch (err) { trace(`Poll/report error: ${err.message}`, 'warn'); }
    if (!stopped) setTimeout(tick, nextDelay);
  }
  trace('Batch Probe Client started. Polling /api/batch-probe/state...', 'info');
  let wakeSentinel = null;
  const keepAwake = async () => {
    try {
      if (typeof navigator !== 'undefined' && 'wakeLock' in navigator && document?.visibilityState === 'visible' && (!wakeSentinel || wakeSentinel.released)) {
        wakeSentinel = await navigator.wakeLock.request('screen');
        wakeSentinel.addEventListener?.('release', () => { wakeSentinel = null; });
        trace('Screen Wake Lock active (常亮已开启).', 'ok');
      }
    } catch {}
  };
  void keepAwake();
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', () => { if (!stopped && document.visibilityState === 'visible') void keepAwake(); });
  if (typeof window !== 'undefined') window.addEventListener('touchstart', () => { if (!stopped) void keepAwake(); }, { passive: true });
  void tick();
  return { stop() { stopped = true; try { wakeSentinel?.release?.(); } catch {} }, isProbing: () => probing, hasReported: (id) => reportedIds.has(id) };
}
