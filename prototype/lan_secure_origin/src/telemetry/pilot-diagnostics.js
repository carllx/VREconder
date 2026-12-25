// Pilot-Only Sanitized Client Diagnostics (active ONLY when enabled: true)
// Never suppresses or hides errors from the UI or console.

const DEFAULT_ENDPOINT = '/api/pilot/diagnostics';

export function sanitizeDiagString(value, maxLen = 300) {
  if (value === null || value === undefined) return '';
  let text = typeof value === 'string' ? value : String(value);
  text = text
    .replace(/(?:https?|wss?):\/\/[^/\s]+/gi, '[ORIGIN]')
    .replace(/([?&](?:token|code|secret|auth|session|key|password|vre_session)=)[^&\s#]+/gi, '$1[REDACTED]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, '[IP]')
    .replace(/[A-Za-z]:\\[^\s"'`]+/g, '[REDACTED_PATH]')
    .replace(/\/(?:Users|home|var|etc|opt|srv|root|tmp|mnt|Volumes|Library)\/[^\s"'`]+/g, '[REDACTED_PATH]');
  return text.length > maxLen ? text.slice(0, maxLen - 3) + '...' : text;
}

export function sanitizeFilename(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  let cleaned = rawUrl.trim().replace(/^(?:https?|wss?):\/\/[^/]+/i, '').split(/[?#]/)[0];
  if (/^[A-Za-z]:[\\/]/.test(cleaned) || /^\/(?:Users|home|var|etc|tmp|Volumes|Library)\//.test(cleaned)) {
    const parts = cleaned.split(/[\\/]/).filter(Boolean);
    return parts.length > 0 ? parts[parts.length - 1] : '[REDACTED_PATH]';
  }
  return sanitizeDiagString(cleaned, 160);
}

export class PilotDiagnostics {
  constructor(options = {}) {
    this.enabled = options.enabled === true;
    this.endpoint = (typeof options.endpoint === 'string' && options.endpoint.trim()) || DEFAULT_ENDPOINT;
    this.maxBufferSize = Number.isInteger(options.maxBufferSize) && options.maxBufferSize > 0 ? options.maxBufferSize : 50;
    this.flushDelayMs = Number.isFinite(options.flushDelayMs) && options.flushDelayMs >= 0 ? options.flushDelayMs : 250;
    this._window = options.windowObj !== undefined ? options.windowObj : (typeof window !== 'undefined' ? window : null);
    this._document = options.documentObj !== undefined ? options.documentObj : (typeof document !== 'undefined' ? document : null);
    this._video = options.videoElement || null;
    this._canvas = options.canvasElement || null;
    this._getStage = typeof options.getStage === 'function' ? options.getStage : () => null;
    this._getContext = typeof options.getContext === 'function' ? options.getContext : null;
    this._fetchFn = typeof options.fetchFn === 'function'
      ? options.fetchFn
      : (this._window && typeof this._window.fetch === 'function' ? this._window.fetch.bind(this._window) : null);
    this._buffer = [];
    this._flushTimer = null;
    this._installed = false;
    this._unsubs = [];
    this._originalFetch = null;
  }

  _currentStage() {
    try { const s = this._getStage(); return s !== undefined && s !== null ? String(s) : null; } catch (_e) { return null; }
  }

  _currentContext() {
    let ctx = {};
    if (this._getContext) {
      try {
        const raw = this._getContext();
        if (raw && typeof raw === 'object') ctx = raw;
      } catch (_e) {}
    }
    const activeStage = ctx.activeStage !== undefined
      ? (ctx.activeStage !== null ? String(ctx.activeStage) : null)
      : this._currentStage();
    const hasVideoSrc = typeof ctx.hasVideoSrc === 'boolean'
      ? ctx.hasVideoSrc
      : (this._video ? Boolean(this._video.currentSrc || (typeof this._video.getAttribute === 'function' && this._video.getAttribute('src'))) : null);
    return {
      activeStage,
      inVR: typeof ctx.inVR === 'boolean' ? ctx.inVR : null,
      hasVideoSrc,
      wakeLockActive: typeof ctx.wakeLockActive === 'boolean' ? ctx.wakeLockActive : null
    };
  }

  record(kind, details = {}, { immediate = false } = {}) {
    if (!this.enabled) return null;
    const ctx = this._currentContext();
    const entry = {
      ts: new Date().toISOString(),
      kind: sanitizeDiagString(kind || 'unknown', 48),
      message: sanitizeDiagString(details.message || '', 300),
      filename: details.filename ? sanitizeFilename(details.filename) : '',
      lineno: Number.isFinite(details.lineno) ? details.lineno : null,
      colno: Number.isFinite(details.colno) ? details.colno : null,
      errorName: details.errorName ? sanitizeDiagString(details.errorName, 64) : null,
      stage: details.stage !== undefined ? (details.stage !== null ? String(details.stage) : null) : ctx.activeStage,
      visibility: this._document && this._document.visibilityState ? String(this._document.visibilityState) : null
    };
    const mergedExtra = { ...ctx, ...(details.extra && typeof details.extra === 'object' ? details.extra : {}) };
    const cleanExtra = {};
    for (const [k, v] of Object.entries(mergedExtra)) {
      cleanExtra[k] = (v === null || v === undefined || typeof v === 'number' || typeof v === 'boolean') ? v : sanitizeDiagString(v, 120);
    }
    entry.extra = cleanExtra;
    if (this._buffer.length >= this.maxBufferSize) this._buffer.shift();
    this._buffer.push(entry);
    if (immediate) void this.flush();
    else if (!this._flushTimer) {
      this._flushTimer = setTimeout(() => { this._flushTimer = null; void this.flush(); }, this.flushDelayMs);
    }
    return entry;
  }

  async flush({ keepalive = false } = {}) {
    if (!this.enabled || !this._fetchFn || this._buffer.length === 0) return false;
    if (this._flushTimer) { clearTimeout(this._flushTimer); this._flushTimer = null; }
    const batch = this._buffer.splice(0, this._buffer.length);
    try {
      const res = await this._fetchFn(this.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        keepalive: Boolean(keepalive),
        body: JSON.stringify({ entries: batch })
      });
      return Boolean(res && res.ok);
    } catch (_err) {
      return false;
    }
  }

  install() {
    if (!this.enabled || this._installed) return;
    this._installed = true;
    const on = (target, type, fn, opts) => {
      if (!target || typeof target.addEventListener !== 'function') return;
      target.addEventListener(type, fn, opts);
      this._unsubs.push(() => { if (typeof target.removeEventListener === 'function') target.removeEventListener(type, fn, opts); });
    };

    on(this._window, 'error', (e) => {
      const target = e && e.target;
      if (target && target !== this._window && target.tagName) {
        const tag = String(target.tagName).toLowerCase();
        if (tag === 'script' || tag === 'link') {
          this.record('resource.error', { message: `${tag} load failed`, filename: target.src || target.href || '' }, { immediate: true });
        }
        return;
      }
      const msg = (e && e.message) || 'Script error.';
      const filename = (e && e.filename) || '';
      const lineno = (e && Number.isFinite(e.lineno)) ? e.lineno : 0;
      const colno = (e && Number.isFinite(e.colno)) ? e.colno : 0;
      const isMasked = (msg === 'Script error.' && !filename && !lineno && !colno);
      this.record('window.error', {
        message: msg,
        filename,
        lineno,
        colno,
        errorName: (e && e.error && e.error.name) ? e.error.name : null,
        extra: isMasked ? { maskedScriptError: true } : undefined
      }, { immediate: true });
    }, true);

    on(this._window, 'unhandledrejection', (e) => {
      const reason = e ? e.reason : null;
      this.record('unhandledrejection', {
        message: reason ? (reason.message || reason.stack || String(reason)) : 'Unhandled rejection',
        errorName: reason && reason.name ? reason.name : null
      }, { immediate: true });
    });

    on(this._video, 'error', () => {
      const err = this._video && this._video.error;
      this.record('video.error', {
        message: (err && err.message) || `MediaError code=${err ? err.code : 'unknown'}`,
        extra: { code: err ? err.code : null, readyState: this._video?.readyState ?? null, networkState: this._video?.networkState ?? null }
      }, { immediate: true });
    });

    on(this._canvas, 'webglcontextlost', () => this.record('webgl.context', { message: 'webglcontextlost' }, { immediate: true }));
    on(this._canvas, 'webglcontextcreationerror', (e) => this.record('webgl.context', { message: (e && e.statusMessage) || 'webglcontextcreationerror' }, { immediate: true }));
    on(this._document, 'visibilitychange', () => this.record('lifecycle', { message: `visibilitychange:${this._document ? this._document.visibilityState : 'unknown'}` }));
    on(this._window, 'pagehide', (e) => {
      this.record('lifecycle', { message: 'pagehide', extra: { persisted: Boolean(e && e.persisted) } });
      void this.flush({ keepalive: true });
    });

    if (this._window && typeof this._window.fetch === 'function') {
      const origFetch = this._window.fetch.bind(this._window);
      this._originalFetch = origFetch;
      this._window.fetch = async (input, init) => {
        const cleanPath = sanitizeFilename(typeof input === 'string' ? input : (input && input.url ? input.url : ''));
        if (cleanPath.includes('/api/pilot/diagnostics')) return origFetch(input, init);
        try {
          const res = await origFetch(input, init);
          if (res && !res.ok && (cleanPath.startsWith('/api/') || cleanPath.startsWith('/video'))) {
            this.record('fetch.error', { message: `HTTP ${res.status} on ${cleanPath}`, filename: cleanPath, extra: { status: res.status } });
          }
          return res;
        } catch (err) {
          this.record('fetch.error', { message: (err && err.message) || 'Fetch network error', filename: cleanPath, errorName: err && err.name ? err.name : null });
          throw err;
        }
      };
    }
  }

  getBufferLength() { return this._buffer.length; }

  destroy() {
    if (this._flushTimer) { clearTimeout(this._flushTimer); this._flushTimer = null; }
    for (const unsub of this._unsubs) { try { unsub(); } catch (_e) {} }
    this._unsubs = [];
    if (this._originalFetch && this._window) { this._window.fetch = this._originalFetch; this._originalFetch = null; }
    this._installed = false;
  }
}

export function createPilotDiagnostics(options = {}) {
  return new PilotDiagnostics(options);
}
