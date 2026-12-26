// ==========================================
// Application Bootstrap & Main Loop Entry
// ==========================================
import { state, showFeedbackToast, isStandalone } from './core/state.js';
import { initOrientationListeners, updateScreenOrientation, cameraMat3 } from './core/orientation.js';
import { startRecenterCalibration } from './core/recenter.js';
import { VRRenderer } from './render/vr-renderer.js';
import { DiagnosticOverlay } from './render/diagnostic-overlay.js';
import { MediaController } from './media/playback.js';
import { CommandModel } from './controls/command-model.js';
import { GazeEngine } from './controls/gaze-engine.js';
import { renderStereoUI, isStereoUIVisible } from './controls/stereo-ui.js';
import { telemetry, perfTelemetry, stallDetector } from './telemetry/telemetry.js';
import { initAudioContext } from './controls/audio-haptics.js';
import { profileStorage, computeMediaFingerprint, getEffectiveViewerProfile } from './core/projection-profile.js';
import { CalibrationUI } from './controls/calibration-ui.js';
import { ControllerInputProbe, setRemoteLogFunction } from './controls/controller-input-probe.js';
import { PilotQueueClient, mountPilotDebugBar } from './media/pilot-queue-client.js';
import { WatchEventCollector } from './media/watch-event-collector.js';
import { createPilotDiagnostics } from './telemetry/pilot-diagnostics.js';

// Global error handlers & Remote Diagnostics
export function remoteLog(level, message, data = null) {
  fetch('/api/log', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ level, message, data, url: location.href, time: new Date().toISOString() })
  }).catch(() => {});
}
setRemoteLogFunction(remoteLog);

// Stall Telemetry Snapshot Subscriber
stallDetector.onSnapshot((snap) => {
  const phase = snap.phase;
  const dur = snap.stallDurationMs || snap.elapsedMs || 0;
  const rVFCInfo = snap.rvfc ? `rVFC(mediaTime:${snap.rvfc.lastRvfcMediaTime}, frames:${snap.rvfc.lastPresentedFrames})` : '--';
  const bufInfo = snap.mediaState ? `Ready:${snap.mediaState.readyState} Net:${snap.mediaState.networkState} BufAhead:${snap.mediaState.bufferAheadSec}s CurTime:${snap.mediaState.currentTime}s` : '--';
  console.warn(`[STALL ${phase}] dur:${dur}ms | ${rVFCInfo} | ${bufInfo}`);
  remoteLog('WARN', `STALL_${phase}`, snap);
});

function getDiagnosticContext() {
  const v = typeof document !== 'undefined' ? document.getElementById('sourceVideo') : null;
  return {
    activeStage: state.calibrationStage,
    inVR: Boolean(state.inVR),
    hasVideoSrc: Boolean(v && (v.currentSrc || (typeof v.getAttribute === 'function' && v.getAttribute('src')))),
    wakeLockActive: Boolean(wakeLockSentinel && !wakeLockSentinel.released)
  };
}

function showError(msg, data = null) {
  const banner = document.getElementById('errorBanner');
  if (banner) {
    banner.style.display = 'block';
    banner.textContent = 'Error: ' + msg;
  }
  remoteLog('ERROR', msg, data || getDiagnosticContext());
  console.error(msg);
}

export function clearErrorBanner(reason = '') {
  const banner = typeof document !== 'undefined' ? document.getElementById('errorBanner') : null;
  if (!banner) return false;
  const wasVisible = banner.style.display === 'block' || Boolean(banner.textContent);
  banner.style.display = 'none';
  banner.textContent = '';
  if (wasVisible && reason) remoteLog('INFO', 'ERROR_BANNER_CLEARED', { reason, ...getDiagnosticContext() });
  return wasVisible;
}

