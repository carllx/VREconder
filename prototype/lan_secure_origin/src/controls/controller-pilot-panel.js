// ==========================================
// PC Controller — Smart Playback Pilot Panel (Issue #34)
// ==========================================
import { initControlledDirectoryBrowser, refreshControlledDirectoryBrowser } from './controller-directory-browser.js';

let pilotEnabled = false;
let pollTimer = null;
let lastQueueAssetIds = [];
const assetLabelsById = new Map();
const attemptedLabelIds = new Set();
let labelsFetchPromise = null;
let initialLabelsAttempted = false;

function extractAssetLabel(item) {
  if (!item || typeof item !== 'object') return '';
  const direct = item.basename || item.title || item.name || item.filename;
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  const rawPath = item.filePath || item.relPath || item.path;
  return (typeof rawPath === 'string' && rawPath.trim()) ? (rawPath.trim().split(/[\\/]/).pop() || '') : '';
}

function recordAssetLabels(items) {
  if (!Array.isArray(items)) return;
  for (const item of items) {
    const label = extractAssetLabel(item);
    if (item?.assetId && label) assetLabelsById.set(item.assetId, label);
  }
}

async function ensureAssetLabels(assetIds = []) {
  const missingIds = assetIds.filter((id) => !assetLabelsById.has(id) && !attemptedLabelIds.has(id));
  if ((missingIds.length === 0 && (initialLabelsAttempted || assetLabelsById.size > 0)) || labelsFetchPromise) return false;
  initialLabelsAttempted = true;
  missingIds.forEach((id) => attemptedLabelIds.add(id));
  let updated = false;
  labelsFetchPromise = (async () => {
    try {
      const qRes = await fetch('/api/queue');
      if (qRes.ok) {
        const qData = await qRes.json().catch(() => ({}));
        const qItems = qData.queue?.frozenItems || qData.queue?.items || [];
        recordAssetLabels(qItems);
        if (lastQueueAssetIds.length === 0 && Array.isArray(qItems) && qItems.length > 0) {
          lastQueueAssetIds = qItems.map((it) => it?.assetId).filter(Boolean);
        }
        updated = true;
      }
      if (missingIds.some((id) => !assetLabelsById.has(id))) {
        const vRes = await fetch('/api/videos');
        if (vRes.ok) {
          recordAssetLabels((await vRes.json().catch(() => ({}))).videos);
          updated = true;
        }
      }
    } catch (_) {} finally { labelsFetchPromise = null; }
  })();
  await labelsFetchPromise;
  return updated;
}

function formatDuration(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const [hrs, mins, secs] = [Math.floor(total / 3600), Math.floor((total % 3600) / 60), total % 60];
  return hrs > 0 ? `${hrs}h ${mins}m ${secs}s` : (mins > 0 ? `${mins}m ${secs}s` : `${secs}s`);
}

function setPilotError(message = '') {
  const el = document.getElementById('txtPilotError');
  if (!el) return;
  el.textContent = message || '';
  el.style.display = message ? 'block' : 'none';
}

function renderCaOnboardingHint(caOnboardingUrl) {
  const body = document.getElementById('pilotControlsBody');
  if (!body) return;
  let hintEl = document.getElementById('txtCaOnboardingHint');
  if (!caOnboardingUrl) { if (hintEl) hintEl.style.display = 'none'; return; }
  if (!hintEl) {
    hintEl = document.createElement('div');
    hintEl.id = 'txtCaOnboardingHint';
    hintEl.style.cssText = 'margin-top:6px; font-size:0.74rem; color:var(--muted);';
    const linkRow = document.getElementById('pilotPairingLinkRow');
    if (linkRow && linkRow.parentNode === body) linkRow.insertAdjacentElement('afterend', hintEl);
    else body.appendChild(hintEl);
  }
  hintEl.style.display = 'block';
  hintEl.textContent = '';
  const caLink = document.createElement('a');
  caLink.href = caOnboardingUrl; caLink.target = '_blank'; caLink.rel = 'noopener';
  caLink.style.cssText = 'color:#38bdf8; word-break:break-all;';
  caLink.textContent = caOnboardingUrl;
  hintEl.append('First-time iPhone CA Setup: ', caLink, ' (install & trust ca.crt before /pair)');
}

