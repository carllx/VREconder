import fs from 'node:fs';
import path from 'node:path';

const ADMITTED_VERDICTS = new Set(['PASS', 'PASS_VIDEO', 'ADMITTED', 'READY_DIRECT', 'HEALTHY_DIRECT']);

function normalizePathSlashes(rawPath) {
  return String(rawPath || '').replace(/\\/g, '/').trim().replace(/\/+$/, '');
}

function isWithinAllowedRoots(filePath, allowedRoots) {
  if (!Array.isArray(allowedRoots) || allowedRoots.length === 0) return true;
  const normLower = normalizePathSlashes(filePath).toLowerCase();
  if (!normLower) return false;
  return allowedRoots.some((root) => {
    const normRoot = normalizePathSlashes(typeof root === 'string' ? root : root?.path).toLowerCase();
    return Boolean(normRoot) && normLower.startsWith(`${normRoot}/`);
  });
}

function extractDurationSeconds(entry) {
  const candidates = [
    entry?.durationSeconds, entry?.durationSec, entry?.duration,
    entry?.video?.durationSec, entry?.video?.duration, entry?.format?.duration
  ];
  for (const val of candidates) {
    if (val === null || val === undefined || val === '') continue;
    const num = typeof val === 'number' ? val : Number.parseFloat(String(val));
    if (Number.isFinite(num) && num > 0) return num;
  }
  return null;
}

function extractSizeAndMtime(entry) {
  const fp = entry?.fingerprint || {};
  const sizeBytes = Number(fp.sizeBytes ?? fp.size ?? entry?.sizeBytes ?? entry?.size);
  const mtimeMs = Number(fp.mtimeMs ?? entry?.mtimeMs);
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0 || !Number.isFinite(mtimeMs)) return null;
  return { sizeBytes, mtimeMs };
}

/**
 * Evaluates static Safari direct-play admission strictly from probed media facts.
 * Reuses preflight static rules without ever fabricating `allowed: true`.
 */
export function evaluateStaticAdmissionFromFacts(facts, filePath = '') {
  if (!facts || typeof facts !== 'object' || !facts.video || typeof facts.video !== 'object') {
    return { admitted: false, reason: 'MISSING_VIDEO_FACTS' };
  }
  const resolvedPath = filePath || facts.canonicalPath || facts.fingerprint?.canonicalPath || '';
  const ext = resolvedPath ? path.posix.extname(normalizePathSlashes(resolvedPath)).toLowerCase() : (facts.ext || '').toLowerCase();
  if (ext !== '.mp4') {
    return { admitted: false, reason: `UNSUPPORTED_CONTAINER:${ext || 'unknown'}` };
  }
  const cleanTopology = facts.videoCount === 1 && facts.audioCount === 1 && facts.chapterCount === 0
    && facts.subtitleCount === 0 && (!Array.isArray(facts.chapters) || facts.chapters.length === 0)
    && (!Array.isArray(facts.otherStreams) || facts.otherStreams.length === 0);
  if (!cleanTopology) return { admitted: false, reason: 'NON_STANDARD_TOPOLOGY' };

  const codec = String(facts.video.codec || '').toLowerCase();
  const tag = String(facts.video.codecTag || '').toLowerCase();
  const bitDepth = typeof facts.video.bitDepth === 'number' ? facts.video.bitDepth : null;
  if (codec === 'h264' && tag === 'avc1') return { admitted: true, policy: 'safari-static-direct-h264' };
  if (codec === 'hevc' && tag === 'hvc1' && bitDepth === 8) return { admitted: true, policy: 'safari-static-direct-hvc1-8bit' };
  return { admitted: false, reason: `UNADMITTED_CODEC:${codec || 'unknown'}/${tag || 'unknown'}` };
}

function readFactsCache(admissionCachePath) {
  if (!admissionCachePath || !fs.existsSync(admissionCachePath)) return [];
  const raw = JSON.parse(fs.readFileSync(admissionCachePath, 'utf8'));
  const items = [];
  if (Array.isArray(raw)) {
    for (const row of raw) {
      const entry = row?.facts || row;
      if (entry && typeof entry === 'object') items.push({ keyId: entry.fingerprint?.fingerprintId || entry.fingerprintId || null, entry });
    }
  } else if (raw && typeof raw === 'object') {
    for (const [keyId, val] of Object.entries(raw)) {
      const entry = val?.facts || val;
      if (entry && typeof entry === 'object') items.push({ keyId, entry });
    }
  }
  return items;
}

function classifyVerdictRecord(rec) {
  if (!rec || typeof rec !== 'object') return null;
  if (rec.allowed === true || rec.admitted === true) return { admitted: true, verdict: 'ALLOWED' };
  const fields = [rec.verdict, rec.finalState, rec.staticDisposition, rec.classification]
    .map((v) => String(v || '').trim().toUpperCase())
    .filter(Boolean);
  for (const val of fields) {
    if (ADMITTED_VERDICTS.has(val)) return { admitted: true, verdict: val };
  }
  return { admitted: false, verdict: fields[0] || 'UNADMITTED' };
}