window.onerror = (msg, url, line, col, err) => {
  const ctx = getDiagnosticContext();
  if (msg === 'Script error.' && !url && !line && !col) {
    remoteLog('WARN', 'MASKED_SCRIPT_ERROR', { ...ctx, hasErrorObj: Boolean(err) });
    return;
  }
  showError(`${msg} (${url || ''}:${line || 0}:${col || 0})`, { ...ctx, stack: err ? err.stack : null });
};
window.onunhandledrejection = (e) => {
  const reason = e && e.reason ? (e.reason.message || e.reason.stack || String(e.reason)) : 'Unhandled rejection';
  showError(reason, { kind: 'UNHANDLED_REJECTION', ...getDiagnosticContext() });
};

// Screen Wake Lock API & Screen Sleep Prevention Lifecycle
let wakeLockSentinel = null;
let isRequestingWakeLock = false;
let wakeLockRetryTimer = null;
let wakeLockRetryCount = 0;
const MAX_WAKE_LOCK_RETRIES = 5;

export async function requestWakeLock(reason = 'startup') {
  if (!('wakeLock' in navigator)) { remoteLog('WARN', 'WAKE_LOCK_UNSUPPORTED', { reason }); return false; }
  if (document.visibilityState !== 'visible' || (wakeLockSentinel && !wakeLockSentinel.released) || isRequestingWakeLock) {
    return Boolean(wakeLockSentinel && !wakeLockSentinel.released);
  }

  isRequestingWakeLock = true;
  try {
    const sentinel = await navigator.wakeLock.request('screen');
    wakeLockSentinel = sentinel;
    wakeLockRetryCount = 0;
    if (wakeLockRetryTimer) {
      clearTimeout(wakeLockRetryTimer);
      wakeLockRetryTimer = null;
    }
    const eventName = (reason === 'visibilitychange' || reason === 'system_release_reacquire')
      ? 'WAKE_LOCK_REACQUIRED'
      : 'WAKE_LOCK_ACQUIRED';
    remoteLog('INFO', eventName, { reason, stage: state.calibrationStage, inVR: state.inVR });

    sentinel.addEventListener('release', () => {
      remoteLog('INFO', 'WAKE_LOCK_RELEASED', { reason: 'sentinel_release', stage: state.calibrationStage });
      wakeLockSentinel = null;
      if (document.visibilityState === 'visible' && wakeLockRetryCount < MAX_WAKE_LOCK_RETRIES) {
        wakeLockRetryCount++;
        const delay = Math.min(1000 * Math.pow(1.5, wakeLockRetryCount - 1), 5000);
        if (wakeLockRetryTimer) clearTimeout(wakeLockRetryTimer);
        wakeLockRetryTimer = setTimeout(() => {
          requestWakeLock('system_release_reacquire');
        }, delay);
      }
    });

    return true;
  } catch (err) {
    const errMsg = err.name ? `${err.name}: ${err.message}` : String(err);
    remoteLog('WARN', 'WAKE_LOCK_ERROR', { error: errMsg, reason, stage: state.calibrationStage });
    return false;
  } finally {
    isRequestingWakeLock = false;
  }
}

if ('wakeLock' in navigator) remoteLog('INFO', 'WAKE_LOCK_SUPPORTED', { supported: true });
else remoteLog('WARN', 'WAKE_LOCK_UNSUPPORTED', { supported: false });

// Request on initial script execution
requestWakeLock('initial_load');

// Request on any user interaction (to satisfy iOS Safari user-gesture requirement if necessary)
const onUserGestureForWakeLock = () => {
  if (!wakeLockSentinel || wakeLockSentinel.released) requestWakeLock('user_gesture');
  if (autoplayMutedFallback) attemptUnmuteAndPlay('gesture_recovery');
};
window.addEventListener('touchstart', onUserGestureForWakeLock, { passive: true });
window.addEventListener('click', onUserGestureForWakeLock, { passive: true });

// Visibility change handler (reacquire when returning to foreground, clean up when backgrounded)
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState === 'visible') {
    wakeLockRetryCount = 0;
    await requestWakeLock('visibilitychange');
  } else {
    if (wakeLockRetryTimer) { clearTimeout(wakeLockRetryTimer); wakeLockRetryTimer = null; }
    if (wakeLockSentinel) { try { await wakeLockSentinel.release(); } catch (e) {} wakeLockSentinel = null; }
  }
});

