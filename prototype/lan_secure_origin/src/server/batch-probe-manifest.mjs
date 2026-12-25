/**
 * Centralized iPhone Batch-Probe Manifest Helper
 *
 * Builds, validates, and summarizes bounded (<= 8 items) batch-probe manifests
 * so /compat-preflight or /library-health-check can execute representative
 * device probes in a single centralized pass without manual per-video clicks.
 */

export const BATCH_PROBE_MANIFEST_VERSION = '1.0.0';
export const HARD_MAX_BATCH_SAMPLES = 8;
export const DEFAULT_PROBE_TIMEOUT_SEC = 15;
export const DEFAULT_PROBE_TIMEOUT_MS = DEFAULT_PROBE_TIMEOUT_SEC * 1000;
export const MAX_PROBE_TIMEOUT_MS = 60000;

export const PROBE_OUTCOMES = Object.freeze({
  PASS_VIDEO: 'PASS_VIDEO',
  FAIL: 'FAIL',
  TIMEOUT: 'TIMEOUT'
});

const PASS_VERDICTS = new Set(['PASS_VIDEO', 'PASS', 'PLAYABLE']);

function normalizeManifestEntry(item, index) {
  if (!item || typeof item !== 'object') {
    throw new TypeError(`Batch probe item at index ${index} must be an object`);
  }
  const id = String(item.id || item.sampleId || '').trim();
  if (!id) {
    throw new Error(`Batch probe item at index ${index} is missing a non-empty id`);
  }
  const streamUrl = String(item.streamUrl || item.url || '').trim();
  if (!streamUrl) {
    throw new Error(`Batch probe item "${id}" is missing a non-empty streamUrl`);
  }

  const category = String(item.category || 'uncategorized').trim();
  const timeoutMsRaw = Number(item.timeoutMs);
  const timeoutSecRaw = Number(item.targetTimeoutSec);
  const timeoutMs = Number.isFinite(timeoutMsRaw) && timeoutMsRaw > 0
    ? Math.min(Math.round(timeoutMsRaw), MAX_PROBE_TIMEOUT_MS)
    : (Number.isFinite(timeoutSecRaw) && timeoutSecRaw > 0
      ? Math.min(Math.round(timeoutSecRaw), 60) * 1000
      : DEFAULT_PROBE_TIMEOUT_MS);
  const targetTimeoutSec = Math.max(1, Math.round(timeoutMs / 1000));

  return {
    index,
    id,
    category,
    streamUrl,
    label: item.label ? String(item.label).trim() : id,
    expectedDisposition: item.expectedDisposition ? String(item.expectedDisposition).trim() : null,
    targetTimeoutSec,
    timeoutMs,
    probeMode: 'centralized_batch'
  };
}

/**
 * Builds and validates a bounded (<= 8 items) centralized iPhone batch-probe manifest.
 */
export function buildBatchProbeManifest({ items, maxSamples = HARD_MAX_BATCH_SAMPLES, manifestId } = {}) {
  if (!Array.isArray(items)) {
    throw new TypeError('buildBatchProbeManifest requires an items array');
  }
  if (!Number.isInteger(maxSamples) || maxSamples < 1 || maxSamples > HARD_MAX_BATCH_SAMPLES) {
    throw new RangeError(`maxSamples must be an integer between 1 and ${HARD_MAX_BATCH_SAMPLES}`);
  }

  const seenIds = new Set();
  const deduped = [];
  for (const item of items) {
    const candidateId = item && typeof item === 'object' ? String(item.id || item.sampleId || '').trim() : '';
    if (candidateId && seenIds.has(candidateId)) continue;
    if (candidateId) seenIds.add(candidateId);
    deduped.push(item);
  }

  const entries = deduped.slice(0, maxSamples).map((item, idx) => normalizeManifestEntry(item, idx));
  const categories = [...new Set(entries.map(entry => entry.category))];

  return {
    version: BATCH_PROBE_MANIFEST_VERSION,
    manifestId: manifestId ? String(manifestId).trim() : `batch_probe_${Date.now()}`,
    createdAt: new Date().toISOString(),
    maxSamples,
    totalCandidates: deduped.length,
    selectedCount: entries.length,
    truncatedCount: Math.max(0, deduped.length - entries.length),
    categories,
    entries
  };
}

/**
 * Validates an existing batch-probe manifest object.
 */
export function validateBatchProbeManifest(manifest) {
  const errors = [];
  if (!manifest || typeof manifest !== 'object') {
    return { valid: false, errors: ['Manifest must be an object'] };
  }
  if (!Array.isArray(manifest.entries)) {
    errors.push('Manifest entries must be an array');
  } else {
    if (manifest.entries.length > HARD_MAX_BATCH_SAMPLES) {
      errors.push(`Manifest exceeds hard cap of ${HARD_MAX_BATCH_SAMPLES} entries`);
    }
    const seen = new Set();
    manifest.entries.forEach((entry, idx) => {
      if (!entry || typeof entry !== 'object') {
        errors.push(`Entry ${idx} must be an object`);
        return;
      }
      if (!entry.id || typeof entry.id !== 'string') {
        errors.push(`Entry ${idx} missing valid id`);
      } else if (seen.has(entry.id)) {
        errors.push(`Duplicate entry id: ${entry.id}`);
      } else {
        seen.add(entry.id);
      }
      if (!entry.streamUrl || typeof entry.streamUrl !== 'string') {
        errors.push(`Entry ${idx} missing valid streamUrl`);
      }
    });
  }
  return { valid: errors.length === 0, errors };
}

/**
 * Summarizes centralized batch-probe results across verdicts and categories.
 */
export function summarizeBatchProbeResults(input) {
  const results = Array.isArray(input)
    ? input
    : (input && Array.isArray(input.results) ? input.results : null);

  if (!results) {
    throw new TypeError('summarizeBatchProbeResults requires an array of results');
  }

  const byVerdict = {};
  const byCategory = {};
  const failedItems = [];
  let passedCount = 0;

  for (const row of results) {
    if (!row || typeof row !== 'object') {
      throw new TypeError('Each batch probe result must be an object');
    }
    const id = String(row.id || row.sampleId || 'unknown').trim();
    const category = String(row.category || 'uncategorized').trim();
    const verdict = String(row.verdict || 'UNKNOWN').trim().toUpperCase();
    const passed = PASS_VERDICTS.has(verdict);

    byVerdict[verdict] = (byVerdict[verdict] || 0) + 1;
    if (!byCategory[category]) {
      byCategory[category] = { total: 0, passed: 0, failed: 0, verdicts: {} };
    }
    byCategory[category].total += 1;
    byCategory[category].verdicts[verdict] = (byCategory[category].verdicts[verdict] || 0) + 1;

    if (passed) {
      passedCount += 1;
      byCategory[category].passed += 1;
    } else {
      byCategory[category].failed += 1;
      failedItems.push({
        id,
        category,
        verdict,
        errorCode: row.errorCode ? String(row.errorCode) : null
      });
    }
  }

  const total = results.length;
  const failedCount = total - passedCount;
  const passRate = total > 0 ? Math.round((passedCount / total) * 1000) / 1000 : 0;

  return {
    total,
    passedCount,
    failedCount,
    timedOutCount: byVerdict[PROBE_OUTCOMES.TIMEOUT] || 0,
    passRate,
    allPassed: total > 0 && failedCount === 0,
    byVerdict,
    byCategory,
    failedItems
  };
}
