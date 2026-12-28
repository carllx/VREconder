import fs from 'node:fs';
import path from 'node:path';
import { getMediaFingerprint } from './fingerprint.mjs';

export const PLAYER_LOAD_EVIDENCE_FILENAME = 'player_load_evidence.jsonl';

/**
 * Strictly allowlisted event & source for formal VR player rendering proof.
 * Compat-preflight batch probes, HTTP 206 checks, and admission queries are rejected.
 */
export const TRUSTED_PLAYER_LOAD_EVENT = 'PLAYER_FRAME_RENDERED';
export const TRUSTED_PLAYER_LOAD_SOURCE = 'vr-player-telemetry-sync';
export const VALID_PLAYER_LOAD_EVENTS = new Set([TRUSTED_PLAYER_LOAD_EVENT]);
export const TRUSTED_PLAYER_LOAD_SOURCES = new Set([TRUSTED_PLAYER_LOAD_SOURCE]);

/**
 * Validates that a player-load evidence record came from real formal VR player
 * telemetry_sync with positive frame cadence — never from bare event/source strings.
 */
export function isTrustedFormalPlayerLoadEvidence(rec, expectedFingerprintId = null) {
  if (!rec || typeof rec !== 'object') return false;
  const fp = String(rec.fingerprintId || '').trim().toLowerCase();
  if (!/^[0-9a-f]{16}$/.test(fp)) return false;
  if (expectedFingerprintId && fp !== String(expectedFingerprintId).trim().toLowerCase()) return false;
  if (String(rec.event || '').trim() !== TRUSTED_PLAYER_LOAD_EVENT) return false;
  if (String(rec.source || '').trim() !== TRUSTED_PLAYER_LOAD_SOURCE) return false;
  const meta = rec.clientMeta;
  if (!meta || typeof meta !== 'object') return false;
  if (meta.telemetryType !== 'telemetry_sync') return false;
  if (meta.pipeline !== 'vr-player-webgl') return false;
  const rvfc = Number(meta.rvfcPerSec || 0);
  const vidUp = Number(meta.videoUploadsPerSec || 0);
  if (!(rvfc > 0 || vidUp > 0)) return false;
  return true;
}

export function resolvePlayerLoadEvidencePath(dataDir) {
  return path.join(path.resolve(dataDir), PLAYER_LOAD_EVIDENCE_FILENAME);
}

/**
 * Appends a single trusted formal VR player-load evidence record using fsync.
 * Rejects compat-preflight probes, HTTP 206, admission checks, or records lacking real telemetry proof.
 */
