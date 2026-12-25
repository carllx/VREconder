// ==========================================
// PC Controller — Smart Playback Pilot Panel (Issue #34)
// ==========================================

let pilotEnabled = false;
let pollTimer = null;

function formatDuration(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) return `${hrs}h ${mins}m ${secs}s`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
}

function setPilotError(message = '') {
  const el = document.getElementById('txtPilotError');
  if (!el) return;
  if (message) {
    el.textContent = message;
    el.style.display = 'block';
  } else {
    el.textContent = '';
    el.style.display = 'none';
  }
}

function renderCaOnboardingHint(caOnboardingUrl) {
  const body = document.getElementById('pilotControlsBody');
  if (!body) return;
  let hintEl = document.getElementById('txtCaOnboardingHint');
  if (!caOnboardingUrl) {
    if (hintEl) hintEl.style.display = 'none';
    return;
  }
  if (!hintEl) {
    hintEl = document.createElement('div');
    hintEl.id = 'txtCaOnboardingHint';
    hintEl.style.cssText = 'margin-top:6px; font-size:0.74rem; color:var(--muted);';
    const linkRow = document.getElementById('pilotPairingLinkRow');
    if (linkRow && linkRow.parentNode === body) {
      linkRow.insertAdjacentElement('afterend', hintEl);
    } else {
      body.appendChild(hintEl);
    }
  }
  hintEl.style.display = 'block';
  hintEl.textContent = '';
  hintEl.append('First-time iPhone CA Setup: ');
  const caLink = document.createElement('a');
  caLink.href = caOnboardingUrl;
  caLink.target = '_blank';
  caLink.rel = 'noopener';
  caLink.style.cssText = 'color:#38bdf8; word-break:break-all;';
  caLink.textContent = caOnboardingUrl;
  hintEl.appendChild(caLink);
  hintEl.append(' (install & trust ca.crt before /pair)');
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
  if (body) {
    body.style.display = pilotEnabled ? 'block' : 'none';
  }

  if (!pilotEnabled) {
    if (pairingStatus) pairingStatus.textContent = 'Pilot mode is OFF (legacy behavior active)';
    return;
  }

  const sessionsCount = Number(data.activeSessionsCount) || 0;
  if (pairingStatus) {
    pairingStatus.textContent = `Active Paired Sessions: ${sessionsCount}`;
  }

  const ws = data.watchSummary || {};
  if (watchEl) {
    const played = Number(ws.playedCount) || 0;
    const zero = Number(ws.confirmedZeroCount) || 0;
    const unknown = Number(ws.unknownCount) || 0;
    const watchTime = formatDuration(ws.totalWatchSeconds);
    watchEl.textContent = `PLAYED: ${played} | CONFIRMED_ZERO: ${zero} | UNKNOWN: ${unknown} | Total Watch: ${watchTime}`;
  }

  if (data.pairingUrl) {
    const lnk = document.getElementById('lnkPhoneAccess');
    if (lnk && !lnk.dataset.hasCodeUrl) {
      lnk.href = data.pairingUrl;
      lnk.textContent = data.pairingUrl;
    }
  }
  renderCaOnboardingHint(data.caOnboardingUrl);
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
    const res = await fetch('/api/pilot/toggle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: !pilotEnabled })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      setPilotError(data.error || `Toggle failed (${res.status})`);
    } else {
      setPilotError('');
      await fetchPilotSummary();
    }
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
    const [codeRes, summaryData] = await Promise.all([
      fetch('/api/pairing/create', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }),
      fetchPilotSummary()
    ]);
    const codeData = await codeRes.json().catch(() => ({}));
    if (!codeRes.ok) {
      setPilotError(codeData.error || `Pairing code failed (${codeRes.status})`);
      return;
    }
    setPilotError('');
    if (txtCode) {
      txtCode.textContent = `Code: ${codeData.code}`;
    }
    const basePairUrl = (summaryData && summaryData.pairingUrl) || `${window.location.origin}/pair`;
    const fullUrl = codeData.pairingUrl || `${basePairUrl}?code=${encodeURIComponent(codeData.code)}`;
    if (lnk) {
      lnk.href = fullUrl;
      lnk.textContent = fullUrl;
      lnk.dataset.hasCodeUrl = '1';
    }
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
    const res = await fetch('/api/pairing/revoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ all: true })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      setPilotError(data.error || `Revoke failed (${res.status})`);
      return;
    }
    setPilotError('');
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
    const res = await fetch('/api/queue/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      setPilotError(data.error || `Queue refresh failed (${res.status})`);
      return;
    }
    setPilotError('');
    const count = Array.isArray(data.queue?.items)
      ? data.queue.items.length
      : (Array.isArray(data.queue) ? data.queue.length : 0);
    if (statusEl) {
      statusEl.textContent = `Queue ready (${count} items, ${mode})`;
    }
    await fetchPilotSummary();
  } catch (err) {
    setPilotError(err.message || 'Failed to refresh smart queue');
  } finally {
    if (btn) btn.disabled = false;
  }
}

export function initPilotPanel() {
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

  fetchPilotSummary();
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(fetchPilotSummary, 4000);
}
