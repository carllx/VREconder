import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { getMediaFingerprint } from '../src/normalization/fingerprint.mjs';
import { inspectMoovPlacement } from '../src/normalization/ffprobe-facts.mjs';
import { findRepairCandidate } from '../src/normalization/repair-rules.mjs';
import { DeviceProbeCache, hydrateDeviceProbeCacheFromRegistry } from '../src/preflight/device-probe-cache.mjs';

const PRIORITY_FP = '5127977c776f2558'; // Agatha Vega - Best Massage Ever - (HEVC).mp4
const EXCLUDED_UNCERTIFIED_8BIT = new Set(['b4cbd38c6de38555', 'e42f25c5e4f3be2c', 'fc91d7164a95ba6e']);
const MAX_BATCH_BYTES = 100 * 1024 ** 3; // 100 GiB cap per rolling batch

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

const args = parseArgs(process.argv.slice(2));
const mediaRoot = path.resolve(String(args['media-root'] || 'G:\\Media\\VR\\Render'));
const dataDir = path.resolve(String(args['data-dir'] || 'E:\\PROJECTS\\VREconder\\prototype\\lan_secure_origin'));
const backupRoot = path.resolve(String(args['backup-root'] || 'E:\\PROJECTS\\VREconder_backups\\rolling_batch_1'));
const tempDir = path.resolve(String(args['temp-dir'] || 'G:\\_vreconder_rolling_tmp'));
const batchLimitGiB = Math.min(100, Number(args['max-gib'] || 100));
const batchMaxBytes = batchLimitGiB * 1024 ** 3;
const mode = String(args.mode || 'batch1'); // batch1 = priority + 48 8-bit; 10bit = remaining 10-bit
const dryRun = Boolean(args['dry-run']);

const factsCachePath = path.join(dataDir, 'media_health_facts_cache.json');
const prodRegPath = path.join(dataDir, 'media_health_registry.jsonl');
const prodCachePath = path.join(dataDir, 'device_probe_cache.json');
const factsRaw = JSON.parse(fs.readFileSync(factsCachePath, 'utf8'));
const entries = factsRaw.entries || factsRaw;

// Build live disk fingerprint map (NO full-library ffprobe!)
const liveByFp = new Map();
for (const name of fs.readdirSync(mediaRoot)) {
  if (!name.toLowerCase().endsWith('.mp4')) continue;
  const full = path.join(mediaRoot, name);
  const st = fs.statSync(full);
  const fp = getMediaFingerprint(full);
  if (fp) liveByFp.set(fp.fingerprintId, { fp: fp.fingerprintId, full, size: st.size });
}

// Build strict deduplicated candidate list via findRepairCandidate SSOT
const selected = [];
const seen = new Set();
const addIfValid = (fpId, facts, bitDepthGroup) => {
  if (seen.has(fpId) || EXCLUDED_UNCERTIFIED_8BIT.has(fpId)) return false;
  const live = liveByFp.get(fpId);
  if (!live) return false;
  if (!facts || !facts.video || facts.video.codecTag !== 'hev1') return false;
  if (facts.videoCount !== 1 || facts.audioCount !== 1 || (facts.chapterCount || 0) !== 0 || (facts.otherStreams || []).length !== 0) return false;
  if (facts.moovLocation !== 'moov_first') return false;
  const rule = findRepairCandidate(facts, '.mp4');
  if (!rule) return false;
  seen.add(fpId);
  selected.push({ fp: fpId, full: live.full, size: live.size, group: bitDepthGroup, ruleId: rule.ruleId });
  return true;
};

// 1. Priority file FIRST (if still hev1 on disk)
if (entries[PRIORITY_FP]) {
  addIfValid(PRIORITY_FP, entries[PRIORITY_FP].facts || entries[PRIORITY_FP], 'priority-10bit');
}

// 2. Certified 8-bit group (for batch1)
if (mode === 'batch1' || mode === 'all') {
  for (const [fpId, v] of Object.entries(entries)) {
    const f = v.facts || v;
    if (f?.video?.bitDepth === 8 && f?.video?.profile === 'Main') addIfValid(fpId, f, '8bit');
  }
}

// 3. Remaining authorized 10-bit group (never duplicates PRIORITY_FP)
if (mode === '10bit' || mode === 'all') {
  for (const [fpId, v] of Object.entries(entries)) {
    const f = v.facts || v;
    if (f?.video?.bitDepth === 10 && f?.video?.profile === 'Main 10') addIfValid(fpId, f, '10bit');
  }
}

// Cap rolling batch strictly at <= 100 GiB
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
    mode,
    totalEligible: selected.length,
    batchCount: batch.length,
    batchGiB: +(batchBytes / 1024 ** 3).toFixed(2),
    firstItem: batch[0] ? { fp: batch[0].fp, group: batch[0].group, gib: +(batch[0].size / 1024 ** 3).toFixed(2) } : null,
    groups: batch.reduce((acc, x) => { acc[x.group] = (acc[x.group] || 0) + 1; return acc; }, {})
  }, null, 2));
  process.exit(0);
}

