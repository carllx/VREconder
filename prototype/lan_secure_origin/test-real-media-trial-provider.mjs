import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  ADAPTER_STATUS,
  IDENTITY_STATUS
} from './src/catalog/catalog-snapshot-provider.mjs';
import { mapStashGraphQLResponse } from './src/catalog/stash-graphql-mapper.mjs';
import { buildPlaybackQueue, QUEUE_MODE } from './src/queue/playback-queue-policy.mjs';
import { createPreferenceStore } from './src/telemetry/preference-store.mjs';
import { createPersistentWatchHistoryStore } from './src/telemetry/watch-history-persistence.mjs';
import { WATCH_EVENT_TYPE } from './src/telemetry/watch-history-ledger.mjs';
import { DEFAULT_PILOT_INSTANCE_ID } from './src/server/pilot-trial-catalog-provider.mjs';
import {
  createRealMediaTrialProvider,
  createRealMediaTrialStore,
  DEFAULT_MAX_TRIAL_ITEMS,
  DEFAULT_REAL_MEDIA_TRIAL_INSTANCE_ID,
  REAL_MEDIA_ASSET_REGISTRY_FILENAME,
  REAL_MEDIA_REUSE_ASSESSMENT,
  REAL_MEDIA_TRIAL_CONFIG_FILENAME
} from './src/server/real-media-trial-provider.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function toPosix(p) {
  return p.replace(/\\/g, '/');
}

// 1. Reuse assessment & default constants
assert.equal(DEFAULT_MAX_TRIAL_ITEMS, 5);
assert.equal(DEFAULT_REAL_MEDIA_TRIAL_INSTANCE_ID, 'vreconder-real-media-trial');
assert.notEqual(DEFAULT_REAL_MEDIA_TRIAL_INSTANCE_ID, DEFAULT_PILOT_INSTANCE_ID);
assert.ok(REAL_MEDIA_REUSE_ASSESSMENT.sharedCatalogContract.includes('transformCatalogRecords'));
assert.ok(REAL_MEDIA_REUSE_ASSESSMENT.mediaRootAndVideos.includes('/api/media-root'));
assert.ok(REAL_MEDIA_REUSE_ASSESSMENT.mediaRootAndVideos.includes('/api/videos'));
assert.ok(REAL_MEDIA_REUSE_ASSESSMENT.stashGraphqlContract.includes(ADAPTER_STATUS.HOLD_PENDING_SCHEMA_EVIDENCE));

// 2. Config persistence & restart restore (enabled: false and maxTrialItems === 5 by default)
{
  const storageDir = makeTempDir('real-trial-cfg-');
  try {
    const store1 = createRealMediaTrialStore({ storageDir });
    const initial = store1.getConfig();
    assert.equal(initial.enabled, false);
    assert.deepEqual(initial.roots, []);
    assert.deepEqual(initial.restrictedFiles, []);
    assert.equal(initial.maxTrialItems, 5);

    const updated = store1.setConfig({
      enabled: true,
      roots: [
        { rootId: 'mock-root-a', path: 'M:/MockMedia/VR_A', accessible: true },
        { rootId: 'mock-root-b', path: 'N:/MockMedia/VR_B', accessible: false }
      ],
      restrictedFiles: ['M:/MockMedia/VR_A/clip_01.mp4'],
      maxTrialItems: 2
    });
    assert.equal(updated.enabled, true);
    assert.equal(updated.roots.length, 2);
    assert.ok(fs.existsSync(path.join(storageDir, REAL_MEDIA_TRIAL_CONFIG_FILENAME)));

    const store2 = createRealMediaTrialStore({ storageDir });
    assert.deepEqual(store2.getConfig(), updated);
  } finally {
    cleanupDir(storageDir);
  }
}

// 3. Disabled by default: never calls readDirFn or probeFn and emits 0 items
{
  let readDirCalls = 0;
  let probeCalls = 0;
  const provider = createRealMediaTrialProvider({
    config: {
      enabled: false,
      roots: [{ rootId: 'mock-a', path: 'M:/Mock/A', accessible: true }],
      maxTrialItems: 5
    },
    readDirFn: () => {
      readDirCalls++;
      return [{ path: 'clip_01.mp4', size: 2048, duration: 15 }];
    },
    probeFn: () => {
      probeCalls++;
    }
  });
  const snap = provider.stashSnapshotProvider();
  assert.equal(snap.data.findScenes.count, 0);
  assert.equal(snap.data.findScenes.scenes.length, 0);
  assert.equal(provider.listAllowedVideos().count, 0);
  assert.equal(provider.isPathAllowed('clip_01.mp4').allowed, false);
  assert.equal(readDirCalls, 0);
  assert.equal(probeCalls, 0);
  assert.equal(provider.diagnostics.isolatedNamespace, 'vreconder-real-media-trial');
}