export function appendPlayerLoadEvidence(dataDir, entry = {}) {
  const fingerprintId = String(entry.fingerprintId || '').trim();
  const relPath = String(entry.relPath || '').trim();
  const event = String(entry.event || '').trim();
  const source = String(entry.source || '').trim();
  const timestamp = entry.timestamp || new Date().toISOString();

  if (!/^[0-9a-f]{16}$/i.test(fingerprintId)) {
    throw new Error('PLAYER_LOAD_INVALID_FINGERPRINT');
  }
  if (!relPath) {
    throw new Error('PLAYER_LOAD_MISSING_REL_PATH');
  }
  if (!VALID_PLAYER_LOAD_EVENTS.has(event)) {
    throw new Error(`PLAYER_LOAD_INVALID_EVENT:${event}`);
  }
  if (!TRUSTED_PLAYER_LOAD_SOURCES.has(source)) {
    throw new Error(`PLAYER_LOAD_FORBIDDEN_SOURCE:${source || 'EMPTY'}`);
  }
  if (!Number.isFinite(Date.parse(timestamp))) {
    throw new Error('PLAYER_LOAD_INVALID_TIMESTAMP');
  }

  const record = {
    fingerprintId: fingerprintId.toLowerCase(),
    relPath: relPath.replace(/\\/g, '/'),
    event,
    source,
    timestamp,
    clientMeta: entry.clientMeta && typeof entry.clientMeta === 'object' ? entry.clientMeta : null
  };

  if (!isTrustedFormalPlayerLoadEvidence(record)) {
    throw new Error('PLAYER_LOAD_MISSING_TELEMETRY_PROOF');
  }

  const logPath = resolvePlayerLoadEvidencePath(dataDir);
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const fd = fs.openSync(logPath, 'a');
  try {
    fs.writeSync(fd, JSON.stringify(record) + '\n', null, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return record;
}

/**
 * Finds the most recent valid, fresh formal VR player-load evidence record matching an exact fingerprintId.
 * Never accepts compat-preflight probes, HTTP 206, admission state, or bare strings alone.
 */
export function findLatestPlayerLoadEvidence(evidencePath, { fingerprintId, maxAgeMs = 30 * 24 * 60 * 60 * 1000, nowMs = Date.now() } = {}) {
  if (!evidencePath || !fs.existsSync(evidencePath)) return null;
  if (!fingerprintId || !/^[0-9a-f]{16}$/i.test(String(fingerprintId))) return null;
  const targetFp = String(fingerprintId).toLowerCase();

  let lines;
  try {
    lines = fs.readFileSync(evidencePath, 'utf8').split(/\r?\n/).filter(Boolean);
  } catch {
    return null;
  }

  for (let i = lines.length - 1; i >= 0; i--) {
    let rec;
    try {
      rec = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (!isTrustedFormalPlayerLoadEvidence(rec, targetFp)) continue;
    const tsMs = Date.parse(rec.timestamp || '');
    if (!Number.isFinite(tsMs)) continue;
    if (nowMs - tsMs > maxAgeMs || tsMs > nowMs + 60_000) continue;
    return rec;
  }
  return null;
}

/**
 * Automatically records real player-load evidence from an incoming VR player
 * telemetry_sync payload when actual decoded frames were presented (rVFC/VidUp > 0).
 * Computes fingerprintId on disk — never trusts a client-supplied fingerprint string.
 */
const lastRecordedByFp = new Map();
const MIN_RECORD_INTERVAL_MS = 60_000;

export function recordPlayerLoadFromTelemetry({ dataDir, mediaRoot, payload, nowMs = Date.now(), fingerprintFn = getMediaFingerprint }) {
  try {
    if (!payload || payload.type !== 'telemetry_sync' || !payload.mediaPath) return null;
    const cad = payload.perf?.cadence || {};
    const rvfc = Number(cad.rvfcPerSec || 0);
    const vidUp = Number(cad.videoUploadsPerSec || 0);
    if (rvfc <= 0 && vidUp <= 0) return null;

    const rawRel = String(payload.mediaPath).replace(/^\/+/, '').replace(/\\/g, '/');
    const resolvedRoot = path.resolve(mediaRoot);
    const resolvedFile = path.resolve(resolvedRoot, rawRel);
    const relCheck = path.relative(resolvedRoot, resolvedFile);
    if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) return null;
    if (!fs.existsSync(resolvedFile)) return null;

    const fp = fingerprintFn(resolvedFile)?.fingerprintId;
    if (!fp) return null;
    const prevAt = lastRecordedByFp.get(fp) || 0;
    if (nowMs - prevAt < MIN_RECORD_INTERVAL_MS) return null;

    const rec = appendPlayerLoadEvidence(dataDir, {
      fingerprintId: fp,
      relPath: relCheck.replace(/\\/g, '/'),
      event: TRUSTED_PLAYER_LOAD_EVENT,
      source: TRUSTED_PLAYER_LOAD_SOURCE,
      timestamp: payload.serverTimestamp || new Date(nowMs).toISOString(),
      clientMeta: {
        telemetryType: 'telemetry_sync',
        pipeline: 'vr-player-webgl',
        windowSeq: typeof payload.perf?.windowSeq === 'number' ? payload.perf.windowSeq : null,
        rvfcPerSec: rvfc,
        videoUploadsPerSec: vidUp,
        clientIp: payload.clientIp || null
      }
    });
    lastRecordedByFp.set(fp, nowMs);
    return rec;
  } catch {
    return null;
  }
}
