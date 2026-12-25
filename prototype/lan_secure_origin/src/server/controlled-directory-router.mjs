import fs from 'node:fs';
import path from 'node:path';

const VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.m4v', '.mkv', '.webm', '.avi']);
const VALID_STATUS_FILTERS = new Set(['ALL', 'PLAYABLE', 'PENDING_VERIFY', 'FAILED']);
const VALID_SELECTION_MODES = new Set(['CONTROLLED_DIRECTORY', 'TRIAL_5_FILE']);
const CONFIG_FILENAME = 'controlled_directory_config.json';

function normalizePathForCompare(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return '';
  const resolved = path.resolve(rawPath.trim()).replace(/\\/g, '/');
  const trimmed = (resolved.length > 1 && !/^[a-zA-Z]:\/$/.test(resolved))
    ? resolved.replace(/\/+$/, '')
    : resolved;
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

function isWithinRoot(candidatePath, rootPath) {
  const c = normalizePathForCompare(candidatePath);
  const r = normalizePathForCompare(rootPath);
  if (!c || !r) return false;
  if (c === r) return true;
  const prefix = r.endsWith('/') ? r : `${r}/`;
  return c.startsWith(prefix);
}

function isExistingDirectory(dirPath) {
  if (!dirPath) return false;
  try {
    return fs.existsSync(dirPath) && fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function lookupPathRecord(store, filePath, stat) {
  if (!store) return null;
  if (typeof store === 'function') return store(filePath, stat) || null;
  const norm = normalizePathForCompare(filePath);
  const resolved = path.resolve(filePath);
  const candidates = [filePath, resolved, resolved.replace(/\\/g, '/'), norm];
  if (store instanceof Map) {
    for (const key of candidates) {
      if (store.has(key)) return store.get(key);
    }
    for (const [k, v] of store.entries()) {
      if (normalizePathForCompare(k) === norm) return v;
    }
    return null;
  }
  if (typeof store === 'object') {
    for (const key of candidates) {
      if (Object.prototype.hasOwnProperty.call(store, key)) return store[key];
    }
    for (const [k, v] of Object.entries(store)) {
      if (normalizePathForCompare(k) === norm) return v;
    }
  }
  return null;
}

function classifyMediaItem(filePath, stat, admissionsByPath, failedByPath) {
  const failed = lookupPathRecord(failedByPath, filePath, stat);
  if (failed && (failed === true || failed.failed === true || failed.allowed !== true)) {
    return { status: 'FAILED', reason: failed.reason || failed.error || 'PLAYBACK_FAILED', classification: failed.classification || 'PLAYBACK_FAILED' };
  }
  const admission = lookupPathRecord(admissionsByPath, filePath, stat);
  if (admission && admission.allowed === false) {
    return { status: 'FAILED', reason: admission.reason || admission.classification || 'ADMISSION_REJECTED', classification: admission.classification || 'ADMISSION_REJECTED' };
  }
  const isEstimated = Boolean(admission && (admission.status === 'ESTIMATED_PLAYABLE' || admission.classification === 'ESTIMATED_PLAYABLE' || admission.estimatedPlayable === true));
  if (admission && admission.allowed === true && !isEstimated) {
    const expectedSize = typeof admission.size === 'number' ? admission.size : (typeof admission.sizeBytes === 'number' ? admission.sizeBytes : null);
    const sizeDrifted = expectedSize !== null && expectedSize !== stat.size;
    const mtimeDrifted = typeof admission.mtimeMs === 'number' && Math.abs(admission.mtimeMs - stat.mtimeMs) > 1;
    if (sizeDrifted || mtimeDrifted) {
      return { status: 'PENDING_VERIFY', reason: 'EVIDENCE_DRIFTED', classification: 'EVIDENCE_DRIFTED' };
    }
    return { status: 'PLAYABLE', reason: admission.reason || 'ADMITTED', classification: admission.classification || 'ADMITTED' };
  }
  if (isEstimated) {
    return { status: 'PENDING_VERIFY', reason: admission.reason || 'ESTIMATED_PLAYABLE', classification: 'ESTIMATED_PLAYABLE', estimatedPlayable: true };
  }
  return { status: 'PENDING_VERIFY', reason: 'UNVERIFIED', classification: 'UNVERIFIED' };
}

/**
 * Creates a controlled real-directory manager that enforces authorized-root containment,
 * persists active directory & selection mode atomically, and classifies media strictly.
 */
export function createControlledDirectoryManager({
  storageDir = null,
  authorizedRoots = [],
  initialActiveRoot = null,
  admissionsByPath = {},
  failedByPath = {},
  onActiveRootChanged = null
} = {}) {
  const normalizedRoots = (Array.isArray(authorizedRoots) ? authorizedRoots : [])
    .filter((r) => typeof r === 'string' && r.trim().length > 0)
    .map((r) => path.resolve(r.trim()));

  const configPath = storageDir ? path.join(storageDir, CONFIG_FILENAME) : null;
  let activeRoot = null;
  let selectionMode = 'CONTROLLED_DIRECTORY';

  function persistConfig() {
    if (!configPath) return;
    fs.mkdirSync(storageDir, { recursive: true });
    const tmpPath = `${configPath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, JSON.stringify({ activeRoot, selectionMode }, null, 2), 'utf8');
    fs.renameSync(tmpPath, configPath);
  }

  function isAuthorized(candidatePath) {
    return normalizedRoots.some((root) => isWithinRoot(candidatePath, root));
  }

  function restoreInitialState() {
    if (configPath && fs.existsSync(configPath)) {
      try {
        const saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        if (VALID_SELECTION_MODES.has(saved?.selectionMode)) {
          selectionMode = saved.selectionMode;
        }
        if (saved?.activeRoot && isAuthorized(saved.activeRoot) && isExistingDirectory(saved.activeRoot)) {
          activeRoot = path.resolve(saved.activeRoot);
          return;
        }
      } catch {
        // Ignore corrupt config and fall back to initialActiveRoot / first authorized root
      }
    }

    if (initialActiveRoot && isAuthorized(initialActiveRoot) && isExistingDirectory(initialActiveRoot)) {
      activeRoot = path.resolve(initialActiveRoot);
      return;
    }

    const firstValid = normalizedRoots.find((r) => isExistingDirectory(r));
    activeRoot = firstValid || null;
  }

  restoreInitialState();

  function selectActiveRoot(requestedPath, opts = {}) {
    if (typeof requestedPath !== 'string' || !requestedPath.trim()) {
      return { ok: false, statusCode: 400, error: 'INVALID_DIRECTORY_PATH', message: 'Directory path is required' };
    }
    const resolved = path.resolve(requestedPath.trim());
    if (!isAuthorized(resolved)) {
      return {
        ok: false,
        statusCode: 403,
        error: 'OUTSIDE_AUTHORIZED_ROOT',
        message: 'Requested directory is outside authorized roots'
      };
    }
    if (!isExistingDirectory(resolved)) {
      return {
        ok: false,
        statusCode: 400,
        error: 'DIRECTORY_NOT_FOUND',
        message: 'Requested directory does not exist'
      };
    }
    if (opts.selectionMode && VALID_SELECTION_MODES.has(opts.selectionMode)) {
      selectionMode = opts.selectionMode;
    }
    activeRoot = resolved;
    persistConfig();
    if (typeof onActiveRootChanged === 'function') {
      onActiveRootChanged(activeRoot, { selectionMode });
    }
    return { ok: true, statusCode: 200, activeRoot, selectionMode };
  }

  function setSelectionMode(mode) {
    if (!VALID_SELECTION_MODES.has(mode)) {
      return { ok: false, statusCode: 400, error: 'INVALID_SELECTION_MODE', message: `Invalid mode: ${mode}` };
    }
    selectionMode = mode;
    persistConfig();
    return { ok: true, statusCode: 200, activeRoot, selectionMode };
  }

  function listDirectoryMedia({ statusFilter = 'ALL' } = {}) {
    const rawFilter = typeof statusFilter === 'string' ? statusFilter.trim().toUpperCase() : 'ALL';
    const normalizedFilter = VALID_STATUS_FILTERS.has(rawFilter) ? rawFilter : 'ALL';
    const counts = { total: 0, playable: 0, pendingVerify: 0, failed: 0 };
    const allItems = [];

    if (activeRoot && isExistingDirectory(activeRoot)) {
      const entries = fs.readdirSync(activeRoot, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const ext = path.extname(entry.name).toLowerCase();
        if (!VIDEO_EXTENSIONS.has(ext)) continue;

        const fullPath = path.join(activeRoot, entry.name);
        let stat;
        try {
          stat = fs.statSync(fullPath);
        } catch {
          counts.total += 1; counts.failed += 1;
          allItems.push({ name: entry.name, relPath: entry.name, filePath: fullPath, size: 0, mtimeMs: 0, status: 'FAILED', reason: 'STAT_ERROR', classification: 'STAT_ERROR' });
          continue;
        }

        const classified = classifyMediaItem(fullPath, stat, admissionsByPath, failedByPath);
        counts.total += 1;
        if (classified.status === 'PLAYABLE') counts.playable += 1;
        else if (classified.status === 'FAILED') counts.failed += 1;
        else counts.pendingVerify += 1;

        allItems.push({
          name: entry.name, relPath: entry.name, filePath: fullPath,
          size: stat.size, mtimeMs: stat.mtimeMs, ...classified
        });
      }
    }

    allItems.sort((a, b) => a.name.localeCompare(b.name));
    const items = normalizedFilter === 'ALL' ? allItems : allItems.filter((item) => item.status === normalizedFilter);

    return { activeRoot, authorizedRoots: [...normalizedRoots], selectionMode, statusFilter: normalizedFilter, counts, items };
  }

  return {
    get activeRoot() { return activeRoot; },
    get selectionMode() { return selectionMode; },
    get authorizedRoots() { return [...normalizedRoots]; },
    isAuthorized,
    selectActiveRoot,
    setSelectionMode,
    listDirectoryMedia
  };
}

/**
 * Handles `/api/controlled-directory/*` routes.
 */
export async function handleControlledDirectoryRoute(
  req, res, pathname, urlObj, reqCtx, manager, { sendJson, readJsonBody, isStrictLoopbackAddress }
) {
  if (!pathname.startsWith('/api/controlled-directory/')) return false;
  if (!manager) {
    sendJson(res, 404, { error: 'CONTROLLED_DIRECTORY_NOT_CONFIGURED' });
    return true;
  }

  if (pathname === '/api/controlled-directory/state' && req.method === 'GET') {
    if (!isStrictLoopbackAddress(reqCtx?.remoteAddress) && !reqCtx?.isPairedHttps) {
      sendJson(res, reqCtx?.authStatusCode || 403, { error: reqCtx?.authReason || 'PC_LOOPBACK_OR_PAIRED_ONLY' });
      return true;
    }
    sendJson(res, 200, manager.listDirectoryMedia({ statusFilter: urlObj.searchParams.get('status') || 'ALL' }));
    return true;
  }

  if (pathname === '/api/controlled-directory/select' && req.method === 'POST') {
    if (!isStrictLoopbackAddress(reqCtx?.remoteAddress)) {
      sendJson(res, 403, { error: 'PC_LOOPBACK_ONLY' });
      return true;
    }
    try {
      const body = await readJsonBody(req);
      const requestedPath = body?.activeRoot ?? body?.path ?? body?.root;
      const result = (!requestedPath && body?.selectionMode)
        ? manager.setSelectionMode(body.selectionMode)
        : manager.selectActiveRoot(requestedPath, { selectionMode: body?.selectionMode });
      if (!result.ok) {
        sendJson(res, result.statusCode, { error: result.error, message: result.message });
        return true;
      }
      sendJson(res, 200, { ...result, state: manager.listDirectoryMedia() });
    } catch (err) {
      sendJson(res, 400, { error: err.message });
    }
    return true;
  }

  return false;
}

/** Resolves a media path against controlledDirectoryManager or fallback roots. */
export function resolveControlledMediaPath(relParam, manager, fallbackRoots = []) {
  if (!relParam) return null;
  if (manager) {
    for (const root of [manager.activeRoot, ...manager.authorizedRoots].filter(Boolean)) {
      const resolved = path.resolve(root, relParam);
      if (manager.isAuthorized(resolved) && fs.existsSync(resolved)) return resolved;
    }
    return null;
  }
  for (const base of [...fallbackRoots, ...fallbackRoots.map((r) => path.dirname(r))]) {
    const resolved = path.resolve(base, relParam);
    const rel = path.relative(base, resolved);
    if (!rel.startsWith('..') && !path.isAbsolute(rel) && fs.existsSync(resolved)) return resolved;
  }
  return null;
}

/** Wires controlledDirectoryManager for server.mjs and keeps cert-helper activeMediaRoot synced. */
export function createServerControlledDirectory(pilotOptions, dataDir, { setActiveMediaRoot, broadcastCalibrationEvent }) {
  if (!pilotOptions?.controlledDirectoryManager && !Array.isArray(pilotOptions?.authorizedRoots)) return null;
  const syncRoot = (newRoot, meta) => {
    if (newRoot) {
      const res = setActiveMediaRoot(newRoot);
      broadcastCalibrationEvent?.({ type: 'media_root_updated', root: res.root, videoCount: res.videoCount, selectionMode: meta?.selectionMode });
    }
    if (typeof pilotOptions.onActiveRootChanged === 'function') pilotOptions.onActiveRootChanged(newRoot, meta);
  };
  const manager = pilotOptions.controlledDirectoryManager || createControlledDirectoryManager({
    storageDir: pilotOptions.storageDir || path.join(dataDir, 'pilot_watch_history'),
    authorizedRoots: pilotOptions.authorizedRoots, initialActiveRoot: pilotOptions.initialActiveRoot || null,
    admissionsByPath: pilotOptions.admissionsByPath || {}, failedByPath: pilotOptions.failedByPath || {},
    onActiveRootChanged: syncRoot
  });
  if (manager.activeRoot) setActiveMediaRoot(manager.activeRoot);
  return manager;
}