// DOM Elements
const glCanvas = document.getElementById('glCanvas');
const uiCanvas = document.getElementById('uiCanvas');
const uiCtx = uiCanvas.getContext('2d');
const stageBanner = document.getElementById('stageBanner');
const vrFloatingBar = document.getElementById('vrFloatingBar');
const video = document.getElementById('sourceVideo');
const btnEnterVR = document.getElementById('btnEnterVR');
const btnVrReset = document.getElementById('btnVrReset');
const btnVrExit = document.getElementById('btnVrExit');
const btnToggleSound = document.getElementById('btnToggleSound');
const btnStageSound = document.getElementById('btnStageSound');
let autoplayMutedFallback = false;

const updateSoundButtons = () => {
  const label = (video && !video.muted) ? '🔊 Sound ON' : '🔇 Muted (Tap for Sound)';
  if (btnToggleSound) btnToggleSound.textContent = label;
  if (btnStageSound) btnStageSound.textContent = label;
};

const logAudioState = (event, extra = {}) => remoteLog('INFO', 'AUDIO_STATE', {
  event, muted: Boolean(video?.muted), defaultMuted: Boolean(video?.defaultMuted),
  volume: video ? video.volume : null, audioTrackCount: video?.audioTracks?.length ?? null,
  autoplayMutedFallback, ...extra
});

function attemptUnmuteAndPlay(reason = 'user_gesture') {
  if (!video) return;
  initAudioContext();
  video.defaultMuted = false; video.muted = false; video.volume = 1.0;
  autoplayMutedFallback = false;
  updateSoundButtons();
  video.play().then(() => { logAudioState('play_unmuted_ok', { reason }); updateSoundButtons(); }).catch((err) => {
    const playError = err ? `${err.name || 'Error'}: ${err.message || err}` : 'play_rejected';
    autoplayMutedFallback = true; video.muted = true; updateSoundButtons();
    logAudioState('play_rejected_muted_fallback', { reason, playError });
    video.play().catch(e2 => logAudioState('muted_fallback_play_error', { reason, playError, mutedPlayError: e2?.message || String(e2) }));
  });
}

if (video) {
  video.addEventListener('playing', () => { clearErrorBanner('video_playing'); logAudioState('playing'); updateSoundButtons(); });
  video.addEventListener('loadedmetadata', () => { logAudioState('loadedmetadata'); updateSoundButtons(); });
  video.addEventListener('volumechange', updateSoundButtons);
}
updateSoundButtons();

// Instantiate Subsystems
const vrRenderer = new VRRenderer(glCanvas);
const diagnosticOverlay = new DiagnosticOverlay(uiCanvas);
const mediaController = new MediaController(video, null);
mediaController.attachRenderer(vrRenderer);
mediaController.setRemoteLogHook(remoteLog);
const commandModel = new CommandModel(mediaController);
const gazeEngine = new GazeEngine(commandModel, video);
const controllerProbe = new ControllerInputProbe(commandModel);

// Calibration UI Setup
let activeVideoProfile = null;

function onVideoSelected(videoItem) {
  state.temporaryScreenToLensOffset = 0.0;
  const mediaId = computeMediaFingerprint(videoItem);
  activeVideoProfile = profileStorage.getVideoProfile(mediaId, videoItem ? videoItem.name : '');
  calibrationUI.setVideoProfile(activeVideoProfile);
  showFeedbackToast(`Profile loaded: ${activeVideoProfile.projection}`);
}

const calibrationUI = new CalibrationUI({
  storage: profileStorage,
  mediaController: mediaController,
  diagnosticOverlay: diagnosticOverlay,
  vrRenderer: vrRenderer,
  commandModel: commandModel,
  onProfileChanged: (vProfile, hProfile) => {
    activeVideoProfile = vProfile;
  },
  onEnterVR: () => enterVRMode(),
  onExitVR: () => exitVRMode()
});

