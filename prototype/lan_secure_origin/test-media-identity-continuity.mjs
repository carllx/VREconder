/**
 * Synthetic Media Identity & Continuity Suite (Worker C)
 *
 * Compares BEFORE (legacy path-keyed obs:/fingerprintId) vs AFTER
 * (src/normalization/content-identity.mjs content-based resolver) across all 9
 * identity/continuity scenarios using isolated temp files only (cleaned up on exit).
 *
 * Respects #18, #30, #34, #35, #36 & CONTEXT.md:
 *   - logicalMediaKey: permanent logical media identity (survives rename/move)
 *   - contentAssetId:  concrete file asset identity (full content SHA-256)
 *   - canonicalPath:   physical file location (mutable)
 *   - fingerprintId:   path+size+mtime compatibility probe fingerprint (fail-closed)
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { getMediaFingerprint, isFingerprintValid } from './src/normalization/fingerprint.mjs';
import {
  createContentIdentityRegistry,
  resolveOrRebindIdentity,
  IDENTITY_RESOLUTION_STATUS,
  PARTIAL_WINDOW_BYTES
} from './src/normalization/content-identity.mjs';
import {
  createWatchHistoryLedger,
  toVerifiedHistoryMap,
  WATCH_EVENT_TYPE
} from './src/telemetry/watch-history-ledger.mjs';
import { createPreferenceStore } from './src/telemetry/preference-store.mjs';
import { normalizeServerVideoProfile } from './src/server/profile-router.mjs';
import { mapStashGraphQLResponse } from './src/catalog/stash-graphql-mapper.mjs';
import {
  transformCatalogRecords,
  IDENTITY_STATUS,
  HISTORY_STATUS
} from './src/catalog/catalog-snapshot-provider.mjs';
import { createRealMediaTrialProvider } from './src/server/real-media-trial-provider.mjs';
import {
  DeviceProbeCache,
  hydrateDeviceProbeCacheFromRegistry
} from './src/preflight/device-probe-cache.mjs';
import { recordHealthResult, loadHealthRegistry } from './src/health/media-health-store.mjs';

const INSTANCE_ID = 'test-identity-continuity';
const BASE_MTIME_SEC = 1_760_000_000;
const PLAY_TS = 1_760_000_100_000;

function writeSyntheticFile(filePath, content, mtimeSec = BASE_MTIME_SEC) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
  const dt = new Date(mtimeSec * 1000);
  fs.utimesSync(filePath, dt, dt);
  return getMediaFingerprint(filePath);
}

function seedState({ ledger, prefs, profiles, registryDir, probeCache, stateKey, filePath, fp, durationSec = 120 }) {
  ledger.recordEvents([
    { eventId: `ev-${stateKey}-open`, assetId: stateKey, sessionId: 's1', generation: 1, seq: 0, type: WATCH_EVENT_TYPE.OPEN, durationSeconds: durationSec, timestamp: PLAY_TS - 1000 },
    { eventId: `ev-${stateKey}-t1`, assetId: stateKey, sessionId: 's1', generation: 1, seq: 1, type: WATCH_EVENT_TYPE.WATCH_TICK, activeDeltaMs: 15000, durationSeconds: durationSec, timestamp: PLAY_TS },
    { eventId: `ev-${stateKey}-t2`, assetId: stateKey, sessionId: 's1', generation: 1, seq: 2, type: WATCH_EVENT_TYPE.WATCH_TICK, activeDeltaMs: 15000, durationSeconds: durationSec, timestamp: PLAY_TS + 15000 },
    { eventId: `ev-${stateKey}-t3`, assetId: stateKey, sessionId: 's1', generation: 1, seq: 3, type: WATCH_EVENT_TYPE.WATCH_TICK, activeDeltaMs: 15000, durationSeconds: durationSec, timestamp: PLAY_TS + 30000 }
  ]);
  prefs.setFavorite(stateKey, true);
  prefs.setDisliked(stateKey, false);
  profiles[stateKey] = normalizeServerVideoProfile({
    mediaId: stateKey,
    projection: 'equirectangular-180',
    stereoMode: 'left-right',
    eyeOrder: 'left-first'
  }, stateKey);
  recordHealthResult({
    fingerprintId: fp.fingerprintId,
    neutralId: `neutral-${fp.fingerprintId.slice(0, 6)}`,
    filePath,
    probeVerdict: 'PASS_VIDEO',
    finalHealthState: 'HEALTHY_DIRECT',
    deviceContext: { videoWidth: 3840, videoHeight: 1920, rvfcFrameCount: 12, currentTimeSec: 0.5 }
  }, registryDir);
  hydrateDeviceProbeCacheFromRegistry({ probeCache, baseDir: registryDir });
}

function resolveTrialAssetId(rootDir, filePath, fp, storageDir, extra = {}) {
  const provider = createRealMediaTrialProvider({
    instanceId: INSTANCE_ID,
    storageDir,
    config: {
      enabled: true,
      roots: [{ rootId: 'r1', path: rootDir, accessible: true }],
      restrictedFiles: [{ path: filePath, duration: 120, ...extra }],
      maxTrialItems: 20
    },
    existingAdmissionsByPath: {
      [filePath]: { allowed: true, sizeBytes: fp.sizeBytes, mtimeMs: fp.mtimeMs, durationSeconds: 120 }
    }
  });
  return provider.getCatalogSnapshot().items[0]?.assetId || null;
}

function inspectContinuity({ ledger, prefs, profiles, probeCache, registryDir, stateKey, newFp }) {
  const hist = stateKey ? ledger.getAssetHistory(stateKey) : { effectivePlayCount: 0, totalWatchSeconds: 0, lastPlayedAt: null };
  const pref = stateKey ? prefs.getPreference(stateKey) : { isFavorite: false, isDisliked: false };
  const prof = stateKey ? (profiles[stateKey] || null) : null;
  const reg = loadHealthRegistry(registryDir);
  const probeHit = Boolean(newFp && probeCache.get(newFp.fingerprintId));
  const regHit = Boolean(newFp && reg.has(newFp.fingerprintId));
  return {
    effectivePlayCount: hist.effectivePlayCount,
    totalWatchSeconds: hist.totalWatchSeconds,
    lastPlayedAt: hist.lastPlayedAt,
    isFavorite: pref.isFavorite,
    isDisliked: pref.isDisliked,
    vrMappingPreserved: Boolean(prof && prof.projection === 'equirectangular' && prof.horizontalCoverageDeg === 180),
    deviceEvidencePreserved: probeHit && regHit
  };
}

function assertPreservedExceptProbe(state, label) {
  assert.equal(state.effectivePlayCount, 1, `${label}: effectivePlayCount preserved`);
  assert.equal(state.totalWatchSeconds, 45, `${label}: totalWatchSeconds preserved`);
  assert.equal(state.lastPlayedAt, PLAY_TS + 30000, `${label}: lastPlayedAt preserved`);
  assert.equal(state.isFavorite, true, `${label}: isFavorite preserved`);
  assert.equal(state.isDisliked, false, `${label}: isDisliked preserved`);
  assert.equal(state.vrMappingPreserved, true, `${label}: VR projection profile preserved`);
  assert.equal(state.deviceEvidencePreserved, false, `${label}: DeviceProbeCache MUST fail closed`);
}

function assertIsolated(state, label) {
  assert.equal(state.effectivePlayCount, 0, `${label}: effectivePlayCount isolated`);
  assert.equal(state.totalWatchSeconds, 0, `${label}: totalWatchSeconds isolated`);
  assert.equal(state.lastPlayedAt, null, `${label}: lastPlayedAt null`);
  assert.equal(state.isFavorite, false, `${label}: isFavorite isolated`);
  assert.equal(state.vrMappingPreserved, false, `${label}: VR profile isolated`);
  assert.equal(state.deviceEvidencePreserved, false, `${label}: DeviceProbeCache fail closed`);
}

function run() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vreconder-id-audit-'));
  try {
    const ledger = createWatchHistoryLedger();
    const prefs = createPreferenceStore({ storageDir: path.join(tmpRoot, 'prefs') });
    const profiles = {};
    const registryDir = path.join(tmpRoot, 'registry');
    fs.mkdirSync(registryDir, { recursive: true });
    const probeCache = new DeviceProbeCache(path.join(registryDir, 'device_probe_cache.json'));
    const assetRegDir = path.join(tmpRoot, 'asset-registry');
    const mediaRoot = path.join(tmpRoot, 'media');
    fs.mkdirSync(mediaRoot, { recursive: true });

    const idRegistry = createContentIdentityRegistry();
    const summary = [];

    const setupScenario = (filePath, payload, mtimeSec = BASE_MTIME_SEC) => {
      const fp = writeSyntheticFile(filePath, payload, mtimeSec);
      const legacyId = resolveTrialAssetId(mediaRoot, filePath, fp, assetRegDir);
      const entry = idRegistry.register(filePath);
      assert.ok(legacyId && entry && entry.logicalMediaKey);
      assert.notEqual(entry.logicalMediaKey, entry.contentAssetId);
      assert.notEqual(entry.logicalMediaKey, entry.fingerprintId);
      assert.equal(entry.fingerprintId, fp.fingerprintId);
      seedState({ ledger, prefs, profiles, registryDir, probeCache, stateKey: legacyId, filePath, fp });
      seedState({ ledger, prefs, profiles, registryDir, probeCache, stateKey: entry.logicalMediaKey, filePath, fp });
      return { fp, legacyId, entry };
    };

    // ---------------------------------------------------------
    // 1. File rename (same dir)
    // ---------------------------------------------------------
    {
      const origPath = path.join(mediaRoot, 's1', 'original.mp4');
      const { fp: fpOrig, legacyId: idOrig, entry } = setupScenario(origPath, Buffer.alloc(4096, 0x11));

      const renamedPath = path.join(mediaRoot, 's1', 'renamed.mp4');
      fs.renameSync(origPath, renamedPath);
      const fpRenamed = getMediaFingerprint(renamedPath);
      const idRenamed = resolveTrialAssetId(mediaRoot, renamedPath, fpRenamed, assetRegDir);
      const before = inspectContinuity({ ledger, prefs, profiles, probeCache, registryDir, stateKey: idRenamed, newFp: fpRenamed });
      assert.notEqual(fpOrig.fingerprintId, fpRenamed.fingerprintId);
      assert.equal(isFingerprintValid(renamedPath, fpOrig), true);
      assert.notEqual(idOrig, idRenamed);
      assertIsolated(before, 'S1 BEFORE');

      const res = resolveOrRebindIdentity({ registry: idRegistry, filePath: renamedPath });
      assert.equal(res.status, IDENTITY_RESOLUTION_STATUS.MATCHED_REBOUND);
      assert.equal(res.logicalMediaKey, entry.logicalMediaKey);
      assert.equal(res.contentAssetId, entry.contentAssetId);
      assert.equal(res.canonicalPath, fpRenamed.canonicalPath);
      assert.equal(res.fingerprintId, fpRenamed.fingerprintId);
      assert.equal(res.rebound, true);
      assert.equal(res.probeInvalidated, true);
      const after = inspectContinuity({ ledger, prefs, profiles, probeCache, registryDir, stateKey: res.logicalMediaKey, newFp: fpRenamed });
      assertPreservedExceptProbe(after, 'S1 AFTER');

      summary.push({ scenario: '1. File rename (same dir)', beforePlayCount: before.effectivePlayCount, afterPlayCount: after.effectivePlayCount, afterStatus: res.status, probeInvalidated: res.probeInvalidated });
    }

    // ---------------------------------------------------------
    // 2. Same-drive move
    // ---------------------------------------------------------
    {
      const src = path.join(mediaRoot, 's2_a', 'clip.mp4');
      const dst = path.join(mediaRoot, 's2_b', 'clip.mp4');
      const { fp: fpSrc, legacyId: idSrc, entry } = setupScenario(src, Buffer.alloc(4096, 0x22));

      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.renameSync(src, dst);
      const fpDst = getMediaFingerprint(dst);
      const idDst = resolveTrialAssetId(mediaRoot, dst, fpDst, assetRegDir);
      const before = inspectContinuity({ ledger, prefs, profiles, probeCache, registryDir, stateKey: idDst, newFp: fpDst });
      assert.notEqual(fpSrc.fingerprintId, fpDst.fingerprintId);
      assert.notEqual(idSrc, idDst);
      assertIsolated(before, 'S2 BEFORE');

      const res = resolveOrRebindIdentity({ registry: idRegistry, filePath: dst });
      assert.equal(res.status, IDENTITY_RESOLUTION_STATUS.MATCHED_REBOUND);
      assert.equal(res.logicalMediaKey, entry.logicalMediaKey);
      assert.equal(res.probeInvalidated, true);
      const after = inspectContinuity({ ledger, prefs, profiles, probeCache, registryDir, stateKey: res.logicalMediaKey, newFp: fpDst });
      assertPreservedExceptProbe(after, 'S2 AFTER');

      summary.push({ scenario: '2. Same-drive move', beforePlayCount: before.effectivePlayCount, afterPlayCount: after.effectivePlayCount, afterStatus: res.status, probeInvalidated: res.probeInvalidated });
    }

    // ---------------------------------------------------------
    // 3. Cross-drive move (isolated temp simulation — no foreign drive write)
    // ---------------------------------------------------------
    {
      const srcDrive = path.parse(tmpRoot).root.toUpperCase();
      const src = path.join(mediaRoot, 's3', 'clip.mp4');
      const dst = path.join(mediaRoot, 's3_foreign_root_sim', 'clip.mp4');
      const { fp: fpSrc, legacyId: idSrc, entry } = setupScenario(src, Buffer.alloc(4096, 0x33));

      // Move inside isolated temp dir simulating a new mount root + verify foreign drive path in transformCatalogRecords
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.renameSync(src, dst);
      const fpDst = getMediaFingerprint(dst);
      const idDst = resolveTrialAssetId(mediaRoot, dst, fpDst, assetRegDir);
      const before = inspectContinuity({ ledger, prefs, profiles, probeCache, registryDir, stateKey: idDst, newFp: fpDst });
      assert.notEqual(idSrc, idDst);
      assertIsolated(before, 'S3 BEFORE');

      const res = resolveOrRebindIdentity({ registry: idRegistry, filePath: dst });
      assert.equal(res.status, IDENTITY_RESOLUTION_STATUS.MATCHED_REBOUND);
      assert.equal(res.logicalMediaKey, entry.logicalMediaKey);
      assert.equal(res.probeInvalidated, true);
      const after = inspectContinuity({ ledger, prefs, profiles, probeCache, registryDir, stateKey: res.logicalMediaKey, newFp: fpDst });
      assertPreservedExceptProbe(after, 'S3 AFTER');

      const altRoot = srcDrive === 'D:\\' ? 'Z:\\__synthetic_cross_drive__' : 'D:\\__synthetic_cross_drive__';
      const movedObs = transformCatalogRecords([{
        assetId: res.logicalMediaKey,
        rootId: 'r_alt',
        filePath: `${altRoot}/s3/clip.mp4`,
        fileSize: fpDst.sizeBytes,
        durationSeconds: 120,
        identityStatus: IDENTITY_STATUS.RESOLVED,
        logicalMediaKey: res.logicalMediaKey,
        hasVerifiedAssetHistory: true,
        ...ledger.getAssetHistory(res.logicalMediaKey),
        ...prefs.getPreference(res.logicalMediaKey)
      }], { r_alt: { basePath: altRoot, accessible: true } });
      assert.equal(movedObs.items[0].effectivePlayCount, 1);

      summary.push({ scenario: '3. Cross-drive move (isolated sim)', beforePlayCount: before.effectivePlayCount, afterPlayCount: after.effectivePlayCount, afterStatus: res.status, probeInvalidated: res.probeInvalidated });
    }

    // ---------------------------------------------------------
    // 4. Directory rename
    // ---------------------------------------------------------
    {
      const dirOld = path.join(mediaRoot, 's4_dir_old');
      const dirNew = path.join(mediaRoot, 's4_dir_new');
      const fileOld = path.join(dirOld, 'clip.mp4');
      const { fp: fpOld, legacyId: idOld, entry } = setupScenario(fileOld, Buffer.alloc(4096, 0x44));

      fs.renameSync(dirOld, dirNew);
      const fileNew = path.join(dirNew, 'clip.mp4');
      const fpNew = getMediaFingerprint(fileNew);
      const idNew = resolveTrialAssetId(mediaRoot, fileNew, fpNew, assetRegDir);
      const before = inspectContinuity({ ledger, prefs, profiles, probeCache, registryDir, stateKey: idNew, newFp: fpNew });
      assert.notEqual(fpOld.fingerprintId, fpNew.fingerprintId);
      assert.notEqual(idOld, idNew);
      assertIsolated(before, 'S4 BEFORE');

      const res = resolveOrRebindIdentity({ registry: idRegistry, filePath: fileNew });
      assert.equal(res.status, IDENTITY_RESOLUTION_STATUS.MATCHED_REBOUND);
      assert.equal(res.logicalMediaKey, entry.logicalMediaKey);
      assert.equal(res.probeInvalidated, true);
      const after = inspectContinuity({ ledger, prefs, profiles, probeCache, registryDir, stateKey: res.logicalMediaKey, newFp: fpNew });
      assertPreservedExceptProbe(after, 'S4 AFTER');

      summary.push({ scenario: '4. Directory rename', beforePlayCount: before.effectivePlayCount, afterPlayCount: after.effectivePlayCount, afterStatus: res.status, probeInvalidated: res.probeInvalidated });
    }

    // ---------------------------------------------------------
    // 5. Offline then reconnect
    // ---------------------------------------------------------
    {
      const filePath = path.join(mediaRoot, 's5', 'clip.mp4');
      const { fp: fpBefore, legacyId: idBefore, entry } = setupScenario(filePath, Buffer.alloc(4096, 0x55));

      const offlineSnap = transformCatalogRecords([{
        assetId: entry.logicalMediaKey,
        rootId: 'r_off',
        filePath,
        fileSize: fpBefore.sizeBytes,
        durationSeconds: 120,
        hasVerifiedAssetHistory: true,
        historyStatus: HISTORY_STATUS.PLAYED,
        effectivePlayCount: 1,
        totalWatchSeconds: 45,
        lastPlayedAt: PLAY_TS + 30000,
        isFavorite: true,
        isDisliked: false
      }], { r_off: { basePath: mediaRoot, accessible: false } });
      assert.equal(offlineSnap.items.length, 1);
      assert.equal(offlineSnap.metrics.offlineCount, 1);

      const fpAfter = getMediaFingerprint(filePath);
      const idAfter = resolveTrialAssetId(mediaRoot, filePath, fpAfter, assetRegDir);
      const before = inspectContinuity({ ledger, prefs, profiles, probeCache, registryDir, stateKey: idAfter, newFp: fpAfter });
      assert.equal(idBefore, idAfter);
      assert.equal(before.effectivePlayCount, 1);
      assert.equal(before.deviceEvidencePreserved, true);

      const res = resolveOrRebindIdentity({ registry: idRegistry, filePath });
      assert.equal(res.status, IDENTITY_RESOLUTION_STATUS.RESOLVED);
      assert.equal(res.logicalMediaKey, entry.logicalMediaKey);
      assert.equal(res.rebound, false);
      assert.equal(res.probeInvalidated, false);
      const after = inspectContinuity({ ledger, prefs, profiles, probeCache, registryDir, stateKey: res.logicalMediaKey, newFp: fpAfter });
      assert.equal(after.effectivePlayCount, 1);
      assert.equal(after.deviceEvidencePreserved, true);

      summary.push({ scenario: '5. Offline then reconnect', beforePlayCount: before.effectivePlayCount, afterPlayCount: after.effectivePlayCount, afterStatus: res.status, probeInvalidated: res.probeInvalidated });
    }

    // ---------------------------------------------------------
    // 6. Same filename, different content (including SAME size + SAME mtime collision!)
    // ---------------------------------------------------------
    {
      const filePath = path.join(mediaRoot, 's6', 'same_name.mp4');
      const { fp: fpA, legacyId: idA } = setupScenario(filePath, Buffer.alloc(4096, 0x61), BASE_MTIME_SEC);

      // 6a: different size/mtime
      const fpB = writeSyntheticFile(filePath, Buffer.alloc(5120, 0x62), BASE_MTIME_SEC + 60);
      const idB = resolveTrialAssetId(mediaRoot, filePath, fpB, assetRegDir);
      assert.notEqual(idA, idB);
      const resB = resolveOrRebindIdentity({ registry: idRegistry, filePath });
      assert.equal(resB.status, IDENTITY_RESOLUTION_STATUS.NEW);
      assert.equal(resB.logicalMediaKey, null);
      assert.equal(resB.fullHashComputed, false, 'Fast pre-filter skips full SHA-256 on size/partial mismatch');
      assert.equal(resB.probeInvalidated, true);

      // 6b: CRITICAL — different content, SAME size AND SAME mtime!
      const fpSameMeta = writeSyntheticFile(filePath, Buffer.alloc(4096, 0x69), BASE_MTIME_SEC);
      const idSameMeta = resolveTrialAssetId(mediaRoot, filePath, fpSameMeta, assetRegDir);
      const legacyCollided = fpA.fingerprintId === fpSameMeta.fingerprintId && idA === idSameMeta;
      assert.equal(legacyCollided, true, 'BEFORE legacy path+size+mtime collides');

      const resSameMeta = resolveOrRebindIdentity({ registry: idRegistry, filePath });
      assert.equal(resSameMeta.status, IDENTITY_RESOLUTION_STATUS.NEW, 'AFTER content signature prevents collision');
      assert.equal(resSameMeta.logicalMediaKey, null);
      assert.equal(resSameMeta.fullHashComputed, false, 'Head/tail signature catches byte mismatch without full hash');
      assert.equal(resSameMeta.probeInvalidated, true);

      // 6c: Partial-hash collision check (same size, same head+tail 64 KiB, different middle bytes)
      const largeSize = PARTIAL_WINDOW_BYTES * 2 + 4096;
      const bufOrig = Buffer.alloc(largeSize, 0xaa);
      const bufMidDiff = Buffer.from(bufOrig);
      bufMidDiff[PARTIAL_WINDOW_BYTES + 128] = 0x55;
      const midPath = path.join(mediaRoot, 's6', 'large_collision.mp4');
      setupScenario(midPath, bufOrig, BASE_MTIME_SEC);
      writeSyntheticFile(midPath, bufMidDiff, BASE_MTIME_SEC);
      const resMid = resolveOrRebindIdentity({ registry: idRegistry, filePath: midPath });
      assert.equal(resMid.status, IDENTITY_RESOLUTION_STATUS.NEW, 'Full SHA-256 rejects partial-signature collision');
      assert.equal(resMid.fullHashComputed, true);
      assert.equal(resMid.collisionAvoided, true);

      summary.push({ scenario: '6. Same filename, different content', legacySameSizeMtimeCollision: legacyCollided, afterStatus: resSameMeta.status, partialCollisionAvoided: resMid.collisionAvoided });
    }

    // ---------------------------------------------------------
    // 7. Same content, different path + AMBIGUITY PROTECTION
    // ---------------------------------------------------------
    {
      const pathA = path.join(mediaRoot, 's7_a', 'copy.mp4');
      const pathB = path.join(mediaRoot, 's7_b', 'copy.mp4');
      const pathC = path.join(mediaRoot, 's7_c', 'copy.mp4');
      const payload = Buffer.alloc(4096, 0x77);
      const { legacyId: idA, entry: entryA } = setupScenario(pathA, payload);
      const fpB = writeSyntheticFile(pathB, payload);
      const idB = resolveTrialAssetId(mediaRoot, pathB, fpB, assetRegDir);
      assert.notEqual(idA, idB);

      // With 1 existing logical asset, content resolver matches & rebinds (probe still invalidated).
      const singleMatch = resolveOrRebindIdentity({ registry: idRegistry, filePath: pathB, options: { rebind: false } });
      assert.equal(singleMatch.status, IDENTITY_RESOLUTION_STATUS.MATCHED_REBOUND);
      assert.equal(singleMatch.logicalMediaKey, entryA.logicalMediaKey);
      assert.equal(singleMatch.probeInvalidated, true);

      // Now register a SECOND distinct logical asset with IDENTICAL bytes -> AMBIGUOUS!
      const entryB = idRegistry.register(pathB, { logicalMediaKey: 'lmk:s7-explicit-dup-b' });
      assert.notEqual(entryA.logicalMediaKey, entryB.logicalMediaKey);
      writeSyntheticFile(pathC, payload);
      const ambig = resolveOrRebindIdentity({ registry: idRegistry, filePath: pathC });
      assert.equal(ambig.status, IDENTITY_RESOLUTION_STATUS.AMBIGUOUS, '2+ identical logical assets MUST return AMBIGUOUS');
      assert.equal(ambig.logicalMediaKey, null, 'AMBIGUOUS MUST NEVER auto-merge');
      assert.equal(ambig.candidateLogicalKeys.length, 2);
      assert.equal(ambig.probeInvalidated, true);

      summary.push({ scenario: '7. Same content, different path', singleMatchStatus: singleMatch.status, duplicateStatus: ambig.status, autoMerged: false });
    }

    // ---------------------------------------------------------
    // 8. Lossless remux (hev1 -> hvc1, size/mtime change)
    // ---------------------------------------------------------
    {
      const filePath = path.join(mediaRoot, 's8', 'remux.mp4');
      const { fp: fpBefore, legacyId: idBefore } = setupScenario(filePath, Buffer.alloc(4096, 0x81), BASE_MTIME_SEC);

      const fpAfter = writeSyntheticFile(filePath, Buffer.alloc(4112, 0x82), BASE_MTIME_SEC + 120);
      const idAfter = resolveTrialAssetId(mediaRoot, filePath, fpAfter, assetRegDir);
      const before = inspectContinuity({ ledger, prefs, profiles, probeCache, registryDir, stateKey: idAfter, newFp: fpAfter });
      assert.notEqual(fpBefore.fingerprintId, fpAfter.fingerprintId);
      assert.notEqual(idBefore, idAfter);
      assertIsolated(before, 'S8 BEFORE');

      // Content bytes changed (moov/tag rewrite): resolver stays fail-closed (no blind path merge, probe invalidated).
      const res = resolveOrRebindIdentity({ registry: idRegistry, filePath });
      assert.equal(res.status, IDENTITY_RESOLUTION_STATUS.NEW);
      assert.equal(res.logicalMediaKey, null);
      assert.equal(res.probeInvalidated, true);
      const after = inspectContinuity({ ledger, prefs, profiles, probeCache, registryDir, stateKey: res.logicalMediaKey, newFp: fpAfter });
      assertIsolated(after, 'S8 AFTER');

      summary.push({ scenario: '8. Lossless remux (hev1->hvc1, size/mtime change)', beforePlayCount: before.effectivePlayCount, afterPlayCount: after.effectivePlayCount, afterStatus: res.status, probeInvalidated: res.probeInvalidated });
    }

    // ---------------------------------------------------------
    // 9. Re-encode / trim new version
    // ---------------------------------------------------------
    {
      const pathOld = path.join(mediaRoot, 's9', 'v1.mp4');
      const pathNew = path.join(mediaRoot, 's9', 'v2_trimmed.mp4');
      const { fp: fpOld, legacyId: idOld } = setupScenario(pathOld, Buffer.alloc(8192, 0x91), BASE_MTIME_SEC);

      const fpNew = writeSyntheticFile(pathNew, Buffer.alloc(3072, 0x92), BASE_MTIME_SEC + 300);
      const idNew = resolveTrialAssetId(mediaRoot, pathNew, fpNew, assetRegDir);
      const before = inspectContinuity({ ledger, prefs, profiles, probeCache, registryDir, stateKey: idNew, newFp: fpNew });
      assert.notEqual(fpOld.fingerprintId, fpNew.fingerprintId);
      assert.notEqual(idOld, idNew);
      assertIsolated(before, 'S9 BEFORE');

      const res = resolveOrRebindIdentity({ registry: idRegistry, filePath: pathNew });
      assert.equal(res.status, IDENTITY_RESOLUTION_STATUS.NEW);
      assert.equal(res.logicalMediaKey, null);
      assert.equal(res.fullHashComputed, false);
      assert.equal(res.probeInvalidated, true);
      const after = inspectContinuity({ ledger, prefs, profiles, probeCache, registryDir, stateKey: res.logicalMediaKey, newFp: fpNew });
      assertIsolated(after, 'S9 AFTER');

      // Stash mapper still ignores scene.play_count and isolates by VideoFile.id
      const mapped = mapStashGraphQLResponse({
        data: {
          findScenes: {
            count: 1,
            scenes: [{
              id: 'scene-9',
              play_count: 42,
              play_duration: 9999,
              files: [
                { id: 'v1', path: pathOld, size: fpOld.sizeBytes, duration: 120 },
                { id: 'v2', path: pathNew, size: fpNew.sizeBytes, duration: 60 }
              ]
            }]
          }
        }
      }, {
        instanceId: INSTANCE_ID,
        rootAvailability: { r1: { basePath: mediaRoot, accessible: true } },
        verifiedHistoryByAssetId: toVerifiedHistoryMap(ledger)
      });
      assert.equal(mapped.items[0].effectivePlayCount, 0);
      assert.equal(mapped.items[1].effectivePlayCount, 0);

      summary.push({ scenario: '9. Re-encode / trim new version', beforePlayCount: before.effectivePlayCount, afterPlayCount: after.effectivePlayCount, afterStatus: res.status, probeInvalidated: res.probeInvalidated });
    }

    const stats = idRegistry.getStats();
    console.log('[IDENTITY-CONTINUITY BEFORE/AFTER] ALL 9 SCENARIOS PASSED');
    console.log(JSON.stringify({ totalScenarios: summary.length, stats, scenarios: summary }, null, 2));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

run();
