import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getMediaFingerprint } from '../src/normalization/fingerprint.mjs';
import { inspectMoovPlacement } from '../src/normalization/ffprobe-facts.mjs';
import { findRepairCandidate } from '../src/normalization/repair-rules.mjs';
import { DeviceProbeCache, hydrateDeviceProbeCacheFromRegistry } from '../src/preflight/device-probe-cache.mjs';

const PRIORITY_FP = '5127977c776f2558';
const EXCLUDED_UNCERTIFIED_8BIT = new Set(['b4cbd38c6de38555', 'e42f25c5e4f3be2c', 'fc91d7164a95ba6e']);
const MAX_BATCH_BYTES = 100 * 1024 ** 3;

export function writeAtomicJson(targetPath, obj) {
  const tmp = `${targetPath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmp, targetPath);
}

/**
 * Append-only strict JSONL writer (O_APPEND + fsync).
 * Never reads-then-rewrites the whole registry, preventing lost concurrent writes & truncation.
 */
export function appendRegistryRecordStrict(registryPath, record) {
  fs.mkdirSync(path.dirname(registryPath), { recursive: true });
  const fd = fs.openSync(registryPath, 'a');
  try {
    fs.writeSync(fd, JSON.stringify(record) + '\n', null, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Two-phase transactional swap with playback-safe commit ordering:
 * - Phase A (reversible): rename orig -> oldOnG, rename tmpOut -> orig, verify size/fp,
 *   append registry record (O_APPEND + fsync), persist manifest SWAPPED_OK.
 *   Any failure in Phase A restores oldOnG -> orig without ever losing the only copy.
 * - Phase B (post-commit cleanup): unlink oldOnG ONLY after Phase A commits.
 *   If unlink fails, keep committed new file and report cleanupWarning (never roll back!).
 */
export function commitVerifiedSwapWithAppendOnlyRegistry({
  origPath,
  tmpOut,
  expectedOutBytes,
  registryPath,
  manifestPath,
  manifest,
  entry,
  registryRecord,
  appendRegistryFn = appendRegistryRecordStrict,
  writeManifestFn = writeAtomicJson,
  unlinkFn = fs.unlinkSync,
  fingerprintFn = getMediaFingerprint
}) {
  const oldOnG = `${origPath}.vreconder_roll_old`;
  let movedOrig = false;
  let movedNew = false;
  let committed = false;

  try {
    fs.renameSync(origPath, oldOnG);
    movedOrig = true;

    fs.renameSync(tmpOut, origPath);
    movedNew = true;

    const postFp = fingerprintFn(origPath);
    if (!postFp || fs.statSync(origPath).size !== expectedOutBytes) {
      throw new Error('POST_SWAP_SANITY_CHECK_FAILED');
    }

    const fullRec = { ...registryRecord, fingerprintId: postFp.fingerprintId };
    appendRegistryFn(registryPath, fullRec);

    entry.status = 'SWAPPED_OK';
    entry.newFp = postFp.fingerprintId;
    entry.committedAt = new Date().toISOString();
    writeManifestFn(manifestPath, manifest);
    committed = true;
  } catch (err) {
    // Only roll back BEFORE commit, and ONLY if oldOnG actually exists so we never delete the sole copy!
    if (!committed) {
      if (movedNew && movedOrig && fs.existsSync(oldOnG)) {
        if (fs.existsSync(origPath)) fs.unlinkSync(origPath);
        fs.renameSync(oldOnG, origPath);
      } else if (movedOrig && !movedNew && fs.existsSync(oldOnG) && !fs.existsSync(origPath)) {
        fs.renameSync(oldOnG, origPath);
      }
      entry.status = 'ROLLED_BACK';
      entry.error = err.message;
      try { writeManifestFn(manifestPath, manifest); } catch {}
    }
    throw err;
  }

  // Phase B: post-commit cleanup — NEVER roll back or delete origPath if unlink fails
  let cleanupWarning = null;
  if (fs.existsSync(oldOnG)) {
    try {
      unlinkFn(oldOnG);
    } catch (err) {
      cleanupWarning = err.message;
    }
  }
  return { newFp: entry.newFp, committed: true, cleanupWarning };
}

export function shouldYieldForPlayback({ liveClientLogPath, maxActiveAgeMs = 15000, pauseFlagPath } = {}) {
  if (pauseFlagPath && fs.existsSync(pauseFlagPath)) {
    return { yield: true, reason: 'PAUSE_FLAG_PRESENT' };
  }
  if (liveClientLogPath && fs.existsSync(liveClientLogPath)) {
    const ageMs = Date.now() - fs.statSync(liveClientLogPath).mtimeMs;
    if (ageMs >= 0 && ageMs <= maxActiveAgeMs) {
      return { yield: true, reason: `ACTIVE_PLAYBACK_RECENT_${Math.round(ageMs / 1000)}S` };
    }
  }
  return { yield: false, reason: null };
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) out[a.slice(2)] = argv[++i];
    else out[a.slice(2)] = true;
  }
  return out;
}

const sha256File = (p) => new Promise((res, rej) => {
  const h = crypto.createHash('sha256');
  fs.createReadStream(p, { highWaterMark: 1024 * 1024 }).on('data', c => h.update(c)).on('end', () => res(h.digest('hex'))).on('error', rej);
});

const copyAndVerify = (src, dst) => new Promise((res, rej) => {
  const sh = crypto.createHash('sha256');
  const sz = fs.statSync(src).size;
  const rs = fs.createReadStream(src, { highWaterMark: 1024 * 1024 });
  const ws = fs.createWriteStream(dst);
  rs.on('data', c => sh.update(c));
  rs.on('error', rej);
  ws.on('error', rej);
  ws.on('finish', async () => {
    try {
      const exp = sh.digest('hex');
      if (fs.statSync(dst).size !== sz) throw new Error('Backup size mismatch');
      const act = await sha256File(dst);
      if (act !== exp) throw new Error('Backup SHA-256 mismatch');
      res({ sha256: act, bytes: sz });
    } catch (e) { rej(e); }
  });
  rs.pipe(ws);
});

function probePackets(filePath) {
  const raw = execFileSync('ffprobe', [
    '-v', 'error', '-count_packets',
    '-show_entries', 'stream=codec_type,codec_tag_string,nb_read_packets',
    '-show_entries', 'format=duration,size', '-show_entries', 'chapter=id',
    '-of', 'json', filePath
  ], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  const j = JSON.parse(raw);
  const vs = (j.streams || []).filter(s => s.codec_type === 'video');
  const as = (j.streams || []).filter(s => s.codec_type === 'audio');
  const oth = (j.streams || []).filter(s => s.codec_type !== 'video' && s.codec_type !== 'audio');
  return {
    vCnt: vs.length, aCnt: as.length, othCnt: oth.length, chCnt: (j.chapters || []).length,
    tag: vs[0]?.codec_tag_string || '', vPkt: Number(vs[0]?.nb_read_packets || 0), aPkt: Number(as[0]?.nb_read_packets || 0),
    dur: Number(j.format?.duration || 0), size: Number(j.format?.size || 0)
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const mediaRoot = path.resolve(String(args['media-root'] || 'G:\\Media\\VR\\Render'));
  const dataDir = path.resolve(String(args['data-dir'] || 'E:\\PROJECTS\\VREconder\\prototype\\lan_secure_origin'));
  const backupRoot = path.resolve(String(args['backup-root'] || 'E:\\PROJECTS\\VREconder_backups\\rolling_batch_1'));
  const tempDir = path.resolve(String(args['temp-dir'] || 'G:\\_vreconder_rolling_tmp'));
  const batchMaxBytes = Math.min(100, Number(args['max-gib'] || 100)) * 1024 ** 3;
  const mode = String(args.mode || 'batch1');
  const dryRun = Boolean(args['dry-run']);
  const pauseFlagPath = path.join(backupRoot, 'PAUSE_ROLLING');
  const liveClientLogPath = path.join(dataDir, 'live_client.log');

  const factsRaw = JSON.parse(fs.readFileSync(path.join(dataDir, 'media_health_facts_cache.json'), 'utf8'));
  const entries = factsRaw.entries || factsRaw;
  const prodRegPath = path.join(dataDir, 'media_health_registry.jsonl');
  const prodCachePath = path.join(dataDir, 'device_probe_cache.json');
  const manifestPath = path.join(backupRoot, 'backup_manifest.json');
  const progressPath = path.join(backupRoot, 'rolling_progress.json');
  const manifest = fs.existsSync(manifestPath)
    ? JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    : { createdAt: new Date().toISOString(), mode, backupDir: backupRoot, entries: [] };
  const alreadyDone = new Set(manifest.entries.filter(e => e.status === 'SWAPPED_OK').map(e => e.origFp));

  const liveByFp = new Map();
  for (const name of fs.readdirSync(mediaRoot)) {
    if (!name.toLowerCase().endsWith('.mp4')) continue;
    const full = path.join(mediaRoot, name);
    const fp = getMediaFingerprint(full);
    if (fp) liveByFp.set(fp.fingerprintId, { fp: fp.fingerprintId, full, size: fs.statSync(full).size });
  }

  const selected = [];
  const seen = new Set();
  const addIfValid = (fpId, facts, group) => {
    if (seen.has(fpId) || alreadyDone.has(fpId) || EXCLUDED_UNCERTIFIED_8BIT.has(fpId)) return;
    const live = liveByFp.get(fpId);
    if (!live || !facts?.video || facts.video.codecTag !== 'hev1') return;
    if (facts.videoCount !== 1 || facts.audioCount !== 1 || (facts.chapterCount || 0) !== 0 || (facts.otherStreams || []).length !== 0) return;
    if (facts.moovLocation !== 'moov_first') return;
    const rule = findRepairCandidate(facts, '.mp4');
    if (!rule) return;
    seen.add(fpId);
    selected.push({ fp: fpId, full: live.full, size: live.size, group, ruleId: rule.ruleId });
  };

  if (entries[PRIORITY_FP]) addIfValid(PRIORITY_FP, entries[PRIORITY_FP].facts || entries[PRIORITY_FP], 'priority-10bit');
  if (mode === 'batch1' || mode === 'all') {
    for (const [fpId, v] of Object.entries(entries)) {
      const f = v.facts || v;
      if (f?.video?.bitDepth === 8 && f?.video?.profile === 'Main') addIfValid(fpId, f, '8bit');
    }
  }
  if (mode === '10bit' || mode === 'all') {
    for (const [fpId, v] of Object.entries(entries)) {
      const f = v.facts || v;
      if (f?.video?.bitDepth === 10 && f?.video?.profile === 'Main 10') addIfValid(fpId, f, '10bit');
    }
  }

  const batch = [];
  let batchBytes = 0;
  for (const item of selected) {
    if (item.fp !== PRIORITY_FP && batchBytes + item.size > batchMaxBytes) continue;
    if (batchBytes + item.size > MAX_BATCH_BYTES) break;
    batch.push(item);
    batchBytes += item.size;
  }

  if (dryRun) {
    console.log('ROLLING_DRY_RUN=' + JSON.stringify({
      mode, alreadyDoneCount: alreadyDone.size, remainingEligible: selected.length,
      batchCount: batch.length, batchGiB: +(batchBytes / 1024 ** 3).toFixed(2),
      firstItem: batch[0] ? { fp: batch[0].fp, group: batch[0].group, gib: +(batch[0].size / 1024 ** 3).toFixed(2) } : null
    }, null, 2));
    return;
  }

  fs.mkdirSync(backupRoot, { recursive: true });
  fs.mkdirSync(tempDir, { recursive: true });
  let okCount = 0, failCount = 0, processedBytes = 0;
  const startedAt = Date.now();

  for (let i = 0; i < batch.length; i++) {
    const y = shouldYieldForPlayback({ liveClientLogPath, pauseFlagPath });
    if (y.yield) {
      console.log(`[YIELD] Stopping cleanly before item ${i + 1}/${batch.length}: ${y.reason}`);
      break;
    }

    const it = batch[i];
    const origFp = it.fp;
    const origPath = it.full;
    const bakPath = path.join(backupRoot, `${origFp}.mp4`);
    const tmpOut = path.join(tempDir, `${origFp}.partial.mp4`);
    const preFp = getMediaFingerprint(origPath);
    if (!preFp || preFp.fingerprintId !== origFp) { failCount++; continue; }

    const origP = probePackets(origPath);
    if (origP.vCnt !== 1 || origP.aCnt !== 1 || origP.othCnt !== 0 || origP.chCnt !== 0 || origP.tag !== 'hev1') { failCount++; continue; }

    const bak = await copyAndVerify(origPath, bakPath);
    if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut);
    execFileSync('ffmpeg', [
      '-nostdin', '-hide_banner', '-loglevel', 'error', '-y',
      '-i', origPath, '-map', '0', '-c', 'copy', '-tag:v', 'hvc1', '-movflags', '+faststart', '-f', 'mp4', tmpOut
    ], { stdio: 'inherit' });

    const outP = probePackets(tmpOut);
    const moov = await inspectMoovPlacement(tmpOut);
    const moovLoc = typeof moov === 'string' ? moov : (moov?.location || moov?.moovLocation || '');
    if (outP.vCnt !== 1 || outP.aCnt !== 1 || outP.othCnt !== 0 || outP.chCnt !== origP.chCnt ||
        outP.tag !== 'hvc1' || moovLoc !== 'moov_first' || outP.vPkt !== origP.vPkt || outP.aPkt !== origP.aPkt ||
        Math.abs(outP.dur - origP.dur) > 0.05) {
      fs.unlinkSync(tmpOut);
      throw new Error(`VERIFY_FAILED_ABORTING on ${origFp}`);
    }

    const entry = {
      origFp, origPath, backupPath: bakPath, backupBytes: bak.bytes, backupSha256: bak.sha256,
      deltaBytes: outP.size - origP.size, videoPackets: outP.vPkt, audioPackets: outP.aPkt,
      moovLocation: moovLoc, group: it.group, status: 'READY_TO_SWAP', timestamp: new Date().toISOString()
    };
    manifest.entries.push(entry);
    writeAtomicJson(manifestPath, manifest);

    const swapRes = commitVerifiedSwapWithAppendOnlyRegistry({
      origPath, tmpOut, expectedOutBytes: outP.size,
      registryPath: prodRegPath, manifestPath, manifest, entry,
      registryRecord: {
        replacesFingerprintId: origFp, backupPath: bakPath, backupSha256: bak.sha256,
        filePath: origPath, probeVerdict: 'PENDING_DEVICE_VERIFY',
        finalHealthState: 'NORMALIZED_AWAITING_DEVICE_VERIFY',
        group: it.group, timestamp: new Date().toISOString(), source: `rolling_${mode}_lossless_remux`
      }
    });
    okCount++;
    processedBytes += origP.size;
    console.log(`[${i + 1}/${batch.length}] OK ${origFp}->${swapRes.newFp}${swapRes.cleanupWarning ? ' (old-cleanup-warn)' : ''}`);
    writeAtomicJson(progressPath, {
      mode, okCount, failCount, total: batch.length,
      processedGiB: +(processedBytes / 1024 ** 3).toFixed(2),
      batchGiB: +(batchBytes / 1024 ** 3).toFixed(2),
      elapsedMin: +((Date.now() - startedAt) / 60000).toFixed(1),
      updatedAt: new Date().toISOString()
    });
  }

  hydrateDeviceProbeCacheFromRegistry({ probeCache: new DeviceProbeCache(prodCachePath), baseDir: dataDir, clientFamily: 'safari-ios' });
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  main().catch((err) => { console.error(err); process.exit(1); });
}