function renderPilotSummary(data) {
  pilotEnabled = Boolean(data && data.pilotEnabled);

  const badge = document.getElementById('badgePilotStatus');
  const btnToggle = document.getElementById('btnTogglePilot');
  const body = document.getElementById('pilotControlsBody');
  const pairingStatus = document.getElementById('txtPilotPairingStatus');
  const watchEl = document.getElementById('txtWatchHistorySummary');

  if (badge) {
    badge.className = pilotEnabled ? 'badge badge-green' : 'badge badge-slate';
    badge.textContent = pilotEnabled ? '🟢 Pilot: ON' : '⚪ Pilot: OFF';
  }
  if (btnToggle) {
    btnToggle.textContent = pilotEnabled ? 'Disable Pilot' : 'Enable Pilot';
    btnToggle.className = pilotEnabled ? 'action-btn btn-exit' : 'action-btn btn-save';
  }
  if (body) body.style.display = pilotEnabled ? 'block' : 'none';
  if (!pilotEnabled) {
    if (pairingStatus) pairingStatus.textContent = 'Pilot mode is OFF (legacy behavior active)';
    return;
  }
  if (pairingStatus) pairingStatus.textContent = `Active Paired Sessions: ${Number(data.activeSessionsCount) || 0}`;
  const ws = data.watchSummary || {};
  if (watchEl) {
    watchEl.textContent = `PLAYED: ${Number(ws.playedCount) || 0} | CONFIRMED_ZERO: ${Number(ws.confirmedZeroCount) || 0} | UNKNOWN: ${Number(ws.unknownCount) || 0} | Total Watch: ${formatDuration(ws.totalWatchSeconds)}`;
  }

  if (data.pairingUrl) {
    const lnk = document.getElementById('lnkPhoneAccess');
    if (lnk && !lnk.dataset.hasCodeUrl) {
      lnk.href = data.pairingUrl;
      lnk.textContent = data.pairingUrl;
    }
  }
  renderCaOnboardingHint(data.caOnboardingUrl);
  renderPreferencesPanel(data);
  refreshControlledDirectoryBrowser();
}

function ensurePreferenceQueueModes() {
  const sel = document.getElementById('selPilotQueueMode');
  if (!sel) return;
  for (const mode of ['FAVORITES_FIRST', 'FAVORITES_ONLY']) {
    if (!Array.from(sel.options).some((opt) => opt.value === mode)) {
      const opt = document.createElement('option');
      opt.value = mode;
      opt.textContent = mode;
      sel.appendChild(opt);
    }
  }
}

async function postJson(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  setPilotError('');
  return data;
}

async function updateAssetPreference(assetId, patch) {
  try {
    const data = await postJson('/api/preferences', { assetId, ...patch });
    await Promise.all([fetchPilotSummary(), refreshSmartQueue()]);
    return data.preference;
  } catch (err) {
    setPilotError(err.message);
    throw err;
  }
}

