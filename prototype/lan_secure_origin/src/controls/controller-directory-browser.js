// ==========================================
// PC Controller — Controlled Directory Browser (Worker C)
// ==========================================

const STATUS_BADGE = {
  PLAYABLE: { label: 'Playable', bg: '#065f46', color: '#34d399' },
  PENDING_VERIFY: { label: 'Pending Verify', bg: '#78350f', color: '#fbbf24' },
  FAILED: { label: 'Failed', bg: '#7f1d1d', color: '#f87171' }
};

let currentFilter = 'ALL';
let isInitialized = false;
let switchCallback = null;

function dispatchMediaSwitch(item) {
  const relPath = item?.relPath || item?.filePath || item?.name;
  if (!relPath) return;
  if (typeof switchCallback === 'function') {
    switchCallback(relPath, item);
    return;
  }
  if (typeof window !== 'undefined' && typeof window.onSelectMedia === 'function') {
    window.onSelectMedia(relPath);
    return;
  }
  fetch('/api/calibration/control', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'select_media', relPath })
  }).catch(() => {});
}

function setBrowserError(message = '') {
  const el = document.getElementById('txtControlledDirError');
  if (!el) return;
  el.textContent = message || '';
  el.style.display = message ? 'block' : 'none';
}

function ensureSectionMounted() {
  const body = document.getElementById('pilotControlsBody');
  if (!body) return null;
  let section = document.getElementById('controlledDirectorySection');
  if (section) return section;

  section = document.createElement('div');
  section.id = 'controlledDirectorySection';
  section.style.cssText = 'margin-top:10px; border-top:1px solid #243048; padding-top:10px;';
  section.innerHTML = `
    <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
      <div style="font-size:0.74rem; font-weight:700; color:var(--muted); text-transform:uppercase;">
        📂 Controlled Directory Browser
      </div>
      <div style="display:flex; align-items:center; gap:6px;">
        <select id="selControlledMode" style="background:#1e293b; color:#cbd5e1; border:1px solid #334155; padding:3px 6px; border-radius:4px; font-size:0.7rem;">
          <option value="CONTROLLED_DIRECTORY">Directory Mode</option>
          <option value="TRIAL_5_FILE">5-File Trial Mode</option>
        </select>
        <select id="selControlledStatusFilter" style="background:#1e293b; color:#fff; border:1px solid #334155; padding:3px 6px; border-radius:4px; font-size:0.72rem;">
          <option value="ALL">ALL</option>
          <option value="PLAYABLE">PLAYABLE</option>
          <option value="PENDING_VERIFY">PENDING_VERIFY</option>
          <option value="FAILED">FAILED</option>
        </select>
      </div>
    </div>
    <div style="margin-top:6px; font-size:0.74rem; color:#cbd5e1;">
      Active Directory: <span id="txtActiveEffectiveDir" style="font-family:ui-monospace, monospace; color:#38bdf8; word-break:break-all;">--</span>
    </div>
    <div style="display:flex; gap:6px; margin-top:6px; align-items:center;">
      <input id="inpControlledDir" type="text" placeholder="Authorized directory path..." style="flex:1; background:#0f172a; color:#f8fafc; border:1px solid #334155; padding:5px 8px; border-radius:4px; font-size:0.74rem; font-family:ui-monospace, monospace;">
      <button id="btnApplyControlledDir" type="button" class="action-btn btn-save" style="padding:5px 10px; font-size:0.74rem;">Apply</button>
    </div>
    <div id="txtControlledDirCounts" style="margin-top:6px; font-size:0.72rem; font-family:ui-monospace, monospace; color:#94a3b8;">
      Total: 0 | Playable: 0 | Pending: 0 | Failed: 0
    </div>
    <div id="txtControlledDirError" style="display:none; margin-top:4px; font-size:0.72rem; color:#f87171;"></div>
    <div id="listControlledDirMedia" style="margin-top:6px; display:flex; flex-direction:column; gap:4px; max-height:220px; overflow-y:auto;"></div>
  `;
  body.appendChild(section);

  document.getElementById('btnApplyControlledDir')?.addEventListener('click', applySelectedDirectory);
  document.getElementById('selControlledStatusFilter')?.addEventListener('change', (e) => {
    currentFilter = e.target.value || 'ALL';
    refreshControlledDirectoryBrowser();
  });
  document.getElementById('selControlledMode')?.addEventListener('change', async (e) => {
    await postDirectorySelect({ selectionMode: e.target.value });
  });

  return section;
}