// 4. Temp synthetic MP4s: un-admitted, zero-size, missing, and drifted files are excluded;
//    no 1024/30.0 fabrication; whitelist containment via listAllowedVideos & isPathAllowed
{
  const mediaRoot = makeTempDir('real-trial-media-');
  const offlineRoot = makeTempDir('real-trial-offline-');
  try {
    const subDir = path.join(mediaRoot, 'sub');
    fs.mkdirSync(subDir, { recursive: true });

    const admittedOkPath = path.join(mediaRoot, 'admitted_ok.mp4');
    const admittedSubPath = path.join(subDir, 'admitted_sub.mp4');
    const missingDurPath = path.join(mediaRoot, 'missing_duration.mp4');
    const unadmittedPath = path.join(mediaRoot, 'unadmitted.mp4');
    const zeroSizePath = path.join(mediaRoot, 'zero_size.mp4');
    const missingPath = path.join(mediaRoot, 'missing_file.mp4');
    const driftedSizePath = path.join(mediaRoot, 'drifted_size.mp4');
    const driftedMtimePath = path.join(mediaRoot, 'drifted_mtime.mp4');
    const outOfWhitelistPath = path.join(mediaRoot, 'not_in_restricted.mp4');
    const offlineFilePath = path.join(offlineRoot, 'offline_clip.mp4');

    fs.writeFileSync(admittedOkPath, Buffer.alloc(4096, 1));
    fs.writeFileSync(admittedSubPath, Buffer.alloc(8192, 2));
    fs.writeFileSync(missingDurPath, Buffer.alloc(2048, 8));
    fs.writeFileSync(unadmittedPath, Buffer.alloc(4096, 3));
    fs.writeFileSync(zeroSizePath, Buffer.alloc(0));
    fs.writeFileSync(driftedSizePath, Buffer.alloc(5000, 4));
    fs.writeFileSync(driftedMtimePath, Buffer.alloc(6000, 5));
    fs.writeFileSync(outOfWhitelistPath, Buffer.alloc(4096, 6));
    fs.writeFileSync(offlineFilePath, Buffer.alloc(4096, 7));

    const statOk = fs.statSync(admittedOkPath);
    const statSub = fs.statSync(admittedSubPath);
    const statMissingDur = fs.statSync(missingDurPath);
    const statDriftedSize = fs.statSync(driftedSizePath);
    const statDriftedMtime = fs.statSync(driftedMtimePath);
    const statOffline = fs.statSync(offlineFilePath);

    const existingAdmissionsByPath = new Map([
      [toPosix(admittedOkPath), { allowed: true, sizeBytes: statOk.size, mtimeMs: statOk.mtimeMs, durationSeconds: 12 }],
      [toPosix(admittedSubPath), { alreadyAdmitted: true, sizeBytes: statSub.size, mtimeMs: statSub.mtimeMs, durationSeconds: 24 }],
      [toPosix(missingDurPath), { allowed: true, sizeBytes: statMissingDur.size, mtimeMs: statMissingDur.mtimeMs }],
      [toPosix(zeroSizePath), { admitted: true, sizeBytes: 0, durationSeconds: 10 }],
      [toPosix(missingPath), { admitted: true, sizeBytes: 2048, durationSeconds: 10 }],
      [toPosix(driftedSizePath), { allowed: true, sizeBytes: statDriftedSize.size + 123, mtimeMs: statDriftedSize.mtimeMs, durationSeconds: 10 }],
      [toPosix(driftedMtimePath), { allowed: true, sizeBytes: statDriftedMtime.size, mtimeMs: statDriftedMtime.mtimeMs - 5000, durationSeconds: 10 }],
      [toPosix(outOfWhitelistPath), { allowed: true, sizeBytes: 4096, durationSeconds: 10 }],
      [toPosix(offlineFilePath), { allowed: true, sizeBytes: statOffline.size, mtimeMs: statOffline.mtimeMs, durationSeconds: 10 }]
    ]);

    const probedPaths = [];
    const provider = createRealMediaTrialProvider({
      config: {
        enabled: true,
        roots: [
          { rootId: 'root-main', path: toPosix(mediaRoot), accessible: true },
          { rootId: 'root-off', path: toPosix(offlineRoot), accessible: false }
        ],
        restrictedFiles: [
          toPosix(admittedOkPath),
          toPosix(admittedSubPath),
          toPosix(missingDurPath),
          toPosix(unadmittedPath),
          toPosix(zeroSizePath),
          toPosix(missingPath),
          toPosix(driftedSizePath),
          toPosix(driftedMtimePath),
          toPosix(offlineFilePath)
        ]
      },
      existingAdmissionsByPath,
      probeFn: (entry) => probedPaths.push(entry.path)
    });

    const snapshot = provider.stashSnapshotProvider();
    assert.equal(snapshot.data.findScenes.count, 2);
    assert.deepEqual(probedPaths, [toPosix(unadmittedPath)]);
    assert.equal(provider.diagnostics.rejectedUnadmitted.length, 1);
    assert.equal(provider.diagnostics.rejectedUnadmitted[0].path, toPosix(unadmittedPath));
    assert.equal(provider.diagnostics.rejectedInvalidAttributes.length, 3);
    assert.ok(provider.diagnostics.rejectedInvalidAttributes.some((r) => r.path === toPosix(missingDurPath) && r.reason === 'MISSING_DURATION'));
    assert.equal(provider.diagnostics.rejectedDrifted.length, 2);
    assert.ok(provider.diagnostics.rejectedDrifted.every((d) => d.reason === 'ADMISSION_DRIFT_DETECTED'));

    const [scene1, scene2] = snapshot.data.findScenes.scenes;
    assert.equal(scene1.files[0].path, toPosix(admittedOkPath));
    assert.equal(scene1.files[0].size, 4096);
    assert.equal(scene1.files[0].duration, 12);
    assert.equal(scene1.files[0].identityStatus, IDENTITY_STATUS.UNRESOLVED);
    assert.equal(scene1.files[0].logicalMediaKey, null);
    assert.equal(scene2.files[0].path, toPosix(admittedSubPath));
    assert.equal(scene2.files[0].size, 8192);
    assert.equal(scene2.files[0].duration, 24);

    // listAllowedVideos containment
    const allowedList = provider.listAllowedVideos();
    assert.equal(allowedList.mediaRoot, toPosix(mediaRoot));
    assert.equal(allowedList.count, 2);
    assert.deepEqual(
      allowedList.videos.map((v) => v.relPath),
      ['admitted_ok.mp4', 'sub/admitted_sub.mp4']
    );
    assert.equal(allowedList.videos[0].sizeBytes, 4096);
    assert.equal(allowedList.videos[1].fullPath, toPosix(admittedSubPath));

    // isPathAllowed containment
    assert.deepEqual(provider.isPathAllowed('admitted_ok.mp4'), {
      allowed: true,
      fullPath: toPosix(admittedOkPath),
      scopedPath: 'admitted_ok.mp4'
    });
    assert.deepEqual(provider.isPathAllowed('sub/admitted_sub.mp4'), {
      allowed: true,
      fullPath: toPosix(admittedSubPath),
      scopedPath: 'sub/admitted_sub.mp4'
    });
    assert.deepEqual(provider.isPathAllowed(toPosix(admittedSubPath)), {
      allowed: true,
      fullPath: toPosix(admittedSubPath),
      scopedPath: 'sub/admitted_sub.mp4'
    });
    assert.equal(provider.isPathAllowed('unadmitted.mp4').allowed, false);
    assert.equal(provider.isPathAllowed('zero_size.mp4').allowed, false);
    assert.equal(provider.isPathAllowed('missing_file.mp4').allowed, false);
    assert.equal(provider.isPathAllowed('drifted_size.mp4').allowed, false);
    assert.equal(provider.isPathAllowed('drifted_mtime.mp4').allowed, false);
    assert.equal(provider.isPathAllowed('not_in_restricted.mp4').allowed, false);
    assert.equal(provider.isPathAllowed(toPosix(offlineFilePath)).allowed, false);
    assert.equal(provider.isPathAllowed('../admitted_ok.mp4').allowed, false);
  } finally {
    cleanupDir(mediaRoot);
    cleanupDir(offlineRoot);
  }
}

