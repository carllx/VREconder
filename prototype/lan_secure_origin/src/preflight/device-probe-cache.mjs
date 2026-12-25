import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_BASE_DIR = path.resolve(__dirname, '..', '..');

export const POLICY_VERSION = 'v1.0.0-safari-compat';

export class DeviceProbeCache {
  constructor(storagePath) {
    this.storagePath = storagePath ? path.resolve(storagePath) : path.join(process.cwd(), 'prototype/lan_secure_origin/device_probe_cache.json');
    this.memoryCache = new Map();
    this.loadFromDisk();
  }

  getCacheKey(fingerprintId, clientFamily = 'safari-ios', policyVersion = POLICY_VERSION) {
    return `${fingerprintId}:${clientFamily}:${policyVersion}`;
  }

  loadFromDisk() {
    try {
      if (fs.existsSync(this.storagePath)) {
        const raw = JSON.parse(fs.readFileSync(this.storagePath, 'utf8'));
        for (const [k, v] of Object.entries(raw)) {
          this.memoryCache.set(k, v);
        }
      }
    } catch (e) {}
  }

  saveToDisk() {
    try {
      const obj = Object.fromEntries(this.memoryCache);
      const tmp = `${this.storagePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
      fs.renameSync(tmp, this.storagePath);
    } catch (e) {}
  }

  get(fingerprintId, clientFamily = 'safari-ios', policyVersion = POLICY_VERSION) {
    const key = this.getCacheKey(fingerprintId, clientFamily, policyVersion);
    return this.memoryCache.get(key) || null;
  }

  set(fingerprintId, result, clientFamily = 'safari-ios', policyVersion = POLICY_VERSION, options = {}) {
    const key = this.getCacheKey(fingerprintId, clientFamily, policyVersion);
    const entry = {
      fingerprintId,
      clientFamily,
      policyVersion,
      result,
      cachedAt: new Date().toISOString()
    };
    this.memoryCache.set(key, entry);
    if (options.persist !== false) {
      this.saveToDisk();
    }
    return entry;
  }

  delete(fingerprintId, clientFamily = 'safari-ios', policyVersion = POLICY_VERSION, options = {}) {
    const key = this.getCacheKey(fingerprintId, clientFamily, policyVersion);
    const existed = this.memoryCache.delete(key);
    if (existed && options.persist !== false) {
      this.saveToDisk();
    }
    return existed;
  }

  clear() {
    this.memoryCache.clear();
    this.saveToDisk();
  }
}

function resolveRegistryPath(baseDir, factsCachePath) {
  if (factsCachePath) {
    const resolved = path.resolve(factsCachePath);
    if (resolved.endsWith('.jsonl') || (fs.existsSync(resolved) && fs.statSync(resolved).isFile())) {
      return resolved;
    }
    return path.join(resolved, 'media_health_registry.jsonl');
  }
  return path.join(baseDir ? path.resolve(baseDir) : DEFAULT_BASE_DIR, 'media_health_registry.jsonl');
}

function isGenuineVideoPass(record) {
  if (!record || typeof record !== 'object') return null;
  const verdict = String(record.probeVerdict || '').toUpperCase();
  const finalState = String(record.finalHealthState || '').toUpperCase();
  const isPassVerdict = (verdict === 'PASS_VIDEO' || verdict === 'PASS')
    && finalState !== 'DEVICE_PROBE_FAILED'
    && finalState !== 'FAIL';
  if (!isPassVerdict) return null;

  if (record.compatibilityPolicyVersion && record.compatibilityPolicyVersion !== POLICY_VERSION) {
    return null;
  }

  const dc = record.deviceContext || record.result || record;
  const videoWidth = Number(dc.videoWidth || 0);
  const videoHeight = Number(dc.videoHeight || 0);
  if (!(videoWidth > 0 && videoHeight > 0)) return null;

  const hasRvfc = (dc.rvfcFrameCount !== undefined && dc.rvfcFrameCount !== null)
    || (dc.rVFC !== undefined && dc.rVFC !== null);
  const rvfcFrameCount = Number(dc.rvfcFrameCount ?? dc.rVFC ?? 0);
  if (hasRvfc && !(rvfcFrameCount > 0)) return null;

  return {
    canPlay: true,
    videoWidth,
    videoHeight,
    rvfcFrameCount: hasRvfc ? rvfcFrameCount : 1,
    readyState: dc.readyState ?? null,
    networkState: dc.networkState ?? null,
    source: 'media_health_registry',
    probeTimestamp: record.timestamp || null,
    neutralId: record.neutralId || null
  };
}

/**
 * Hydrates a DeviceProbeCache from media_health_registry.jsonl.
 * Processes entries chronologically so newer failures override older passes.
 *
 * @param {object} [options]
 * @returns {{ imported: number, skipped: number, invalidated: number, totalRecords: number, registryPath: string, exists: boolean }}
 */
export function hydrateDeviceProbeCacheFromRegistry({
  probeCache,
  baseDir,
  factsCachePath,
  clientFamily = 'safari-ios'
} = {}) {
  const registryPath = resolveRegistryPath(baseDir, factsCachePath);
  const exists = fs.existsSync(registryPath);
  if (!probeCache || !exists) {
    return { imported: 0, skipped: 0, invalidated: 0, totalRecords: 0, registryPath, exists };
  }

  const parsed = fs.readFileSync(registryPath, 'utf8')
    .split(/\r?\n/)
    .map((line, idx) => {
      const trimmed = line.trim();
      if (!trimmed) return null;
      try {
        const item = JSON.parse(trimmed);
        if (!item?.fingerprintId) return null;
        return { item, idx, tsMs: item.timestamp ? Date.parse(item.timestamp) : NaN };
      } catch (_) {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => (Number.isFinite(a.tsMs) && Number.isFinite(b.tsMs) && a.tsMs !== b.tsMs ? a.tsMs - b.tsMs : a.idx - b.idx));

  const latestByFingerprint = new Map();
  for (const entry of parsed) latestByFingerprint.set(entry.item.fingerprintId, entry.item);

  let imported = 0;
  let skipped = 0;
  let invalidated = 0;
  for (const [fingerprintId, record] of latestByFingerprint.entries()) {
    const verifiedResult = isGenuineVideoPass(record);
    if (verifiedResult) {
      probeCache.set(fingerprintId, verifiedResult, clientFamily, POLICY_VERSION, { persist: false });
      imported++;
    } else {
      if (probeCache.delete(fingerprintId, clientFamily, POLICY_VERSION, { persist: false })) invalidated++;
      skipped++;
    }
  }

  if (imported > 0 || invalidated > 0) probeCache.saveToDisk();
  return { imported, skipped, invalidated, totalRecords: latestByFingerprint.size, registryPath, exists: true };
}