function renderDirectoryState(state) {
  const section = ensureSectionMounted();
  if (!section || !state) return;

  const activeEl = document.getElementById('txtActiveEffectiveDir');
  const inpEl = document.getElementById('inpControlledDir');
  const modeEl = document.getElementById('selControlledMode');
  const countsEl = document.getElementById('txtControlledDirCounts');
  const listEl = document.getElementById('listControlledDirMedia');

  if (activeEl) activeEl.textContent = state.activeRoot || '(none)';
  if (inpEl && state.activeRoot && document.activeElement !== inpEl) {
    inpEl.value = state.activeRoot;
  }
  if (modeEl && state.selectionMode) modeEl.value = state.selectionMode;

  const c = state.counts || { total: 0, playable: 0, pendingVerify: 0, failed: 0 };
  if (countsEl) {
    countsEl.textContent = `Total: ${c.total} | Playable: ${c.playable} | Pending: ${c.pendingVerify} | Failed: ${c.failed}`;
  }

  if (!listEl) return;
  listEl.textContent = '';
  const items = Array.isArray(state.items) ? state.items : [];
  if (items.length === 0) {
    const empty = document.createElement('div');
    empty.style.cssText = 'font-size:0.72rem; color:#94a3b8; padding:4px 0;';
    empty.textContent = 'No media files match the selected filter.';
    listEl.appendChild(empty);
    return;
  }

  for (const item of items) {
    const row = document.createElement('div');
    row.style.cssText = 'display:flex; justify-content:space-between; align-items:center; gap:6px; padding:4px 6px; background:rgba(0,0,0,0.22); border-radius:4px; font-size:0.72rem;';

    const nameSpan = document.createElement('span');
    nameSpan.style.cssText = 'font-family:ui-monospace, monospace; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; flex:1;';
    nameSpan.title = item.filePath || item.name;
    nameSpan.textContent = item.name || item.relPath;

    const badgeMeta = STATUS_BADGE[item.status] || STATUS_BADGE.PENDING_VERIFY;
    const badge = document.createElement('span');
    badge.className = 'badge';
    badge.style.cssText = `background:${badgeMeta.bg}; color:${badgeMeta.color}; font-size:0.66rem; padding:2px 6px; white-space:nowrap;`;
    badge.textContent = badgeMeta.label;
    badge.title = item.reason || '';

    const btnSwitch = document.createElement('button');
    btnSwitch.type = 'button';
    btnSwitch.className = 'action-btn';
    btnSwitch.style.cssText = 'padding:2px 8px; font-size:0.68rem; white-space:nowrap;';
    btnSwitch.textContent = 'Select / Switch';
    btnSwitch.addEventListener('click', () => {
      setBrowserError('');
      dispatchMediaSwitch(item);
    });

    row.append(nameSpan, badge, btnSwitch);
    listEl.appendChild(row);
  }
}

async function postDirectorySelect(payload) {
  const btn = document.getElementById('btnApplyControlledDir');
  if (btn) btn.disabled = true;
  try {
    const res = await fetch('/api/controlled-directory/select', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      setBrowserError(data.message || data.error || `Directory switch failed (${res.status})`);
      return null;
    }
    setBrowserError('');
    await refreshControlledDirectoryBrowser();
    return data;
  } catch (err) {
    setBrowserError(err.message || 'Directory switch failed');
    return null;
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function applySelectedDirectory() {
  const inp = document.getElementById('inpControlledDir');
  const activeRoot = inp ? inp.value.trim() : '';
  if (!activeRoot) {
    setBrowserError('Enter an authorized directory path');
    return null;
  }
  return postDirectorySelect({ activeRoot });
}

export async function refreshControlledDirectoryBrowser() {
  const section = ensureSectionMounted();
  if (!section) return null;
  try {
    const res = await fetch(`/api/controlled-directory/state?status=${encodeURIComponent(currentFilter)}`);
    if (res.status === 404) {
      section.style.display = 'none';
      return null;
    }
    section.style.display = 'block';
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      setBrowserError(data.message || data.error || `Failed to load directory state (${res.status})`);
      return null;
    }
    setBrowserError('');
    renderDirectoryState(data);
    return data;
  } catch (err) {
    setBrowserError(err.message || 'Failed to load directory state');
    return null;
  }
}

export function initControlledDirectoryBrowser({ onSelectMedia } = {}) {
  if (typeof onSelectMedia === 'function') switchCallback = onSelectMedia;
  ensureSectionMounted();
  if (!isInitialized) {
    isInitialized = true;
    refreshControlledDirectoryBrowser();
  }
}
