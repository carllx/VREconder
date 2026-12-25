// ============================================================================
// Pilot Smart Playback Queue Client (Browser-Compatible ES Module)
// Queries /api/pilot/status and /api/queue, freezes queue in-session so
// background history updates never reorder active playback, and refreshes
// only on explicit user/controller request.
// ============================================================================

const OFFLINE_STATUS = 'OFFLINE';

function resolveDefaultFetch() {
  if (typeof window !== 'undefined' && typeof window.fetch === 'function') {
    return window.fetch.bind(window);
  }
  if (typeof fetch === 'function') {
    return fetch.bind(globalThis);
  }
  return null;
}

function isOfflineQueueItem(item) {
  if (!item || typeof item !== 'object') return true;
  if (item.accessible === false) return true;
  if (item.isOffline === true || item.offline === true) return true;
  if (item.online === false) return true;
  const avail = String(item.availabilityStatus || item.status || '').toUpperCase();
  return avail === OFFLINE_STATUS;
}

export function mapQueueItemToVideoEntry(item) {
  if (!item || typeof item !== 'object') return null;
  const relPath = typeof item.relPath === 'string' && item.relPath.trim()
    ? item.relPath.trim()
    : (typeof item.filePath === 'string' && item.filePath.trim()
      ? item.filePath.trim()
      : (typeof item.path === 'string' ? item.path.trim() : ''));
  if (!relPath) return null;

  const fallbackName = relPath.split('/').pop() || item.assetId || relPath;
  const name = typeof item.name === 'string' && item.name.trim()
    ? item.name.trim()
    : fallbackName;

  const mapped = {
    name,
    relPath,
    assetId: typeof item.assetId === 'string' ? item.assetId : null,
    historyStatus: typeof item.historyStatus === 'string' ? item.historyStatus : 'UNKNOWN',
    effectivePlayCount: (typeof item.effectivePlayCount === 'number' && Number.isFinite(item.effectivePlayCount))
      ? item.effectivePlayCount
      : 0
  };

  if (typeof item.sizeGB === 'string' || typeof item.sizeGB === 'number') {
    mapped.sizeGB = item.sizeGB;
  } else if (typeof item.fileSize === 'number' && Number.isFinite(item.fileSize)) {
    mapped.sizeGB = (item.fileSize / (1024 ** 3)).toFixed(2) + ' GB';
  }

  return Object.freeze(mapped);
}

function extractRawQueueItems(payload) {
  if (!payload || typeof payload !== 'object') return null;
  if (payload.ok === false || payload.rejected === true) return null;
  if (Array.isArray(payload.items)) return payload.items;
  if (Array.isArray(payload.queue)) return payload.queue;
  if (payload.queue && Array.isArray(payload.queue.frozenItems)) {
    return payload.queue.frozenItems;
  }
  if (Array.isArray(payload.frozenItems)) return payload.frozenItems;
  if (payload.session && Array.isArray(payload.session.frozenItems)) {
    return payload.session.frozenItems;
  }
  return null;
}

export class PilotQueueClient {
  constructor(options = {}) {
    this._fetchFn = typeof options.fetchFn === 'function' ? options.fetchFn : resolveDefaultFetch();
    this.baseUrl = typeof options.baseUrl === 'string' ? options.baseUrl.replace(/\/+$/, '') : '';
    this.defaultMode = typeof options.defaultMode === 'string' && options.defaultMode
      ? options.defaultMode
      : 'UNWATCHED_FIRST';
    this.defaultSeed = Number.isFinite(options.defaultSeed) ? options.defaultSeed : 1;

    this.pilotEnabled = false;
    this.frozenQueue = Object.freeze([]);
    this.session = null;
    this.lastMode = this.defaultMode;
    this.lastSeed = this.defaultSeed;
    this.lastError = null;
    this._playbackActive = false;
  }

  setPlaybackActive(active) {
    this._playbackActive = Boolean(active);
  }

  getFrozenQueue() {
    return this.frozenQueue;
  }

  async fetchPilotStatus() {
    if (!this._fetchFn) {
      this.pilotEnabled = false;
      return { pilotEnabled: false };
    }
    try {
      const res = await this._fetchFn(`${this.baseUrl}/api/pilot/status`, {
        method: 'GET',
        credentials: 'same-origin'
      });
      if (!res || !res.ok) {
        this.pilotEnabled = false;
        return { pilotEnabled: false };
      }
      const data = await res.json();
      const enabled = Boolean(data && data.pilotEnabled === true);
      this.pilotEnabled = enabled;
      return { ...(data && typeof data === 'object' ? data : {}), pilotEnabled: enabled };
    } catch (_err) {
      this.pilotEnabled = false;
      return { pilotEnabled: false };
    }
  }

  _applyQueuePayload(payload, { mode, seed }) {
    const rawItems = extractRawQueueItems(payload);
    if (!rawItems) {
      const errMsg = (payload && (payload.error || payload.reason)) || 'Invalid or rejected queue snapshot';
      this.lastError = errMsg;
      return { ok: false, items: this.frozenQueue, error: errMsg };
    }

    const mapped = [];
    for (const raw of rawItems) {
      if (isOfflineQueueItem(raw)) continue;
      const entry = mapQueueItemToVideoEntry(raw);
      if (entry) mapped.push(entry);
    }

    this.frozenQueue = Object.freeze(mapped);
    this.lastMode = mode;
    this.lastSeed = seed;
    this.lastError = null;
    this.session = (payload && payload.session && typeof payload.session === 'object')
      ? payload.session
      : { mode, seed, totalQueued: mapped.length };

    return { ok: true, items: this.frozenQueue, session: this.session };
  }

