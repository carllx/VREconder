// ============================================================
// Bounded Persistent Asset Preference Store (Issue #34)
// Atomic JSON persistence (`pilot_preferences.json`) strictly
// bound to explicit verified `assetId`. Never touches media files.
// ============================================================

import fs from 'node:fs';
import path from 'node:path';

export const PREFERENCE_STORE_VERSION = 1;

function assertValidAssetId(assetId) {
  if (typeof assetId !== 'string' || assetId.trim().length === 0) {
    throw new TypeError('assetId must be a non-empty string');
  }
  return assetId.trim();
}

function assertStrictBoolean(value, fieldName) {
  if (typeof value !== 'boolean') {
    throw new TypeError(`${fieldName} must be a strict boolean`);
  }
  return value;
}

function writeFileAtomicSync(fsOps, targetPath, content) {
  const dir = path.dirname(targetPath);
  const base = path.basename(targetPath);
  const tmpPath = path.join(dir, `${base}.tmp.${process.pid}.${Date.now()}`);
  const fd = fsOps.openSync(tmpPath, 'w');
  try {
    fsOps.writeSync(fd, content, null, 'utf8');
    if (typeof fsOps.fsyncSync === 'function') {
      fsOps.fsyncSync(fd);
    }
  } finally {
    fsOps.closeSync(fd);
  }
  fsOps.renameSync(tmpPath, targetPath);
}

function freezePreference(assetId, record) {
  const isFavorite = Boolean(record?.isFavorite);
  const isDisliked = Boolean(record?.isDisliked);
  return Object.freeze({
    assetId,
    isFavorite,
    isDisliked,
    hasConflict: Boolean(isFavorite && isDisliked),
    updatedAt: record?.updatedAt ?? null
  });
}

/**
 * Creates an atomic JSON preference store in `storageDir/pilot_preferences.json`.
 */
export function createPreferenceStore({ storageDir, fsOps = fs } = {}) {
  if (typeof storageDir !== 'string' || storageDir.trim().length === 0) {
    throw new TypeError('createPreferenceStore requires a non-empty storageDir');
  }

  const resolvedDir = path.resolve(storageDir);
  const filePath = path.join(resolvedDir, 'pilot_preferences.json');
  fsOps.mkdirSync(resolvedDir, { recursive: true });

  const records = new Map();

  function loadFromDisk() {
    if (!fsOps.existsSync(filePath)) return;
    const raw = fsOps.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || typeof parsed.preferences !== 'object') {
      throw new Error('CORRUPT_PREFERENCES_FILE: missing preferences map');
    }
    for (const [key, entry] of Object.entries(parsed.preferences)) {
      const assetId = assertValidAssetId(entry?.assetId ?? key);
      const isFavorite = entry?.isFavorite === true;
      const isDisliked = entry?.isDisliked === true;
      if (isFavorite || isDisliked) {
        records.set(assetId, {
          assetId,
          isFavorite,
          isDisliked,
          updatedAt: typeof entry?.updatedAt === 'string' ? entry.updatedAt : null
        });
      }
    }
  }

  function persistToDisk() {
    const serialized = {};
    const sortedKeys = Array.from(records.keys()).sort((a, b) => a.localeCompare(b));
    for (const key of sortedKeys) {
      serialized[key] = records.get(key);
    }
    const payload = JSON.stringify(
      { version: PREFERENCE_STORE_VERSION, preferences: serialized },
      null,
      2
    );
    writeFileAtomicSync(fsOps, filePath, payload);
  }

  loadFromDisk();

  function setFavorite(assetId, flag) {
    const id = assertValidAssetId(assetId);
    const nextFav = assertStrictBoolean(flag, 'isFavorite');
    const prev = records.get(id);
    const nextDisliked = Boolean(prev?.isDisliked);

    if (!nextFav && !nextDisliked) {
      records.delete(id);
    } else {
      records.set(id, {
        assetId: id,
        isFavorite: nextFav,
        isDisliked: nextDisliked,
        updatedAt: new Date().toISOString()
      });
    }
    persistToDisk();
    return getPreference(id);
  }

  function setDisliked(assetId, flag) {
    const id = assertValidAssetId(assetId);
    const nextDisliked = assertStrictBoolean(flag, 'isDisliked');
    const prev = records.get(id);
    const nextFav = Boolean(prev?.isFavorite);

    if (!nextFav && !nextDisliked) {
      records.delete(id);
    } else {
      records.set(id, {
        assetId: id,
        isFavorite: nextFav,
        isDisliked: nextDisliked,
        updatedAt: new Date().toISOString()
      });
    }
    persistToDisk();
    return getPreference(id);
  }

  function getPreference(assetId) {
    const id = assertValidAssetId(assetId);
    return freezePreference(id, records.get(id));
  }

  function listPreferences() {
    return Array.from(records.keys())
      .sort((a, b) => a.localeCompare(b))
      .map((id) => freezePreference(id, records.get(id)));
  }

  function toExternalPreferencesByAssetId() {
    const out = {};
    const sortedKeys = Array.from(records.keys()).sort((a, b) => a.localeCompare(b));
    for (const id of sortedKeys) {
      const rec = records.get(id);
      out[id] = {
        isFavorite: Boolean(rec.isFavorite),
        isDisliked: Boolean(rec.isDisliked)
      };
    }
    return out;
  }

  return {
    filePath,
    setFavorite,
    setDisliked,
    getPreference,
    listPreferences,
    toExternalPreferencesByAssetId
  };
}