function renderPreferencesPanel(data) {
  const body = document.getElementById('pilotControlsBody');
  if (!body) return;
  let container = document.getElementById('pilotPreferencesSection');
  if (!container) {
    container = document.createElement('div');
    container.id = 'pilotPreferencesSection';
    container.style.cssText = 'margin-top:8px; border-top:1px solid #243048; padding-top:8px;';
    body.appendChild(container);
  }
  const byAssetId = data?.preferences?.byAssetId || {};
  recordAssetLabels(data?.watchSummary?.items);
  recordAssetLabels(data?.preferences?.items);
  const assetIds = new Set(lastQueueAssetIds);
  for (const item of [...(data?.watchSummary?.items || []), ...(data?.preferences?.items || [])]) {
    if (item?.assetId) assetIds.add(item.assetId);
  }

  container.textContent = '';
  const conflictsCount = Number(data?.preferences?.conflictsCount)
    || Object.values(byAssetId).filter((p) => p?.isFavorite && p?.isDisliked).length;
  const header = document.createElement('div');
  header.style.cssText = 'font-size:0.74rem; font-weight:700; color:var(--muted); margin-bottom:4px;';
  header.textContent = `Preferences (★ ${Number(data?.preferences?.favoritesCount) || 0} | 👎 ${Number(data?.preferences?.dislikedCount) || 0}${conflictsCount > 0 ? ` | ⚠️ ${conflictsCount}` : ''})`;
  container.appendChild(header);

  const sorted = Array.from(assetIds).sort((a, b) => a.localeCompare(b));
  ensureAssetLabels(sorted).then((updated) => {
    if (updated) renderPreferencesPanel(data);
  });
  if (sorted.length === 0) {
    const empty = document.createElement('div');
    empty.style.cssText = 'font-size:0.72rem; color:#94a3b8;';
    empty.textContent = 'No known assets yet. Refresh queue or report playback.';
    container.appendChild(empty);
    return;
  }

  const makeBtn = (text, onClick) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'action-btn';
    btn.style.cssText = 'padding:2px 6px; font-size:0.68rem;';
    btn.textContent = text;
    btn.addEventListener('click', onClick);
    return btn;
  };

  for (const assetId of sorted.slice(0, 12)) {
    const pref = byAssetId[assetId] || { isFavorite: false, isDisliked: false };
    const hasConflict = Boolean(pref.hasConflict ?? (pref.isFavorite && pref.isDisliked));
    const displayName = assetLabelsById.get(assetId) || assetId;
    const prefix = hasConflict ? '⚠️ ' : (pref.isFavorite ? '★ ' : (pref.isDisliked ? '👎 ' : ''));
    const row = document.createElement('div');
    row.style.cssText = 'display:flex; justify-content:space-between; align-items:center; gap:6px; padding:3px 0; font-size:0.72rem;';
    const label = document.createElement('span');
    label.style.cssText = 'font-family:ui-monospace, monospace; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; flex:1;';
    label.title = assetId;
    label.textContent = `${prefix}${displayName}`;
    row.append(label);
    if (hasConflict) {
      const badge = document.createElement('span');
      badge.style.cssText = 'color:#fbbf24; font-size:0.68rem; font-weight:700; white-space:nowrap;';
      badge.textContent = '⚠️ Fav+Disliked (Excluded)';
      row.append(badge);
    }
    row.append(
      makeBtn(pref.isFavorite ? 'Unfavorite' : 'Favorite', () => updateAssetPreference(assetId, { isFavorite: !pref.isFavorite }).catch(() => {})),
      makeBtn(pref.isDisliked ? 'Restore' : 'Dislike', () => updateAssetPreference(assetId, { isDisliked: !pref.isDisliked }).catch(() => {}))
    );
    container.appendChild(row);
  }
}

async function fetchPilotSummary() {
  try {
    const res = await fetch('/api/pilot/summary');
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      setPilotError(errData.error || `Pilot summary error (${res.status})`);
      return null;
    }
    const data = await res.json();
    setPilotError('');
    renderPilotSummary(data);
    return data;
  } catch (err) {
    setPilotError(err.message || 'Failed to load pilot summary');
    return null;
  }
}