// Override media selection to automatically load per-video profile
const originalSelectVideo = mediaController.selectVideo.bind(mediaController);
mediaController.selectVideo = async (relPath) => {
  let found = (state.videoList || []).find(v => v.relPath === relPath);
  if (!found) {
    console.warn(`[ProfileStorage] Video item not found in state.videoList for: ${relPath}. Using unverified fallback.`);
    found = { name: relPath.split('/').pop(), relPath: relPath, sizeBytes: 0 };
  }
  onVideoSelected(found);
  const result = await originalSelectVideo(relPath);
  if (result && result.allowed) clearErrorBanner('select_video_allowed');
  return result;
};

const pilotQueueClient = new PilotQueueClient();
let watchCollector = null;
let pilotDiagnostics = null;

function applyQueueToPlayer(items) {
  state.videoList = items;
  if (mediaController.videoSelect) {
    mediaController.videoSelect.innerHTML = '';
    items.forEach((v) => {
      const opt = document.createElement('option');
      opt.value = v.relPath;
      opt.textContent = (v.sizeGB ? `[${v.sizeGB}] ` : '') + v.name;
      mediaController.videoSelect.appendChild(opt);
    });
  }
}

window.__vrePilot = {
  getFrozenQueue: () => pilotQueueClient.getFrozenQueue(),
  refreshQueue: async (opts) => {
    const res = await pilotQueueClient.refreshQueue(opts);
    if (res && res.ok && Array.isArray(res.items) && res.items.length > 0) {
      applyQueueToPlayer(res.items);
    }
    return res;
  },
  getCollectorSnapshot: () => watchCollector ? {
    enabled: watchCollector.enabled,
    sessionId: watchCollector.sessionId,
    assetId: watchCollector.assetId,
    generation: watchCollector.generation,
    seq: watchCollector.seq,
    activeWatchMs: watchCollector.activeWatchMs,
    isOpen: watchCollector.isOpen,
    isPlaying: watchCollector.isPlaying,
    queueLength: watchCollector.getQueueLength()
  } : null
};

// Bootstrap hydration sequence: hydrate server profiles first, then bind initial media
async function bootstrapApp() {
  state.firstFrameTimings.appShellReadyAt = performance.now();
  await profileStorage.loadServerProfiles();
  if (calibrationUI.storage && calibrationUI.storage.activeViewerProfile) {
    calibrationUI.activeViewerProfile = calibrationUI.storage.activeViewerProfile;
  }
  const pilotStatus = await pilotQueueClient.fetchPilotStatus();
  if (pilotStatus && pilotStatus.pilotEnabled === true) {
    pilotDiagnostics = createPilotDiagnostics({
      enabled: true,
      windowObj: window,
      documentObj: document,
      videoElement: video,
      canvasElement: glCanvas,
      getStage: () => state.calibrationStage,
      getContext: getDiagnosticContext
    });
    pilotDiagnostics.install();
    watchCollector = new WatchEventCollector({ enabled: true });
    if (typeof mediaController.attachWatchCollector === 'function') {
      mediaController.attachWatchCollector(watchCollector);
    }
    window.addEventListener('pagehide', () => {
      if (watchCollector) {
        watchCollector.close({ keepalive: true });
        void watchCollector.flush({ keepalive: true });
      }
    });
    mountPilotDebugBar({ queueClient: pilotQueueClient, collector: watchCollector, videoElement: video, mediaController });
    const queueResult = await pilotQueueClient.loadFrozenQueue({ mode: 'BALANCED', seed: 1 });
    if (queueResult && queueResult.ok && Array.isArray(queueResult.items) && queueResult.items.length > 0) {
      applyQueueToPlayer(queueResult.items);
      let started = false;
      for (let qi = 0; qi < queueResult.items.length; qi++) {
        const sel = await mediaController.selectVideo(queueResult.items[qi].relPath);
        if (sel && sel.allowed !== false) { started = true; break; }
      }
      if (!started) showError('当前队列暂无已准入的可播放视频，请等待兼容性修复完成');
    } else if (queueResult && (queueResult.status === 401 || /401|unauthor/i.test(queueResult.error || ''))) {
      showError('设备未配对授权（401），请先在电脑控制台生成配对二维码并扫码打开');
    } else {
      const listRes = await mediaController.loadVideoList();
      if (listRes && listRes.status === 401) {
        showError('设备未配对授权（401），请先在电脑控制台生成配对二维码并扫码打开');
      } else if (!state.videoList || state.videoList.length === 0) {
        showError('当前媒体库暂无可播放视频，请检查 Render 目录');
      }
    }
  } else {
    await mediaController.loadVideoList();
  }
  // Re-bind current active video profile after full hydration
  if (state.videoPath) {
    const found = (state.videoList || []).find(v => v.relPath === state.videoPath);
    if (found) onVideoSelected(found);
  }
}
bootstrapApp().catch((err) => {
  showError('连接服务器失败，请确认与电脑在同一局域网并已信任证书');
  remoteLog('ERROR', 'BOOTSTRAP_ERROR', { error: err && err.message ? err.message : String(err), ...getDiagnosticContext() });
});