  async loadFrozenQueue({ mode = this.lastMode || 'UNWATCHED_FIRST', seed = this.lastSeed ?? 1, force = false } = {}) {
    // Preserve in-session freeze: never auto-reorder an active frozen queue unless explicitly forced
    if (!force && this.frozenQueue.length > 0) {
      return { ok: true, items: this.frozenQueue, session: this.session, frozen: true };
    }
    if (!this._fetchFn) {
      this.lastError = 'No fetch implementation available';
      return { ok: false, items: this.frozenQueue, error: this.lastError };
    }

    const url = `${this.baseUrl}/api/queue?mode=${encodeURIComponent(mode)}&seed=${encodeURIComponent(seed)}`;
    try {
      const res = await this._fetchFn(url, {
        method: 'GET',
        credentials: 'same-origin'
      });
      if (!res || !res.ok) {
        const errMsg = `Queue fetch failed with HTTP ${res ? res.status : 'unknown'}`;
        this.lastError = errMsg;
        return { ok: false, items: this.frozenQueue, error: errMsg };
      }
      const payload = await res.json();
      return this._applyQueuePayload(payload, { mode, seed });
    } catch (err) {
      const errMsg = err && err.message ? err.message : 'Queue fetch error';
      this.lastError = errMsg;
      return { ok: false, items: this.frozenQueue, error: errMsg };
    }
  }

  async refreshQueue({ mode = this.lastMode || 'UNWATCHED_FIRST', seed = this.lastSeed ?? 1 } = {}) {
    if (!this._fetchFn) {
      this.lastError = 'No fetch implementation available';
      return { ok: false, items: this.frozenQueue, error: this.lastError };
    }

    try {
      const res = await this._fetchFn(`${this.baseUrl}/api/queue/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ mode, seed })
      });

      if (res && (res.status === 404 || res.status === 405)) {
        return await this.loadFrozenQueue({ mode, seed, force: true });
      }
      if (!res || !res.ok) {
        const errMsg = `Queue refresh failed with HTTP ${res ? res.status : 'unknown'}`;
        this.lastError = errMsg;
        return { ok: false, items: this.frozenQueue, error: errMsg };
      }
      const payload = await res.json();
      return this._applyQueuePayload(payload, { mode, seed });
    } catch (err) {
      const errMsg = err && err.message ? err.message : 'Queue refresh error';
      this.lastError = errMsg;
      return { ok: false, items: this.frozenQueue, error: errMsg };
    }
  }
}

export function mountPilotDebugBar({ queueClient, collector, videoElement, mediaController }) {
  if (typeof document === 'undefined' || !location.search.includes('pilot_ui=1')) return;
  const bar = document.createElement('div');
  bar.id = 'pilotDebugBar';
  bar.style.cssText = 'position:fixed;bottom:8px;left:8px;right:8px;z-index:99999;background:rgba(15,23,42,0.94);color:#e2e8f0;padding:8px 10px;border-radius:8px;font:12px/1.4 monospace;border:1px solid #38bdf8;';
  bar.innerHTML = `<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:4px;">
    <button id="pilotBtnPlay" type="button">Play</button>
    <button id="pilotBtnPause" type="button">Pause</button>
    <button id="pilotBtnSeek" type="button">Seek+3s</button>
    <button id="pilotBtnNext" type="button">NextVideo</button>
    <button id="pilotBtnRefresh" type="button">RefreshQueue</button>
  </div><div id="pilotQueueText">Queue: --</div><div id="pilotStatsText">Stats: --</div>`;
  document.body.appendChild(bar);
  const qEl = document.getElementById('pilotQueueText');
  const sEl = document.getElementById('pilotStatsText');
  const update = () => {
    const q = queueClient.getFrozenQueue().map(x => `${x.name}[${x.historyStatus}:${x.effectivePlayCount}]`).join(' | ');
    qEl.textContent = `Queue(${queueClient.getFrozenQueue().length}): ${q || '--'}`;
    sEl.textContent = `Stats: asset=${collector?.assetId || '--'} gen=${collector?.generation || 0} seq=${collector?.seq || 0} activeMs=${collector?.activeWatchMs || 0} queued=${collector?.getQueueLength() || 0} curTime=${videoElement ? videoElement.currentTime.toFixed(2) : 0} paused=${videoElement ? videoElement.paused : true}`;
  };
  document.getElementById('pilotBtnPlay').onclick = () => { videoElement?.play().catch(() => {}); update(); };
  document.getElementById('pilotBtnPause').onclick = () => { videoElement?.pause(); update(); };
  document.getElementById('pilotBtnSeek').onclick = () => { if (videoElement) { videoElement.currentTime = Math.min((videoElement.duration || 6) - 0.5, videoElement.currentTime + 3.0); } update(); };
  document.getElementById('pilotBtnNext').onclick = () => {
    const q = queueClient.getFrozenQueue();
    if (q.length > 1 && mediaController) {
      const next = q.find(x => x.relPath !== mediaController.video?.getAttribute('src')?.split('path=')[1]) || q[1];
      mediaController.selectVideo(next.relPath);
    }
    update();
  };
  document.getElementById('pilotBtnRefresh').onclick = async () => { await queueClient.refreshQueue({ mode: 'UNWATCHED_FIRST', seed: 1 }); update(); };
  setInterval(update, 250);
  update();
}
