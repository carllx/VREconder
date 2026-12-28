import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getMediaFingerprint } from '../src/normalization/fingerprint.mjs';
import { inspectMoovPlacement } from '../src/normalization/ffprobe-facts.mjs';
import { findRepairCandidate } from '../src/normalization/repair-rules.mjs';
import {
  writeAtomicJson,
  copyBackupNoOverwrite,
  recoverPendingRollingTransaction,
  assertSufficientDiskSpace
} from '../src/normalization/rolling-tx-safety.mjs';
import { commitVerifiedSwapWithAppendOnlyRegistry, shouldYieldForPlayback } from './run-rolling-recovery.mjs';

const EXCLUDED_UNCERTIFIED_8BIT = new Set(['b4cbd38c6de38555', 'e42f25c5e4f3be2c', 'fc91d7164a95ba6e']);
const SUB_BATCH_MAX_BYTES = 100 * 1024 ** 3; // Internal 100 GiB sub-batch ceiling

/**
 * Pure dynamic wave planner: chains multiple <= 100 GiB sub-batches to maximize
 * utilization of available backup disk space while preserving safety reserves.
 */
export function planDynamicWaveSubBatches(candidates, { availBackupBytes, reserveBackupBytes = 20 * 1024 ** 3, subBatchMaxBytes = SUB_BATCH_MAX_BYTES } = {}) {
  const usableBudget = Math.max(0, availBackupBytes - reserveBackupBytes);
  const subBatches = [];
  let current = [];
  let currentBytes = 0;
  let totalPlannedBytes = 0;

  for (const item of candidates) {
    if (item.size > subBatchMaxBytes) continue;
    if (totalPlannedBytes + item.size > usableBudget) break;
    if (current.length > 0 && currentBytes + item.size > subBatchMaxBytes) {
      subBatches.push({ items: current, bytes: currentBytes });
      current = [];
      currentBytes = 0;
    }
    current.push(item);
    currentBytes += item.size;
    totalPlannedBytes += item.size;
  }
  if (current.length > 0) subBatches.push({ items: current, bytes: currentBytes });

  const totalPlannedCount = subBatches.reduce((a, b) => a + b.items.length, 0);
  const deferredCount = candidates.length - totalPlannedCount;
  return { usableBudgetBytes: usableBudget, subBatches, totalPlannedCount, totalPlannedBytes, deferredCount };
}