// Initialize Orientation Listeners
initOrientationListeners();

// Floating Quick Bar visibility management (Suppressed in Optics Stage B/C)
let hideBarTimeout = null;
function showFloatingBar() {
  if (!state.inVR) return;
  if (vrFloatingBar) vrFloatingBar.classList.remove('fade-out');
  clearTimeout(hideBarTimeout);
  hideBarTimeout = setTimeout(() => {
    if (vrFloatingBar) vrFloatingBar.classList.add('fade-out');
  }, 4000);
}
window.addEventListener('touchstart', showFloatingBar, { passive: true });

async function localArmAndEnterVR() {
  if (btnEnterVR) {
    btnEnterVR.style.background = '#10b981';
    const span = btnEnterVR.querySelector('span');
    if (span) span.textContent = '🚀 Requesting Sensor Permission...';
  }

  const armAndStartVR = () => {
    state.isArmed = true;
    updateScreenOrientation();
    requestWakeLock('arm_and_enter_vr');
    attemptUnmuteAndPlay('local_arm_and_enter_vr');
    enterVRMode();
    controllerProbe.focusTrap();
  };

  // Genuinely request motion permission on local iPhone user gesture and await resolution
  if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') {
    try {
      const perm = await DeviceOrientationEvent.requestPermission();
      state.motionPermission = perm;
      if (perm === 'granted') {
        armAndStartVR();
      } else {
        state.isArmed = false;
        showError('DeviceOrientation permission denied. Gyroscope tracking required for VR.');
        showFeedbackToast('⚠️ Motion Permission Denied');
        if (btnEnterVR) {
          btnEnterVR.style.background = '#dc2626';
          const span = btnEnterVR.querySelector('span');
          if (span) span.textContent = '❌ Permission Denied';
        }
      }
    } catch (err) {
      state.isArmed = false;
      showError('Permission error: ' + (err.message || err));
      showFeedbackToast('⚠️ Sensor Permission Error');
    }
  } else {
    armAndStartVR();
  }
}

function enterVRMode() {
  if (!state.isArmed) {
    console.warn('[VR] enterVRMode blocked: Device not armed by local user gesture.');
    showFeedbackToast('⚠️ Tap Arm & Enter VR on iPhone first');
    return;
  }

  if (vrRenderer) vrRenderer.sceneType = (state.calibrationStage === 'C') ? 0 : 1;

  state.inVR = true;
  calibrationUI.currentMode = 'vr';
  if (stageBanner) stageBanner.classList.add('hidden');
  showFeedbackToast(`🛡️ 已进入 VR (Stage ${state.calibrationStage})`);
  remoteLog('INFO', 'Entered VR Mode', { stage: state.calibrationStage, isArmed: state.isArmed });
}

function exitVRMode() {
  state.inVR = false;
  calibrationUI.currentMode = 'diagnostic';
  if (stageBanner) stageBanner.classList.remove('hidden');
  if (vrFloatingBar) vrFloatingBar.classList.add('fade-out');
  telemetry.syncSummary();
  remoteLog('INFO', 'Exited VR Mode');
}

