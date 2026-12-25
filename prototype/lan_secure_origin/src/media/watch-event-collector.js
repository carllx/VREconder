// ============================================================================
// Real Player Watch Events Collector (Browser-Compatible ES Module)
// Collects active playback watch telemetry and reports to /api/watch-events.
// Inactive unless constructed with { enabled: true }.
// ============================================================================

export const WATCH_EVENT_TYPE = Object.freeze({
  OPEN: 'OPEN',
  PLAY: 'PLAY',
  WATCH_TICK: 'WATCH_TICK',
  PAUSE: 'PAUSE',
  SEEK_START: 'SEEK_START',
  SEEK_END: 'SEEK_END',
  STALL_START: 'STALL_START',
  STALL_END: 'STALL_END',
  ENDED: 'ENDED',
  CLOSE: 'CLOSE'
});

// TRIAL PARAMETERS — provisional heuristic for effective-play thresholding;
// subject to calibration from real player telemetry, not frozen product constants.
export const TRIAL_EFFECTIVE_THRESHOLD_PARAMS = Object.freeze({
  shortDurationCutoffSeconds: 5,
  shortDurationFraction: 0.80,
  longDurationFraction: 0.25,
  minThresholdMs: 5000,
  maxThresholdMs: 30000,
  unknownDurationThresholdMs: 30000
});

/**
 * Computes the provisional (TRIAL PARAMETERS) effective-play threshold in ms
 * for a media asset given its duration in seconds.
 *
 * - duration > 5s: clamp(floor(duration * 1000 * 0.25), 5000, 30000)
 * - 0 < duration <= 5s: floor(duration * 1000 * 0.80)
 * - unknown / invalid / <= 0 duration: 30000
 *
 * @param {number|null|undefined} durationSeconds
 * @returns {number}
 */
export function computeTrialEffectiveThresholdMs(durationSeconds) {
  const p = TRIAL_EFFECTIVE_THRESHOLD_PARAMS;
  if (typeof durationSeconds !== 'number' || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return p.unknownDurationThresholdMs;
  }
  if (durationSeconds > p.shortDurationCutoffSeconds) {
    const scaled = Math.floor(durationSeconds * 1000 * p.longDurationFraction);
    return Math.min(p.maxThresholdMs, Math.max(p.minThresholdMs, scaled));
  }
  return Math.floor(durationSeconds * 1000 * p.shortDurationFraction);
}