export function isSystemicRecoveryError(err) {
  const msg = String(err?.message || err || '');
  return /BACKUP_EXISTS_SHA256_MISMATCH|RECOVERY_|INSUFFICIENT_DISK_SPACE|DISK_SPACE_CHECK_UNAVAILABLE|ROLLBACK_IDENTITY_UNKNOWN|POST_COMMIT_CLEANUP_PENDING_STOP|UNRECOVERABLE_TX_STATE|EXISTING_TMP_OUT_REQUIRES_INSPECTION/.test(msg);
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

function getFreeBytes(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const st = fs.statfsSync(dir);
  return Number(st.bavail) * Number(st.bsize);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const mediaRoot = path.resolve(String(args['media-root'] || 'G:\\Media\\VR\\Render'));
  const dataDir = path.resolve(String(args['data-dir'] || 'E:\\PROJECTS\\VREconder\\prototype\\lan_secure_origin'));
  const waveDir = path.resolve(String(args['wave-dir'] || 'E:\\PROJECTS\\VREconder_backups\\rolling_wave_10bit_1'));
  const tempDir = path.resolve(String(args['temp-dir'] || 'G:\\_vreconder_rolling_tmp'));
  const reserveBackupBytes = Math.max(10, Number(args['reserve-e-gib'] || 20)) * 1024 ** 3;
  const reserveTempBytes = Math.max(5, Number(args['reserve-g-gib'] || 15)) * 1024 ** 3;
  const mode = String(args.mode || '10bit'); // 10bit | 8bit | all
  const dryRun = Boolean(args['dry-run']);

  const prodRegPath = path.join(dataDir, 'media_health_registry.jsonl');
  const manifestPath = path.join(waveDir, 'backup_manifest.json');
  const txJournalPath = path.join(waveDir, 'tx_journal.json');
  const progressPath = path.join(waveDir, 'wave_progress.json');
  const quarantinePath = path.join(waveDir, 'quarantined_items.json');
  const pauseFlagPath = path.join(waveDir, 'PAUSE_ROLLING');
  const liveClientLogPath = path.join(dataDir, 'live_client.log');

  if (!dryRun) {
    const recov = recoverPendingRollingTransaction({ txJournalPath, manifestPath, registryPath: prodRegPath });
    if (recov.recovered) console.log('[RECOVERED]', JSON.stringify(recov));
    if (recov.cleanupWarning) throw new Error(`RECOVERY_CLEANUP_PENDING_STOP:${recov.cleanupWarning}`);
  }

  const manifest = fs.existsSync(manifestPath)
    ? JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    : { createdAt: new Date().toISOString(), mode, backupDir: waveDir, entries: [] };
  const quarantined = fs.existsSync(quarantinePath)
    ? JSON.parse(fs.readFileSync(quarantinePath, 'utf8'))
    : [];
  const alreadyDone = new Set(manifest.entries.filter(e => e.status === 'SWAPPED_OK').map(e => e.origFp));
  const alreadyQuar = new Set(quarantined.map(q => q.origFp));

  // Also skip any file already SWAPPED_OK in rolling_batch_1!
  const b1ManifestPath = 'E:\\PROJECTS\\VREconder_backups\\rolling_batch_1\\backup_manifest.json';
  if (fs.existsSync(b1ManifestPath)) {
    for (const e of JSON.parse(fs.readFileSync(b1ManifestPath, 'utf8')).entries || []) {
      if (e.status === 'SWAPPED_OK') alreadyDone.add(e.origFp);
    }
  }

  const factsRaw = JSON.parse(fs.readFileSync(path.join(dataDir, 'media_health_facts_cache.json'), 'utf8'));
  const entries = factsRaw.entries || factsRaw;
  const liveByFp = new Map();
  for (const name of fs.readdirSync(mediaRoot)) {
    if (!name.toLowerCase().endsWith('.mp4')) continue;
    const full = path.join(mediaRoot, name);
    const fp = getMediaFingerprint(full);
    if (fp) liveByFp.set(fp.fingerprintId, { fp: fp.fingerprintId, full, size: fs.statSync(full).size });
  }

  const candidates = [];
  const seen = new Set();
  for (const [fpId, v] of Object.entries(entries)) {
    const f = v.facts || v;
    if (seen.has(fpId) || alreadyDone.has(fpId) || alreadyQuar.has(fpId) || EXCLUDED_UNCERTIFIED_8BIT.has(fpId)) continue;
    const live = liveByFp.get(fpId);
    if (!live || !f?.video || f.video.codecTag !== 'hev1') continue;
    if (mode === '10bit' && (f.video.bitDepth !== 10 || f.video.profile !== 'Main 10')) continue;
    if (mode === '8bit' && (f.video.bitDepth !== 8 || f.video.profile !== 'Main')) continue;
    if (f.videoCount !== 1 || f.audioCount !== 1 || (f.chapterCount || 0) !== 0 || (f.otherStreams || []).length !== 0) continue;
    if (f.moovLocation !== 'moov_first') continue;
    if (!findRepairCandidate(f, '.mp4')) continue;
    seen.add(fpId);
    candidates.push({ fp: fpId, full: live.full, size: live.size, group: f.video.bitDepth === 10 ? '10bit' : '8bit' });
  }
  candidates.sort((a, b) => a.size - b.size); // maximize count verified per wave!

  const availE = getFreeBytes(waveDir);
  const availG = getFreeBytes(tempDir);
  const plan = planDynamicWaveSubBatches(candidates, { availBackupBytes: availE, reserveBackupBytes });

  if (dryRun) {
    console.log('AUTO_WAVE_DRY_RUN=' + JSON.stringify({
      mode,
      freeEGib: +(availE / 1024 ** 3).toFixed(2),
      freeGGib: +(availG / 1024 ** 3).toFixed(2),
      totalCandidates: candidates.length,
      subBatchCount: plan.subBatches.length,
      subBatchDetails: plan.subBatches.map((b, i) => ({ sub: i + 1, count: b.items.length, gib: +(b.bytes / 1024 ** 3).toFixed(2) })),
      totalPlannedCount: plan.totalPlannedCount,
      totalPlannedGiB: +(plan.totalPlannedBytes / 1024 ** 3).toFixed(2),
      deferredToNextWave: plan.deferredCount
    }, null, 2));
    return;
  }

  let okCount = 0, isolatedCount = 0, processedBytes = 0;
  const startedAt = Date.now();
  let stoppedForYield = false;

  for (let sbIdx = 0; sbIdx < plan.subBatches.length && !stoppedForYield; sbIdx++) {
    const sb = plan.subBatches[sbIdx];
    console.log(`[SUB-BATCH ${sbIdx + 1}/${plan.subBatches.length}] count=${sb.items.length} size=${(sb.bytes / 1024 ** 3).toFixed(2)} GiB`);

    for (let i = 0; i < sb.items.length; i++) {
      const y = shouldYieldForPlayback({ liveClientLogPath, pauseFlagPath });
      if (y.yield) {
        console.log(`[YIELD] Pausing cleanly at sub-batch ${sbIdx + 1}, item ${i + 1}: ${y.reason}`);
        stoppedForYield = true;
        break;
      }

      const it = sb.items[i];
      const origFp = it.fp;
      const origPath = it.full;
      const bakPath = path.join(waveDir, `${origFp}.mp4`);
      const tmpOut = path.join(tempDir, `${origFp}.partial.mp4`);

      try {
        const preFp = getMediaFingerprint(origPath);
        if (!preFp || preFp.fingerprintId !== origFp) {
          quarantined.push({ origFp, reason: 'FP_DRIFT_PRE_OP', ts: new Date().toISOString() });
          writeAtomicJson(quarantinePath, quarantined);
          isolatedCount++;
          continue;
        }
        const origP = probePackets(origPath);
        if (origP.vCnt !== 1 || origP.aCnt !== 1 || origP.othCnt !== 0 || origP.chCnt !== 0 || origP.tag !== 'hev1') {
          quarantined.push({ origFp, reason: 'TOPOLOGY_CHANGED', ts: new Date().toISOString() });
          writeAtomicJson(quarantinePath, quarantined);
          isolatedCount++;
          continue;
        }

        assertSufficientDiskSpace(waveDir, origP.size + reserveBackupBytes, 'backupDriveE');
        assertSufficientDiskSpace(tempDir, Math.ceil(origP.size * 1.2) + reserveTempBytes, 'tempDriveG');

        const bak = await copyBackupNoOverwrite(origPath, bakPath);
        if (fs.existsSync(tmpOut)) throw new Error(`EXISTING_TMP_OUT_REQUIRES_INSPECTION:${tmpOut}`);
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
          quarantined.push({ origFp, reason: 'OUTPUT_VERIFY_FAILED', ts: new Date().toISOString() });
          writeAtomicJson(quarantinePath, quarantined);
          isolatedCount++;
          continue;
        }

        const entry = {
          origFp, origPath, backupPath: bakPath, backupBytes: bak.bytes, backupSha256: bak.sha256,
          backupReused: bak.reused, deltaBytes: outP.size - origP.size,
          videoPackets: outP.vPkt, audioPackets: outP.aPkt, moovLocation: moovLoc,
          durationDeltaSec: +(outP.dur - origP.dur).toFixed(6),
          chapterCountBefore: origP.chCnt,
          chapterCountAfter: outP.chCnt,
          metadataAndChaptersVerified: outP.chCnt === origP.chCnt && outP.vCnt === origP.vCnt && outP.aCnt === origP.aCnt && outP.othCnt === origP.othCnt,
          requiresReencoding: false,
          group: it.group, subBatch: sbIdx + 1, status: 'READY_TO_SWAP', timestamp: new Date().toISOString()
        };
        manifest.entries.push(entry);
        writeAtomicJson(manifestPath, manifest);

        const swapRes = commitVerifiedSwapWithAppendOnlyRegistry({
          origPath, tmpOut, expectedOutBytes: outP.size,
          registryPath: prodRegPath, manifestPath, txJournalPath, manifest, entry,
          registryRecord: {
            replacesFingerprintId: origFp, backupPath: bakPath, backupSha256: bak.sha256,
            filePath: origPath, probeVerdict: 'PENDING_DEVICE_VERIFY',
            finalHealthState: 'NORMALIZED_AWAITING_DEVICE_VERIFY',
            group: it.group, timestamp: new Date().toISOString(), source: `auto_wave_${mode}`
          }
        });
        okCount++;
        processedBytes += origP.size;
        console.log(`[SB${sbIdx + 1} ${i + 1}/${sb.items.length}] OK ${origFp}->${swapRes.newFp}`);
        if (swapRes.cleanupWarning) throw new Error(`POST_COMMIT_CLEANUP_PENDING_STOP:${origFp}:${swapRes.cleanupWarning}`);

        writeAtomicJson(progressPath, {
          mode, subBatch: sbIdx + 1, totalSubBatches: plan.subBatches.length,
          okCount, isolatedCount, totalPlanned: plan.totalPlannedCount,
          deferredToNextWave: plan.deferredCount,
          processedGiB: +(processedBytes / 1024 ** 3).toFixed(2),
          plannedGiB: +(plan.totalPlannedBytes / 1024 ** 3).toFixed(2),
          elapsedMin: +((Date.now() - startedAt) / 60000).toFixed(1),
          updatedAt: new Date().toISOString()
        });
      } catch (err) {
        const hasUnknownRollback = manifest.entries.some(e => e.origFp === origFp && e.status === 'ROLLBACK_IDENTITY_UNKNOWN');
        if (isSystemicRecoveryError(err) || hasUnknownRollback) {
          console.error(`[SYSTEMIC STOP] ${err.message}`);
          throw err;
        }
        quarantined.push({ origFp, reason: err.message, ts: new Date().toISOString() });
        writeAtomicJson(quarantinePath, quarantined);
        isolatedCount++;
        console.warn(`[ISOLATED] ${origFp}: ${err.message}`);
      }
    }
  }

  console.log('AUTO_WAVE_COMPLETE=' + JSON.stringify({
    mode, stoppedForYield, okCount, isolatedCount,
    totalPlanned: plan.totalPlannedCount,
    deferredToNextWave: plan.deferredCount,
    processedGiB: +(processedBytes / 1024 ** 3).toFixed(2),
    waveDir
  }));
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isEntrypoint) {
  main().catch((err) => { console.error(err); process.exit(1); });
}