// Event Listeners
if (btnEnterVR) {
  btnEnterVR.addEventListener('click', localArmAndEnterVR);
  btnEnterVR.addEventListener('touchend', (e) => { e.preventDefault(); localArmAndEnterVR(); });
}
if (btnVrReset) btnVrReset.addEventListener('click', (e) => { e.stopPropagation(); commandModel.recenter(); });
if (btnVrExit) btnVrExit.addEventListener('click', (e) => { e.stopPropagation(); exitVRMode(); });
const onToggleSoundClick = (e) => {
  e.stopPropagation();
  if (!video) return;
  if (video.muted || autoplayMutedFallback) { attemptUnmuteAndPlay('toggle_sound_button'); showFeedbackToast('🔊 Sound ON'); }
  else { video.muted = true; autoplayMutedFallback = false; updateSoundButtons(); logAudioState('user_muted', { reason: 'toggle_sound_button' }); showFeedbackToast('🔇 Muted'); }
};
if (btnToggleSound) btnToggleSound.addEventListener('click', onToggleSoundClick);
if (btnStageSound) btnStageSound.addEventListener('click', onToggleSoundClick);

// ==========================================
// Main Render Loop
// ==========================================
let lastFpsTime = performance.now();
let frameCounter = 0;
let lastFrameTime = performance.now();

function renderLoop(now) {
  requestAnimationFrame(renderLoop);

  stallDetector.checkStall(now, video);

  perfTelemetry.recordRaf();
  const dt = now - lastFrameTime;
  lastFrameTime = now;
  if (dt > 0 && dt < 500) perfTelemetry.recordFrameTime(dt);

  frameCounter++;
  if (now - lastFpsTime >= 1000) {
    state.fps = Number(((frameCounter * 1000) / (now - lastFpsTime)).toFixed(1));
    frameCounter = 0;
    lastFpsTime = now;
  }

  const dpr = window.devicePixelRatio || 1;
  const scale = (typeof state.renderScale === 'number' && state.renderScale > 0) ? state.renderScale : 1.0;
  const width = Math.max(320, Math.floor(window.innerWidth * dpr * scale));
  const height = Math.max(240, Math.floor(window.innerHeight * dpr * scale));

  if (glCanvas.width !== width || glCanvas.height !== height) {
    glCanvas.width = width; glCanvas.height = height; uiCanvas.width = width; uiCanvas.height = height;
  }

  // Poll Gamepad states
  controllerProbe.pollGamepads();
  if (mediaController.shouldUploadTexture()) vrRenderer.updateVideoTexture(video);

  const isVR = state.inVR || calibrationUI.currentMode === 'vr';
  const effectiveViewerProfile = getEffectiveViewerProfile(calibrationUI.activeViewerProfile);

  if (!isVR) {
    // 1. Diagnostic Mode: Single Rectilinear View
    vrRenderer.renderDiagnosticView(
      width,
      height,
      activeVideoProfile,
      effectiveViewerProfile,
      calibrationUI.selectedEye,
      null, // Identity camera rotation for pure forward perspective
      calibrationUI.diagnosticFovDeg
    );

    // Draw Diagnostic Overlays (Grid, Plumb lines, Horizon, Crosshair)
    diagnosticOverlay.render(
      width,
      height,
      activeVideoProfile,
      effectiveViewerProfile,
      calibrationUI.selectedEye,
      video.paused,
      video.currentTime,
      video.duration || 0
    );
  } else {
    // 2. Stereo VR Mode: Dual Viewports with Optional Lens Pre-Distortion
    gazeEngine.update(now);

    const uiRendered = renderStereoUI(uiCtx, gazeEngine, commandModel, video, now, width, height, effectiveViewerProfile);

    // If performanceMode is 'strict-rvfc-dirty-ui', only upload UI texture if UI actually rendered/changed
    const shouldUploadUI = (state.performanceMode === 'strict-rvfc-dirty-ui') ? uiRendered : true;

    vrRenderer.renderStereoVR(
      width,
      height,
      activeVideoProfile,
      effectiveViewerProfile,
      cameraMat3,
      uiCanvas,
      shouldUploadUI
    );
  }
}