async function togglePilot() {
  const btn = document.getElementById('btnTogglePilot');
  if (btn) btn.disabled = true;
  try {
    await postJson('/api/pilot/toggle', { enabled: !pilotEnabled });
    await fetchPilotSummary();
  } catch (err) {
    setPilotError(err.message || 'Failed to toggle pilot');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function createPairingCode() {
  const btn = document.getElementById('btnCreatePairingCode');
  const txtCode = document.getElementById('txtPairingCode');
  const linkRow = document.getElementById('pilotPairingLinkRow');
  const lnk = document.getElementById('lnkPhoneAccess');
  if (btn) btn.disabled = true;
  try {
    const [codeData, summaryData] = await Promise.all([postJson('/api/pairing/create', {}), fetchPilotSummary()]);
    if (txtCode) txtCode.textContent = `Code: ${codeData.code}`;
    const basePairUrl = summaryData?.pairingUrl || `${window.location.origin}/pair`;
    const fullUrl = codeData.pairingUrl || `${basePairUrl}?code=${encodeURIComponent(codeData.code)}`;
    if (lnk) { lnk.href = fullUrl; lnk.textContent = fullUrl; lnk.dataset.hasCodeUrl = '1'; }
    if (linkRow) linkRow.style.display = 'block';
  } catch (err) {
    setPilotError(err.message || 'Failed to create pairing code');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function revokeAllSessions() {
  const btn = document.getElementById('btnRevokeSessions');
  const txtCode = document.getElementById('txtPairingCode');
  const linkRow = document.getElementById('pilotPairingLinkRow');
  const lnk = document.getElementById('lnkPhoneAccess');
  if (btn) btn.disabled = true;
  try {
    const data = await postJson('/api/pairing/revoke', { all: true });
    if (txtCode) txtCode.textContent = `Revoked (${data.revokedCount || 0})`;
    if (lnk) delete lnk.dataset.hasCodeUrl;
    if (linkRow) linkRow.style.display = 'none';
    await fetchPilotSummary();
  } catch (err) {
    setPilotError(err.message || 'Failed to revoke sessions');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function refreshSmartQueue() {
  const btn = document.getElementById('btnRefreshPilotQueue');
  const sel = document.getElementById('selPilotQueueMode');
  const statusEl = document.getElementById('txtPilotQueueStatus');
  if (btn) btn.disabled = true;
  try {
    const mode = sel ? sel.value : 'UNWATCHED_FIRST';
    const data = await postJson('/api/queue/refresh', { mode });
    const items = Array.isArray(data.queue?.frozenItems)
      ? data.queue.frozenItems
      : (Array.isArray(data.queue?.items) ? data.queue.items : (Array.isArray(data.queue) ? data.queue : []));
    recordAssetLabels(items);
    lastQueueAssetIds = items.map((it) => it?.assetId).filter(Boolean);
    if (statusEl) statusEl.textContent = `Queue ready (${items.length} items, ${mode})`;
    await fetchPilotSummary();
  } catch (err) {
    setPilotError(err.message || 'Failed to refresh smart queue');
  } finally {
    if (btn) btn.disabled = false;
  }
}

export function initPilotPanel() {
  ensurePreferenceQueueModes();
  const btnToggle = document.getElementById('btnTogglePilot');
  const btnCreate = document.getElementById('btnCreatePairingCode');
  const btnRevoke = document.getElementById('btnRevokeSessions');
  const btnRefresh = document.getElementById('btnRefreshPilotQueue');
  const selMode = document.getElementById('selPilotQueueMode');

  if (btnToggle) btnToggle.addEventListener('click', togglePilot);
  if (btnCreate) btnCreate.addEventListener('click', createPairingCode);
  if (btnRevoke) btnRevoke.addEventListener('click', revokeAllSessions);
  if (btnRefresh) btnRefresh.addEventListener('click', refreshSmartQueue);
  if (selMode) selMode.addEventListener('change', refreshSmartQueue);

  if (typeof window !== 'undefined') {
    // Headset-ready preference hook (gated on #31 headset input contract;
    // does not modify any headset/gamepad buttons or optics).
    window.__vrePilotPreferences = {
      setFavorite: (assetId, isFavorite = true) => updateAssetPreference(assetId, { isFavorite: Boolean(isFavorite) }),
      setDisliked: (assetId, isDisliked = true) => updateAssetPreference(assetId, { isDisliked: Boolean(isDisliked) }),
      getPreferences: async () => {
        const res = await fetch('/api/preferences');
        if (!res.ok) throw new Error(`Failed to fetch preferences (${res.status})`);
        return res.json();
      }
    };
  }

  initControlledDirectoryBrowser();
  fetchPilotSummary();
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(fetchPilotSummary, 4000);
}