// 5. Verified strong identity only when explicitly provided; never path-only permanent identity
{
  const provider = createRealMediaTrialProvider({
    config: {
      enabled: true,
      roots: [{ rootId: 'root-x', path: 'M:/Mock/RootX', accessible: true }],
      restrictedFiles: [
        { path: 'M:/Mock/RootX/same_name_1.mp4', size: 1111, duration: 45 },
        {
          path: 'M:/Mock/RootX/verified_2.mp4',
          size: 2222,
          duration: 50,
          identityStatus: IDENTITY_STATUS.RESOLVED,
          verifiedStrongIdentity: 'sha256:verified-strong-key-2'
        }
      ],
      maxTrialItems: 10
    },
    existingAdmissionsByPath: {
      'M:/Mock/RootX/same_name_1.mp4': { allowed: true, sizeBytes: 1111 },
      'M:/Mock/RootX/verified_2.mp4': { allowed: true, sizeBytes: 2222 }
    }
  });

  const snap = provider.stashSnapshotProvider();
  assert.equal(snap.data.findScenes.count, 2);
  assert.equal(snap.data.findScenes.scenes[0].files[0].identityStatus, IDENTITY_STATUS.UNRESOLVED);
  assert.equal(snap.data.findScenes.scenes[0].files[0].logicalMediaKey, null);
  assert.equal(snap.data.findScenes.scenes[1].files[0].identityStatus, IDENTITY_STATUS.RESOLVED);
  assert.equal(snap.data.findScenes.scenes[1].files[0].logicalMediaKey, 'sha256:verified-strong-key-2');

  const catalog = provider.getCatalogSnapshot();
  assert.equal(catalog.items.length, 2);
  assert.equal(catalog.quarantinedItems.length, 0);
  assert.equal(catalog.items[0].identityStatus, IDENTITY_STATUS.UNRESOLVED);
  assert.equal(catalog.items[0].logicalMediaKey, null);
  assert.equal(catalog.items[1].identityStatus, IDENTITY_STATUS.RESOLVED);
  assert.equal(catalog.items[1].logicalMediaKey, 'sha256:verified-strong-key-2');
}