function generateId(prefix) {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}-${Date.now()}-${rand}`;
}

export class WatchEventCollector {
  constructor(options = {}) {
    this.enabled = options.enabled === true;
    this.endpoint = typeof options.endpoint === 'string' && options.endpoint.trim()
      ? options.endpoint.trim()
      : '/api/watch-events';
    this.sessionId = typeof options.sessionId === 'string' && options.sessionId.trim()
      ? options.sessionId.trim()
      : generateId('wsess');
    this.tickIntervalMs = Number.isFinite(options.tickIntervalMs) && options.tickIntervalMs > 0
      ? options.tickIntervalMs
      : 5000;
    this.maxQueueSize = Number.isInteger(options.maxQueueSize) && options.maxQueueSize > 0
      ? options.maxQueueSize
      : 200;

    this._fetchFn = typeof options.fetchFn === 'function'
      ? options.fetchFn
      : (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
    this._nowFn = typeof options.nowFn === 'function'
      ? options.nowFn
      : () => Date.now();
    this._windowObj = options.windowObj !== undefined
      ? options.windowObj
      : (typeof window !== 'undefined' ? window : null);

    // Current stream state
    this.assetId = null;
    this.generation = 0;
    this.seq = 0;
    this.activeWatchMs = 0;
    this.durationSeconds = null;

    this.isOpen = false;
    this.isPlaying = false;
    this.isPaused = false;
    this.isSeeking = false;
    this.isStalled = false;

    this._lastActiveAtMs = null;
    this._lastEmittedTickAtMs = null;

    // Bounded retry buffer of { event, attempts }
    this._queue = [];
    this._flushPromise = null;
    this._lifecycleBound = false;

    this._onPageHide = () => {
      this.close({ keepalive: true });
    };

    if (this.enabled) {
      this._bindLifecycleListeners();
    }
  }

  _bindLifecycleListeners() {
    if (this._lifecycleBound || !this._windowObj || typeof this._windowObj.addEventListener !== 'function') {
      return;
    }
    this._windowObj.addEventListener('pagehide', this._onPageHide);
    this._windowObj.addEventListener('beforeunload', this._onPageHide);
    this._lifecycleBound = true;
  }

  _unbindLifecycleListeners() {
    if (!this._lifecycleBound || !this._windowObj || typeof this._windowObj.removeEventListener !== 'function') {
      return;
    }
    this._windowObj.removeEventListener('pagehide', this._onPageHide);
    this._windowObj.removeEventListener('beforeunload', this._onPageHide);
    this._lifecycleBound = false;
  }

  destroy() {
    this._unbindLifecycleListeners();
  }

  _isActivelyPlaying() {
    return this.isOpen && this.isPlaying && !this.isPaused && !this.isSeeking && !this.isStalled;
  }

  _consumeActiveDelta(now) {
    if (!this._isActivelyPlaying() || this._lastActiveAtMs === null) {
      return 0;
    }
    const delta = Math.max(0, Math.round(now - this._lastActiveAtMs));
    this._lastActiveAtMs = now;
    this.activeWatchMs += delta;
    return delta;
  }

  _createEvent(type, now, extra = {}) {
    const seq = this.seq++;
    const event = {
      eventId: generateId(`wevt-${seq}`),
      assetId: this.assetId,
      sessionId: this.sessionId,
      generation: this.generation,
      seq,
      type,
      timestamp: Math.trunc(now)
    };
    if (typeof extra.activeDeltaMs === 'number' && extra.activeDeltaMs > 0) {
      event.activeDeltaMs = extra.activeDeltaMs;
    }
    if (typeof this.durationSeconds === 'number' && Number.isFinite(this.durationSeconds) && this.durationSeconds > 0) {
      event.durationSeconds = this.durationSeconds;
    }
    return event;
  }

  _emit(type, now, { extra = {}, keepalive = false } = {}) {
    if (!this.enabled || !this.assetId) return null;
    const event = this._createEvent(type, now, extra);
    if (this._queue.length >= this.maxQueueSize) {
      this._queue.shift();
    }
    this._queue.push({ event, attempts: 0, keepalive: Boolean(keepalive) });
    void this.flush({ keepalive });
    return event;
  }

  _flushPendingActiveTick(now) {
    const delta = this._consumeActiveDelta(now);
    if (delta > 0) {
      this._lastEmittedTickAtMs = now;
      this._emit(WATCH_EVENT_TYPE.WATCH_TICK, now, { extra: { activeDeltaMs: delta } });
    }
  }

  open(assetId, generation, meta = {}) {
    if (!this.enabled || typeof assetId !== 'string' || !assetId.trim()) return null;
    const normalizedAsset = assetId.trim();

    if (this.isOpen && (this.assetId !== normalizedAsset || this.generation !== generation)) {
      this.close();
    }

    const now = this._nowFn();
    this.assetId = normalizedAsset;
    this.generation = generation;
    this.seq = 0;
    this.activeWatchMs = 0;
    this.durationSeconds = (typeof meta.durationSeconds === 'number' && Number.isFinite(meta.durationSeconds) && meta.durationSeconds > 0)
      ? meta.durationSeconds
      : null;

    this.isOpen = true;
    this.isPlaying = false;
    this.isPaused = false;
    this.isSeeking = false;
    this.isStalled = false;
    this._lastActiveAtMs = null;
    this._lastEmittedTickAtMs = null;

    return this._emit(WATCH_EVENT_TYPE.OPEN, now);
  }

  setDuration(durationSeconds) {
    if (!this.enabled || !this.isOpen) return;
    if (typeof durationSeconds === 'number' && Number.isFinite(durationSeconds) && durationSeconds > 0) {
      this.durationSeconds = durationSeconds;
    }
  }

  onPlay() {
    if (!this.enabled || !this.isOpen) return null;
    const now = this._nowFn();

    // If resuming from a stall via 'playing', close out stall first
    if (this.isStalled) {
      this.isStalled = false;
      this._emit(WATCH_EVENT_TYPE.STALL_END, now);
    }

    if (this.isPlaying && !this.isPaused) {
      return null;
    }

    this.isPlaying = true;
    this.isPaused = false;
    if (this._isActivelyPlaying()) {
      this._lastActiveAtMs = now;
      this._lastEmittedTickAtMs = now;
    }
    return this._emit(WATCH_EVENT_TYPE.PLAY, now);
  }

  onTimeUpdate(_currentTime) {
    if (!this.enabled || !this._isActivelyPlaying()) return null;
    const now = this._nowFn();
    if (this._lastEmittedTickAtMs === null) {
      this._lastEmittedTickAtMs = now;
      if (this._lastActiveAtMs === null) this._lastActiveAtMs = now;
      return null;
    }
    if (now - this._lastEmittedTickAtMs < this.tickIntervalMs) {
      return null;
    }
    const delta = this._consumeActiveDelta(now);
    this._lastEmittedTickAtMs = now;
    if (delta <= 0) return null;
    return this._emit(WATCH_EVENT_TYPE.WATCH_TICK, now, { extra: { activeDeltaMs: delta } });
  }

  onPause() {
    if (!this.enabled || !this.isOpen || this.isPaused || !this.isPlaying) return null;
    const now = this._nowFn();
    if (this._isActivelyPlaying()) {
      this._flushPendingActiveTick(now);
    }
    this.isPaused = true;
    this.isPlaying = false;
    this._lastActiveAtMs = null;
    return this._emit(WATCH_EVENT_TYPE.PAUSE, now);
  }

  onSeeking() {
    if (!this.enabled || !this.isOpen || this.isSeeking) return null;
    const now = this._nowFn();
    if (this._isActivelyPlaying()) {
      this._flushPendingActiveTick(now);
    }
    this.isSeeking = true;
    this._lastActiveAtMs = null;
    return this._emit(WATCH_EVENT_TYPE.SEEK_START, now);
  }

  onSeeked() {
    if (!this.enabled || !this.isOpen || !this.isSeeking) return null;
    const now = this._nowFn();
    this.isSeeking = false;
    if (this._isActivelyPlaying()) {
      this._lastActiveAtMs = now;
      this._lastEmittedTickAtMs = now;
    }
    return this._emit(WATCH_EVENT_TYPE.SEEK_END, now);
  }

  onStallStart() {
    if (!this.enabled || !this.isOpen || this.isStalled) return null;
    const now = this._nowFn();
    if (this._isActivelyPlaying()) {
      this._flushPendingActiveTick(now);
    }
    this.isStalled = true;
    this._lastActiveAtMs = null;
    return this._emit(WATCH_EVENT_TYPE.STALL_START, now);
  }

  onStallEnd() {
    if (!this.enabled || !this.isOpen || !this.isStalled) return null;
    const now = this._nowFn();
    this.isStalled = false;
    if (this._isActivelyPlaying()) {
      this._lastActiveAtMs = now;
      this._lastEmittedTickAtMs = now;
    }
    return this._emit(WATCH_EVENT_TYPE.STALL_END, now);
  }

  onEnded() {
    if (!this.enabled || !this.isOpen) return null;
    const now = this._nowFn();
    const delta = this._consumeActiveDelta(now);
    this.isPlaying = false;
    this.isPaused = false;
    this.isSeeking = false;
    this.isStalled = false;
    this._lastActiveAtMs = null;
    return this._emit(WATCH_EVENT_TYPE.ENDED, now, {
      extra: delta > 0 ? { activeDeltaMs: delta } : {}
    });
  }

  close({ keepalive = false } = {}) {
    if (!this.enabled || !this.isOpen) return null;
    const now = this._nowFn();
    const delta = this._consumeActiveDelta(now);
    this.isOpen = false;
    this.isPlaying = false;
    this.isPaused = false;
    this.isSeeking = false;
    this.isStalled = false;
    this._lastActiveAtMs = null;
    return this._emit(WATCH_EVENT_TYPE.CLOSE, now, {
      extra: delta > 0 ? { activeDeltaMs: delta } : {},
      keepalive
    });
  }

  getQueueLength() {
    return this._queue.length;
  }

  async flush({ keepalive = false } = {}) {
    if (!this.enabled || this._queue.length === 0 || !this._fetchFn) {
      return { sent: 0, remaining: this._queue.length };
    }
    if (this._flushPromise && !keepalive) {
      return this._flushPromise;
    }

    const run = async () => {
      let sent = 0;
      try {
        while (true) {
          const entry = this._queue.find(e => !e.inFlight);
          if (!entry) break;
          entry.inFlight = true;
          let res;
          try {
            res = await this._fetchFn(this.endpoint, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              credentials: 'same-origin',
              keepalive: Boolean(keepalive || entry.keepalive),
              body: JSON.stringify(entry.event)
            });
          } catch (_err) {
            entry.inFlight = false;
            entry.attempts += 1;
            break;
          }

          entry.inFlight = false;
          if (!res || !res.ok) {
            entry.attempts += 1;
            break;
          }

          const idx = this._queue.indexOf(entry);
          if (idx !== -1) this._queue.splice(idx, 1);
          sent += 1;
        }
      } catch (_err) {
        // Never throw or interrupt playback
      } finally {
        if (this._flushPromise === promise) {
          this._flushPromise = null;
        }
      }
      return { sent, remaining: this._queue.length };
    };

    const promise = run();
    if (!keepalive) {
      this._flushPromise = promise;
    }
    return promise;
  }
}