fs.mkdirSync(backupRoot, { recursive: true });
fs.mkdirSync(tempDir, { recursive: true });
const manifestPath = path.join(backupRoot, 'backup_manifest.json');
const progressPath = path.join(backupRoot, 'rolling_progress.json');
const manifest = fs.existsSync(manifestPath)
  ? JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  : { createdAt: new Date().toISOString(), mode, backupDir: backupRoot, entries: [] };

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
    '-show_entries', 'format=duration,size',
    '-show_entries', 'chapter=id',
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

function writeAtomic(p, obj) {
  const t = `${p}.tmp`;
  fs.writeFileSync(t, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(t, p);
}

const startedAt = Date.now();
let okCount = 0, failCount = 0, processedBytes = 0;

for (let i = 0; i < batch.length; i++) {
  const it = batch[i];
  const origFp = it.fp;
  const origPath = it.full;
  const t0 = Date.now();
  const bakPath = path.join(backupRoot, `${origFp}.mp4`);
  const tmpOut = path.join(tempDir, `${origFp}.partial.mp4`);

  const preFp = getMediaFingerprint(origPath);
  if (!preFp || preFp.fingerprintId !== origFp) {
    failCount++;
    console.log(`[${i + 1}/${batch.length}] SKIP_FP_DRIFT ${origFp}`);
    continue;
  }

  const origP = probePackets(origPath);
  if (origP.vCnt !== 1 || origP.aCnt !== 1 || origP.othCnt !== 0 || origP.chCnt !== 0 || origP.tag !== 'hev1') {
    failCount++;
    console.log(`[${i + 1}/${batch.length}] SKIP_TOPOLOGY ${origFp}`);
    continue;
  }

  // Backup + SHA-256 (abort entire run on backup error!)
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
  writeAtomic(manifestPath, manifest);

  const oldOnG = `${origPath}.vreconder_roll_old`;
  let swapped = false;
  try {
    fs.renameSync(origPath, oldOnG);
    fs.renameSync(tmpOut, origPath);
    swapped = true;
    const postFp = getMediaFingerprint(origPath);
    if (!postFp || fs.statSync(origPath).size !== outP.size) throw new Error('Post-swap check failed');
    fs.unlinkSync(oldOnG);
    entry.status = 'SWAPPED_OK';
    entry.newFp = postFp.fingerprintId;
    writeAtomic(manifestPath, manifest);

    const rec = {
      fingerprintId: postFp.fingerprintId,
      replacesFingerprintId: origFp,
      backupPath: bakPath,
      backupSha256: bak.sha256,
      filePath: origPath,
      probeVerdict: 'PENDING_DEVICE_VERIFY',
      finalHealthState: 'NORMALIZED_AWAITING_DEVICE_VERIFY',
      group: it.group,
      timestamp: new Date().toISOString(),
      source: `rolling_${mode}_lossless_remux`
    };
    const cur = fs.readFileSync(prodRegPath, 'utf8');
    fs.writeFileSync(prodRegPath, cur + (cur.endsWith('\n') ? '' : '\n') + JSON.stringify(rec) + '\n', 'utf8');
    okCount++;
    processedBytes += origP.size;
    console.log(`[${i + 1}/${batch.length}] OK ${it.group} ${origFp}->${postFp.fingerprintId} +${outP.size - origP.size}B ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  } catch (err) {
    if (swapped && fs.existsSync(origPath)) fs.unlinkSync(origPath);
    if (fs.existsSync(oldOnG)) fs.renameSync(oldOnG, origPath);
    entry.status = 'ROLLED_BACK';
    entry.error = err.message;
    writeAtomic(manifestPath, manifest);
    throw err;
  }

  const elapsedSec = (Date.now() - startedAt) / 1000;
  const remBytes = Math.max(0, batchBytes - processedBytes);
  const etaMin = processedBytes > 0 ? +((remBytes * (elapsedSec / processedBytes)) / 60).toFixed(1) : null;
  writeAtomic(progressPath, {
    mode, okCount, failCount, total: batch.length,
    processedGiB: +(processedBytes / 1024 ** 3).toFixed(2),
    batchGiB: +(batchBytes / 1024 ** 3).toFixed(2),
    elapsedMin: +(elapsedSec / 60).toFixed(1),
    etaMin,
    updatedAt: new Date().toISOString()
  });
}

hydrateDeviceProbeCacheFromRegistry({ probeCache: new DeviceProbeCache(prodCachePath), baseDir: dataDir, clientFamily: 'safari-ios' });
try { fs.rmdirSync(tempDir); } catch {}
console.log('ROLLING_BATCH_COMPLETE=' + JSON.stringify({ mode, okCount, failCount, total: batch.length, processedGiB: +(processedBytes / 1024 ** 3).toFixed(2), backupRoot }));
