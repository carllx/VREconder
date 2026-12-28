import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { releaseRollingBackup, auditUncommittedDeleteIntents } from './rolling-backup-gate.mjs';
import { findLatestPlayerLoadEvidence, resolvePlayerLoadEvidencePath } from './player-load-evidence.mjs';

const CLEAN_TX_PHASES = new Set(['CLEANED_UP']);
const MAX_DURATION_DELTA_SEC = 0.1;

function loadLatestPassL2Map(registryPaths) {
  const map = new Map();
  for (const regPath of registryPaths) {
    if (!regPath || !fs.existsSync(regPath)) continue;
    const lines = fs.readFileSync(regPath, 'utf8').split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      const dc = rec?.deviceContext || {};
      if (rec?.probeVerdict === 'PASS_VIDEO' && dc.l1Verdict === 'L1_PASS' && dc.l2Verdict === 'L2_PASS' && dc.seekRecovered === true) {
        map.set(rec.fingerprintId, rec);
      }
    }
  }
  return map;
}

export function inspectTransactionState({ txJournalPath, deletionLogPath }) {
  let openTransactionCount = 0;
  let hasRecoveryAnomaly = false;
  const details = [];

  if (!txJournalPath || !fs.existsSync(txJournalPath)) {
    return { openTransactionCount: 1, hasRecoveryAnomaly: true, details: ['TX_JOURNAL_MISSING'] };
  }
  try {
    const tx = JSON.parse(fs.readFileSync(txJournalPath, 'utf8'));
    if (!CLEAN_TX_PHASES.has(String(tx?.phase || ''))) {
      openTransactionCount += 1;
      hasRecoveryAnomaly = true;
      details.push(`TX_PHASE_NOT_CLEAN:${tx?.phase || 'UNKNOWN'}`);
    }
  } catch {
    return { openTransactionCount: 1, hasRecoveryAnomaly: true, details: ['TX_JOURNAL_INVALID_JSON'] };
  }

  const intentAudit = auditUncommittedDeleteIntents(deletionLogPath);
  if (intentAudit.uncommittedCount > 0) {
    openTransactionCount += intentAudit.uncommittedCount;
    hasRecoveryAnomaly = true;
    details.push(`UNCOMMITTED_DELETE_INTENTS:${intentAudit.uncommittedCount}`);
  }

  return { openTransactionCount, hasRecoveryAnomaly, details };
}

export function inspectHistoryAndPrefsIntegrity(dataDir) {
  if (!dataDir || !fs.existsSync(dataDir)) return { verified: false, reason: 'DATA_DIR_MISSING' };
  const profilesPath = path.join(dataDir, 'prototype_video_profiles.json');
  const ledgerPath = path.join(dataDir, 'ledger.journal.ndjson');
  if (!fs.existsSync(ledgerPath)) return { verified: false, reason: 'LEDGER_JOURNAL_MISSING' };
  try {
    const lines = fs.readFileSync(ledgerPath, 'utf8').split(/\r?\n/).filter(Boolean);
    for (const line of lines) JSON.parse(line);
  } catch {
    return { verified: false, reason: 'LEDGER_JOURNAL_CORRUPT' };
  }
  if (fs.existsSync(profilesPath)) {
    try {
      JSON.parse(fs.readFileSync(profilesPath, 'utf8'));
    } catch {
      return { verified: false, reason: 'VIDEO_PROFILES_CORRUPT' };
    }
  }
  return { verified: true, reason: null };
}

function defaultHttpsGet({ host = '127.0.0.1', port = 8443, caPath, reqPath, headers = {} }) {
  const ca = fs.readFileSync(caPath);
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: host, port, path: reqPath, ca, rejectUnauthorized: true, agent: false,
      headers: { ...headers, Connection: 'close' }, timeout: 30000
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => req.destroy(new Error('HTTP_TIMEOUT')));
    req.on('error', reject);
    req.end();
  });
}

/**
 * Evaluates (and optionally executes) rolling backup release for manifest entries
 * using strictly REAL evidence. Never substitutes HTTP 206, READY_DIRECT, or hardcoded booleans.
 */
