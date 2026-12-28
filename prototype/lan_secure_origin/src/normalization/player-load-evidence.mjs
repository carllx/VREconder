import fs from 'node:fs';
import path from 'node:path';
import { getMediaFingerprint } from './fingerprint.mjs';

export const PLAYER_LOAD_EVIDENCE_FILENAME = 'player_load_evidence.jsonl';

/**
 * Only these events prove the video was ACTUALLY loaded by a player/client.
 * HTTP 206 range probes and /api/playback-admission checks are explicitly excluded.
 */
export const VALID_PLAYER_LOAD_EVENTS = new Set([
  'PLAYER_VIDEO_LOADED',
  'PLAYER_FRAME_RENDERED',
  'AUTOMATED_PLAYER_LOAD_VERIFIED'
]);

const FORBIDDEN_PROXY_SOURCES = new Set([
  'HTTP_206_ONLY',
  'HTTP_RANGE_206',
  'ADMISSION_ONLY',
  'ADMISSION_CHECK',
  'EXPECTED_FP_COPY'
]);

export function resolvePlayerLoadEvidencePath(dataDir) {
  return path.join(path.resolve(dataDir), PLAYER_LOAD_EVIDENCE_FILENAME);
}

/**
 * Appends a single player-load evidence record using fsync for crash safety.
 * Rejects proxy sources (HTTP 206 / admission check / copied expected fingerprint).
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
  if (!source || FORBIDDEN_PROXY_SOURCES.has(source.toUpperCase())) {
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
 * Finds the most recent valid, fresh player-load evidence record matching an exact fingerprintId.
 * Never infers load proof from HTTP 206, admission state, or filename alone.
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
    if (!rec || typeof rec !== 'object') continue;
    if (String(rec.fingerprintId || '').toLowerCase() !== targetFp) continue;
    if (!VALID_PLAYER_LOAD_EVENTS.has(String(rec.event || ''))) continue;
    const src = String(rec.source || '').trim().toUpperCase();
    if (!src || FORBIDDEN_PROXY_SOURCES.has(src)) continue;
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
      event: 'PLAYER_FRAME_RENDERED',
      source: 'vr-player-telemetry-sync',
      timestamp: payload.serverTimestamp || new Date(nowMs).toISOString(),
      clientMeta: { rvfcPerSec: rvfc, videoUploadsPerSec: vidUp, clientIp: payload.clientIp || null }
    });
    lastRecordedByFp.set(fp, nowMs);
    return rec;
  } catch {
    return null;
  }
}