// 6. Strict isolation between vreconder-real-media-trial and vreconder-pilot-trial
{
  assert.throws(
    () => createRealMediaTrialProvider({ instanceId: DEFAULT_PILOT_INSTANCE_ID }),
    /isolated/i
  );

  const realHistoryDir = makeTempDir('real-trial-hist-');
  const pilotHistoryDir = makeTempDir('pilot-trial-hist-');
  try {
    const ledgerOptions = { effectiveThresholdMs: 20_000, maxTickMs: 15_000 };
    const realHistory = createPersistentWatchHistoryStore({ storageDir: realHistoryDir, ledgerOptions });
    const pilotHistory = createPersistentWatchHistoryStore({ storageDir: pilotHistoryDir, ledgerOptions });

    const provider = createRealMediaTrialProvider({
      config: {
        enabled: true,
        roots: [{ rootId: 'real-r1', path: 'M:/Mock/RealTrial', accessible: true }],
        restrictedFiles: [{ path: 'M:/Mock/RealTrial/sample.mp4', size: 4096, duration: 30 }],
        maxTrialItems: 5
      },
      existingAdmissionsByPath: {
        'M:/Mock/RealTrial/sample.mp4': { allowed: true, sizeBytes: 4096 }
      }
    });

    const gqlPayload = provider.stashSnapshotProvider();
    const mappedReal = mapStashGraphQLResponse(gqlPayload, {
      instanceId: provider.instanceId,
      rootAvailability: provider.rootAvailability,
      verifiedHistoryByAssetId: realHistory.toVerifiedHistoryMap()
    });
    assert.equal(mappedReal.items.length, 1);
    const realAssetId = mappedReal.items[0].assetId;
    assert.ok(realAssetId.startsWith('stash:vreconder-real-media-trial:'));

    realHistory.recordEvents([
      {
        eventId: 'evt-real-1',
        assetId: realAssetId,
        sessionId: 'sess-real-1',
        generation: 1,
        seq: 1,
        type: WATCH_EVENT_TYPE.OPEN,
        timestamp: 1_700_000_000_000
      },
      {
        eventId: 'evt-real-2',
        assetId: realAssetId,
        sessionId: 'sess-real-1',
        generation: 1,
        seq: 2,
        type: WATCH_EVENT_TYPE.PLAY,
        timestamp: 1_700_000_001_000
      },
      {
        eventId: 'evt-real-3',
        assetId: realAssetId,
        sessionId: 'sess-real-1',
        generation: 1,
        seq: 3,
        type: WATCH_EVENT_TYPE.WATCH_TICK,
        activeDeltaMs: 12_000,
        timestamp: 1_700_000_013_000
      },
      {
        eventId: 'evt-real-4',
        assetId: realAssetId,
        sessionId: 'sess-real-1',
        generation: 1,
        seq: 4,
        type: WATCH_EVENT_TYPE.WATCH_TICK,
        activeDeltaMs: 12_000,
        timestamp: 1_700_000_025_000
      }
    ]);

    assert.equal(realHistory.toVerifiedHistoryMap()[realAssetId].effectivePlayCount, 1);
    assert.equal(pilotHistory.toVerifiedHistoryMap()[realAssetId], undefined);

    const queue = buildPlaybackQueue(mappedReal.items, { mode: QUEUE_MODE.BALANCED, seed: 42 });
    assert.equal(queue.frozenItems.length, 1);
    assert.equal(queue.frozenItems[0].assetId, realAssetId);
  } finally {
    cleanupDir(realHistoryDir);
    cleanupDir(pilotHistoryDir);
  }
}