function readHealthRegistry(healthRegistryPath) {
  const byFingerprint = new Map();
  const byPath = new Map();
  if (!healthRegistryPath || !fs.existsSync(healthRegistryPath)) return { byFingerprint, byPath };
  const lines = fs.readFileSync(healthRegistryPath, 'utf8').split(/\r?\n/).filter((l) => l.trim().length > 0);
  for (const line of lines) {
    try {
      const rec = JSON.parse(line);
      const verdict = classifyVerdictRecord(rec);
      if (!verdict) continue;
      if (rec.fingerprintId) byFingerprint.set(String(rec.fingerprintId), verdict);
      const recPath = normalizePathSlashes(rec.canonicalPath || rec.filePath || rec.path).toLowerCase();
      if (recPath) byPath.set(recPath, verdict);
    } catch {}
  }
  return { byFingerprint, byPath };
}

function readProvisionalAdmissions(provisionalAdmissionsPath) {
  const byFingerprint = new Map();
  const byPath = new Map();
  const list = [];
  if (!provisionalAdmissionsPath || !fs.existsSync(provisionalAdmissionsPath)) return { byFingerprint, byPath, list };
  const raw = JSON.parse(fs.readFileSync(provisionalAdmissionsPath, 'utf8'));
  const admissions = Array.isArray(raw) ? raw : (Array.isArray(raw?.admissions) ? raw.admissions : []);
  for (const rec of admissions) {
    const verdict = classifyVerdictRecord(rec);
    if (!verdict) continue;
    const item = { ...verdict, rec };
    list.push(item);
    if (rec.fingerprintId) byFingerprint.set(String(rec.fingerprintId), item);
    const recPath = normalizePathSlashes(rec.canonicalPath || rec.filePath || rec.path).toLowerCase();
    if (recPath) byPath.set(recPath, item);
  }
  return { byFingerprint, byPath, list };
}

/**
 * Imports read-only VREconder admission caches without fabricating `allowed: true`
 * or missing durations.
 */
export function importReadOnlyAdmissions({
  admissionCachePath = null,
  healthRegistryPath = null,
  provisionalAdmissionsPath = null,
  allowedRoots = null
} = {}) {
  const sourceFiles = [admissionCachePath, healthRegistryPath, provisionalAdmissionsPath]
    .filter((p) => typeof p === 'string' && p.trim() !== '' && fs.existsSync(p));
  const factsEntries = readFactsCache(admissionCachePath);
  const registry = readHealthRegistry(healthRegistryPath);
  const provisional = readProvisionalAdmissions(provisionalAdmissionsPath);

  const admissionsByPath = {};
  const entriesByPath = {};
  const skippedMissingDuration = [];
  const skippedUnadmitted = [];
  const seenPaths = new Set();

  function processCandidate(entry, keyId = null) {
    const fp = entry?.fingerprint || {};
    const rawPath = fp.canonicalPath || entry?.canonicalPath || entry?.filePath || entry?.path || '';
    const normPath = normalizePathSlashes(rawPath);
    if (!normPath) return;
    const normLower = normPath.toLowerCase();
    if (seenPaths.has(normLower)) return;
    seenPaths.add(normLower);
    if (!isWithinAllowedRoots(normPath, allowedRoots)) return;

    const fingerprintId = fp.fingerprintId || entry?.fingerprintId || keyId || null;
    const stats = extractSizeAndMtime(entry);
    if (!stats) {
      skippedUnadmitted.push({ path: normPath, fingerprintId, reason: 'INVALID_SIZE_OR_MTIME' });
      return;
    }
    const durationSeconds = extractDurationSeconds(entry);
    if (durationSeconds === null) {
      skippedMissingDuration.push({ path: normPath, fingerprintId, reason: 'MISSING_DURATION' });
      return;
    }

    const regMatch = (fingerprintId && registry.byFingerprint.get(String(fingerprintId))) || registry.byPath.get(normLower) || null;
    let admissionSource = null;
    if (regMatch) {
      if (!regMatch.admitted) {
        skippedUnadmitted.push({ path: normPath, fingerprintId, reason: `REGISTRY_${regMatch.verdict}` });
        return;
      }
      admissionSource = 'health-registry';
    } else {
      const provMatch = (fingerprintId && provisional.byFingerprint.get(String(fingerprintId))) || provisional.byPath.get(normLower) || null;
      if (provMatch) {
        if (!provMatch.admitted) {
          skippedUnadmitted.push({ path: normPath, fingerprintId, reason: `PROVISIONAL_${provMatch.verdict}` });
          return;
        }
        admissionSource = 'provisional-admissions';
      } else {
        const staticEval = evaluateStaticAdmissionFromFacts(entry, normPath);
        if (!staticEval.admitted) {
          skippedUnadmitted.push({ path: normPath, fingerprintId, reason: staticEval.reason });
          return;
        }
        admissionSource = 'static-facts';
      }
    }

    const record = {
      allowed: true,
      alreadyAdmitted: true,
      path: normPath,
      canonicalPath: rawPath,
      sizeBytes: stats.sizeBytes,
      mtimeMs: stats.mtimeMs,
      durationSeconds,
      fingerprintId,
      source: admissionSource
    };
    admissionsByPath[normPath] = record;
    entriesByPath[normPath] = record;
  }

  for (const { keyId, entry } of factsEntries) processCandidate(entry, keyId);
  for (const { rec } of provisional.list) processCandidate(rec, rec.fingerprintId || null);

  return {
    admissionsByPath,
    entriesByPath,
    diagnostics: {
      sourceFiles,
      importedCount: Object.keys(admissionsByPath).length,
      skippedMissingDuration,
      skippedUnadmitted
    }
  };
}