requestAnimationFrame(renderLoop);

// Periodic Live Telemetry Sync to Server & PC Controller (every 500ms)
setInterval(() => {
  const perfSnapshot = perfTelemetry.updateWindow(performance.now(), video, glCanvas, vrRenderer);

  const payload = {
    type: 'telemetry_sync',
    fps: state.fps,
    isArmed: state.isArmed,
    inVR: state.inVR,
    performanceMode: state.performanceMode || 'baseline',
    renderScale: state.renderScale || 1.0,
    calibrationStage: state.calibrationStage,
    uiState: {
      isStereoUIVisible: (typeof isStereoUIVisible === 'function') ? isStereoUIVisible(performance.now()) : false,
      activePattern: state.activePattern,
      menuOpen: (state.activePattern === 'A' && state.patternA_open) || (state.activePattern === 'B' && state.patternB_open) || (state.activePattern === 'C' && state.patternC_open),
      recenterActive: state.recenterCountdown.active,
      toastActive: !!(state.toastText && (performance.now() - state.toastTime < 2000)),
      ready: state.firstFrameTimings.ready
    },
    mediaName: state.videoPath ? state.videoPath.split('/').pop() : '--',
    mediaPath: state.videoPath || '',
    mediaStatus: state.firstFrameTimings.statusText || 'Ready',
    devStatus: state.inVR ? `In VR (Stage ${state.calibrationStage})` : `Diagnostic (Stage ${state.calibrationStage})`,
    showReferenceGrid: state.showReferenceGrid === true,
    viewerVisualMode: state.viewerVisualMode || 'grid_only',
    savedMyViewerProfileExists: !!(calibrationUI.storage && calibrationUI.storage.savedMyViewerProfile),
    savedMyViewerProfile: (calibrationUI.storage && calibrationUI.storage.savedMyViewerProfile) || null,
    viewerProfile: calibrationUI.activeViewerProfile,
    opticsRuntime: {
      lensCorrectionRequested: !!(calibrationUI.activeViewerProfile && calibrationUI.activeViewerProfile.lensCorrectionEnabled),
      lensCorrectionApplied: !!(getEffectiveViewerProfile(calibrationUI.activeViewerProfile).lensCorrectionEnabled),
      lensCorrectionSuppressedReason: getEffectiveViewerProfile(calibrationUI.activeViewerProfile)._lensCorrectionSuppressedReason || null,
      requestedScreenToLensMm: calibrationUI.activeViewerProfile && calibrationUI.activeViewerProfile.screenToLensDistance ? Number((calibrationUI.activeViewerProfile.screenToLensDistance * 1000).toFixed(1)) : 39.3,
      effectiveScreenToLensMm: Number((getEffectiveViewerProfile(calibrationUI.activeViewerProfile).screenToLensDistance * 1000).toFixed(1))
    },
    videoProfile: activeVideoProfile,
    timings: state.firstFrameTimings,
    perf: perfSnapshot,
    selectedEye: calibrationUI.selectedEye || 0,
    diagOverlay: {
      showGrid: !!(calibrationUI.diagnosticOverlay && calibrationUI.diagnosticOverlay.showGrid),
      showPlumbLines: !!(calibrationUI.diagnosticOverlay && calibrationUI.diagnosticOverlay.showPlumbLines),
      showHorizon: !!(calibrationUI.diagnosticOverlay && calibrationUI.diagnosticOverlay.showHorizon)
    },
    videoPaused: !!video.paused,
    currentTime: video.currentTime || 0,
    duration: video.duration || 0,
    stall: stallDetector.getSummary(),
    mediaList: (state.videoList || []).map(v => ({ relPath: v.relPath, name: v.name, sizeGB: v.sizeGB })),
    controllerInput: controllerProbe.getTelemetryData()
  };
  fetch('/api/telemetry', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  }).catch(() => {});
}, 500);