// 7. Stable persistent asset identity across all 7 lifecycle & isolation scenarios
{
  const storageDir = makeTempDir('real-trial-registry-');
  const rootADir = makeTempDir('real-trial-id-a-');
  const rootBDir = makeTempDir('real-trial-id-b-');
  try {
    const pA = toPosix(path.join(rootADir, 'a.mp4'));
    const pB = toPosix(path.join(rootADir, 'b.mp4'));
    const pC = toPosix(path.join(rootBDir, 'c.mp4'));
    const pD = toPosix(path.join(rootADir, 'd.mp4'));
    const pSameA = toPosix(path.join(rootADir, 'shared.mp4'));
    const pSameB = toPosix(path.join(rootBDir, 'shared.mp4'));

    const writeAndAdmit = (filePath, bytes, fill, mtimeSec, extra = {}) => {
      fs.writeFileSync(filePath, Buffer.alloc(bytes, fill));
      const t = new Date(mtimeSec * 1000);
      fs.utimesSync(filePath, t, t);
      const st = fs.statSync(filePath);
      return { allowed: true, sizeBytes: st.size, mtimeMs: st.mtimeMs, durationSeconds: 20, ...extra };
    };

    const admissions = {
      [pA]: writeAndAdmit(pA, 1024, 1, 1700000001),
      [pB]: writeAndAdmit(pB, 2048, 2, 1700000002),
      [pC]: writeAndAdmit(pC, 3072, 3, 1700000003),
      [pSameA]: writeAndAdmit(pSameA, 4096, 4, 1700000004, { oshash: 'same-weak-hash' }),
      [pSameB]: writeAndAdmit(pSameB, 4096, 4, 1700000004, { oshash: 'same-weak-hash' })
    };

    const idMap = (snap) => Object.fromEntries(
      snap.data.findScenes.scenes.map((s) => [s.files[0].path, { sceneId: s.id, fileId: s.files[0].id, assetId: `stash:${DEFAULT_REAL_MEDIA_TRIAL_INSTANCE_ID}:file:${s.files[0].id}` }])
    );

    const makeProv = (files, { rootBOnline = true } = {}) => createRealMediaTrialProvider({
      storageDir,
      config: {
        enabled: true,
        roots: [
          { rootId: 'rA', path: toPosix(rootADir), accessible: true },
          { rootId: 'rB', path: toPosix(rootBDir), accessible: rootBOnline }
        ],
        restrictedFiles: files,
        maxTrialItems: 10
      },
      existingAdmissionsByPath: admissions
    });

    // 7a. A/B/C initial vs reordered [C, A, B]
    const initIds = idMap(makeProv([pA, pB, pC]).stashSnapshotProvider());
    assert.ok(fs.existsSync(path.join(storageDir, REAL_MEDIA_ASSET_REGISTRY_FILENAME)));
    assert.ok(!initIds[pA].fileId.startsWith('real-trial-file-'));
    const reorderedIds = idMap(makeProv([pC, pA, pB]).stashSnapshotProvider());
    assert.deepEqual(reorderedIds[pA], initIds[pA]);
    assert.deepEqual(reorderedIds[pB], initIds[pB]);
    assert.deepEqual(reorderedIds[pC], initIds[pC]);

    // 7b. Delete A -> B/C identities preserved
    fs.unlinkSync(pA);
    delete admissions[pA];
    const afterDeleteIds = idMap(makeProv([pB, pC]).stashSnapshotProvider());
    assert.deepEqual(afterDeleteIds[pB], initIds[pB]);
    assert.deepEqual(afterDeleteIds[pC], initIds[pC]);

    // 7c. Add new video D -> D gets new fileId without shifting B/C
    admissions[pD] = writeAndAdmit(pD, 5120, 5, 1700000005);
    const afterAddIds = idMap(makeProv([pB, pC, pD]).stashSnapshotProvider());
    assert.deepEqual(afterAddIds[pB], initIds[pB]);
    assert.deepEqual(afterAddIds[pC], initIds[pC]);
    assert.ok(afterAddIds[pD] && afterAddIds[pD].fileId !== initIds[pB].fileId && afterAddIds[pD].fileId !== initIds[pC].fileId);

    // 7d. Root B offline & recovery -> exact fileId/assetId restored
    const offlineIds = idMap(makeProv([pB, pC, pD], { rootBOnline: false }).stashSnapshotProvider());
    assert.equal(offlineIds[pC], undefined);
    const recoveredIds = idMap(makeProv([pB, pC, pD], { rootBOnline: true }).stashSnapshotProvider());
    assert.deepEqual(recoveredIds[pC], initIds[pC]);

    // 7e. Same filename & weak hash in different roots -> distinct UNRESOLVED identities, never merged
    const sameNameSnap = makeProv([pSameA, pSameB]).stashSnapshotProvider();
    const sameIds = idMap(sameNameSnap);
    assert.notEqual(sameIds[pSameA].fileId, sameIds[pSameB].fileId);
    assert.ok(sameNameSnap.data.findScenes.scenes.every((s) => s.files[0].identityStatus === IDENTITY_STATUS.UNRESOLVED && s.files[0].logicalMediaKey === null));

    // 7f & 7g. Same path content replaced -> drifted first, then new assetId; prefs & watch history isolated
    const prefStore = createPreferenceStore({ storageDir });
    const histStore = createPersistentWatchHistoryStore({ storageDir, ledgerOptions: { effectiveThresholdMs: 5000, maxTickMs: 15000 } });
    const oldAssetId = initIds[pB].assetId;
    prefStore.setFavorite(oldAssetId, true);
    histStore.recordEvents([
      { eventId: 'iso-1', assetId: oldAssetId, sessionId: 's-iso', generation: 1, seq: 1, type: WATCH_EVENT_TYPE.OPEN, durationSeconds: 20, timestamp: 1000 },
      { eventId: 'iso-2', assetId: oldAssetId, sessionId: 's-iso', generation: 1, seq: 2, type: WATCH_EVENT_TYPE.WATCH_TICK, activeDeltaMs: 8000, durationSeconds: 20, timestamp: 9000 }
    ]);

    // Replace pB content without updating admission -> rejectedDrifted
    fs.writeFileSync(pB, Buffer.alloc(9999, 9));
    const driftedProv = makeProv([pB]);
    assert.equal(driftedProv.stashSnapshotProvider().data.findScenes.count, 0);
    assert.equal(driftedProv.diagnostics.rejectedDrifted.length, 1);

    // Re-admit pB with new attributes -> new fileId/assetId, zero preference/history bleed
    admissions[pB] = writeAndAdmit(pB, 9999, 9, 1700000099);
    const replacedProv = makeProv([pB, pSameA, pSameB]);
    const replacedSnap = replacedProv.stashSnapshotProvider();
    const replacedIds = idMap(replacedSnap);
    const newAssetId = replacedIds[pB].assetId;
    assert.notEqual(newAssetId, oldAssetId);

    const mapped = mapStashGraphQLResponse(replacedSnap, {
      instanceId: replacedProv.instanceId,
      rootAvailability: replacedProv.rootAvailability,
      verifiedHistoryByAssetId: histStore.toVerifiedHistoryMap(),
      verifiedPrefsByAssetId: prefStore.toExternalPreferencesByAssetId()
    });
    const newItem = mapped.items.find((i) => i.assetId === newAssetId);
    assert.equal(newItem.isFavorite, false);
    assert.equal(newItem.effectivePlayCount, 0);
    assert.equal(mapped.items.find((i) => i.assetId === sameIds[pSameA].assetId).isFavorite, false);
  } finally {
    cleanupDir(storageDir);
    cleanupDir(rootADir);
    cleanupDir(rootBDir);
  }
}

console.log('PASS: test-real-media-trial-provider.mjs (all assertions passed)');