export async function runRollingBackupReleasePlan(config = {}, deps = {}) {
  const {
    backupRoot,
    manifestPath,
    txJournalPath,
    dataDir,
    mediaRoot,
    registryPaths = [],
    playerLoadEvidencePath = resolvePlayerLoadEvidencePath(dataDir),
    deletionLogPath,
    caPath,
    host = '127.0.0.1',
    port = 8443,
    filterNewFps = null,
    dryRun = true,
    maxEvidenceAgeMs,
    nowMs
  } = config;

  const fetchAdmission = deps.fetchAdmission || (async relPath => {
    const r = await defaultHttpsGet({ host, port, caPath, reqPath: `/api/playback-admission?path=${encodeURIComponent(relPath)}` });
    if (r.status !== 200) return { allowed: false, classification: `HTTP_${r.status}` };
    return JSON.parse(r.body);
  });
  const fetchRangeStatus = deps.fetchRangeStatus || (async relPath => {
    const r = await defaultHttpsGet({ host, port, caPath, reqPath: `/video?path=${encodeURIComponent(relPath)}`, headers: { Range: 'bytes=0-1023' } });
    return r.status;
  });
  const readPlayerLoadFn = deps.readPlayerLoadEvidence || (fp =>
    findLatestPlayerLoadEvidence(playerLoadEvidencePath, { fingerprintId: fp, maxAgeMs: maxEvidenceAgeMs, nowMs })
  );
  const checkHistoryFn = deps.checkHistoryIntegrity || (() => inspectHistoryAndPrefsIntegrity(dataDir));
  const checkTxFn = deps.checkTxState || (() => inspectTransactionState({ txJournalPath, deletionLogPath }));
  const verifyLosslessFn = deps.verifyLosslessEntry || (entry => {
    const hasPackets = Number(entry.videoPackets) > 0 && Number(entry.audioPackets) > 0;
    const hasDurationDelta = Number.isFinite(entry.durationDeltaSec) && Math.abs(entry.durationDeltaSec) <= MAX_DURATION_DELTA_SEC;
    const hasMetaChapters = entry.metadataAndChaptersVerified === true;
    const requiresReencoding = entry.requiresReencoding === false ? false : null;
    return {
      requiresReencoding: entry.group === '10bit' || entry.group === '8bit' ? (entry.requiresReencoding ?? false) : requiresReencoding,
      packetsVerified: hasPackets,
      durationVerified: hasDurationDelta,
      metadataAndChaptersVerified: hasMetaChapters
    };
  });

  if (!manifestPath || !fs.existsSync(manifestPath)) {
    throw new Error(`MANIFEST_NOT_FOUND:${manifestPath}`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const byOrig = new Map();
  for (const e of manifest.entries || []) {
    if (e.status === 'SWAPPED_OK') byOrig.set(e.origFp, e);
  }
  let targets = [...byOrig.values()];
  if (filterNewFps) {
    const set = filterNewFps instanceof Set ? filterNewFps : new Set(filterNewFps);
    targets = targets.filter(e => set.has(e.newFp));
  }

  const passMap = loadLatestPassL2Map(registryPaths.length > 0 ? registryPaths : [path.join(dataDir, 'media_health_registry.jsonl')]);
  const txState = checkTxFn();
  const historyState = checkHistoryFn();

  let eligibleCount = 0;
  let retainedCount = 0;
  let deletedCount = 0;
  let candidateBytes = 0;
  let freedBytes = 0;
  const retainReasonCounts = {};
  const results = [];

  for (const entry of targets) {
    if (!fs.existsSync(entry.backupPath)) continue;
    const relPath = path.relative(path.resolve(mediaRoot), path.resolve(entry.origPath)).replace(/\\/g, '/');

    let httpRangeStatus = null;
    let admission = { allowed: false, classification: 'UNAVAILABLE' };
    try { httpRangeStatus = await fetchRangeStatus(relPath); } catch { httpRangeStatus = 0; }
    try { admission = await fetchAdmission(relPath); } catch { admission = { allowed: false, classification: 'ERROR' }; }

    const playerLoadEvidence = readPlayerLoadFn(entry.newFp) || null;
    const lossless = await verifyLosslessFn(entry);
    const playbackEvidence = passMap.get(entry.newFp) || null;

    const releaseReq = {
      backupRoot,
      backupPath: entry.backupPath,
      retainedPath: entry.origPath,
      manifestPath,
      forbiddenRoots: [mediaRoot],
      expectedOrigFp: entry.origFp,
      expectedNewFp: entry.newFp,
      requireThreeFactProof: true,
      nowMs,
      maxEvidenceAgeMs,
      playbackEvidence,
      runtimeChecks: {
        httpRangeStatus,
        admissionVerified: admission?.allowed === true,
        admissionClassification: admission?.classification || null,
        playerLoadEvidence,
        playerLoadedFingerprintId: playerLoadEvidence?.fingerprintId || null,
        requiresReencoding: lossless.requiresReencoding,
        packetsVerified: lossless.packetsVerified === true,
        durationVerified: lossless.durationVerified === true,
        metadataAndChaptersVerified: lossless.metadataAndChaptersVerified === true,
        historyAndPrefsVerified: historyState.verified === true,
        openTransactionCount: txState.openTransactionCount,
        hasRecoveryAnomaly: txState.hasRecoveryAnomaly
      }
    };

    const res = releaseRollingBackup(releaseReq, { dryRun, deletionLogPath });
    if (res.evaluation.eligible) {
      eligibleCount++;
      candidateBytes += res.candidateBytes;
    } else {
      retainedCount++;
      for (const reason of res.evaluation.reasons) {
        retainReasonCounts[reason] = (retainReasonCounts[reason] || 0) + 1;
      }
    }
    if (res.deleted) {
      deletedCount++;
      freedBytes += res.freedBytes;
    }
    results.push({
      origFp: entry.origFp,
      newFp: entry.newFp,
      eligible: res.evaluation.eligible,
      deleted: res.deleted,
      reasons: res.evaluation.reasons
    });
  }

  return {
    dryRun,
    txState,
    historyState,
    inspected: results.length,
    eligibleCount,
    retainedCount,
    deletedCount,
    candidateGiB: +(candidateBytes / 1024 ** 3).toFixed(2),
    freedGiB: +(freedBytes / 1024 ** 3).toFixed(2),
    retainReasonCounts,
    results
  };
}
