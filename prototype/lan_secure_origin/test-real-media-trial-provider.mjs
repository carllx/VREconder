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
import { createPersistentWatchHistoryStore } from './src/telemetry/watch-history-persistence.mjs';
import { WATCH_EVENT_TYPE } from './src/telemetry/watch-history-ledger.mjs';
import { DEFAULT_PILOT_INSTANCE_ID } from './src/server/pilot-trial-catalog-provider.mjs';
import {
  createRealMediaTrialProvider,
  createRealMediaTrialStore,
  DEFAULT_REAL_MEDIA_TRIAL_INSTANCE_ID,
  REAL_MEDIA_REUSE_ASSESSMENT,
  REAL_MEDIA_TRIAL_CONFIG_FILENAME
} from './src/server/real-media-trial-provider.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

// 1. Reuse assessment & default constants
assert.equal(DEFAULT_REAL_MEDIA_TRIAL_INSTANCE_ID, 'vreconder-real-media-trial');
assert.notEqual(DEFAULT_REAL_MEDIA_TRIAL_INSTANCE_ID, DEFAULT_PILOT_INSTANCE_ID);
assert.ok(REAL_MEDIA_REUSE_ASSESSMENT.sharedCatalogContract.includes('transformCatalogRecords'));
assert.ok(REAL_MEDIA_REUSE_ASSESSMENT.mediaRootAndVideos.includes('/api/media-root'));
assert.ok(REAL_MEDIA_REUSE_ASSESSMENT.mediaRootAndVideos.includes('/api/videos'));
assert.ok(REAL_MEDIA_REUSE_ASSESSMENT.stashGraphqlContract.includes(ADAPTER_STATUS.HOLD_PENDING_SCHEMA_EVIDENCE));

// 2. Config persistence & restart restore (enabled: false by default)
{
  const storageDir = makeTempDir('real-trial-cfg-');
  try {
    const store1 = createRealMediaTrialStore({ storageDir });
    const initial = store1.getConfig();
    assert.equal(initial.enabled, false);
    assert.deepEqual(initial.roots, []);
    assert.deepEqual(initial.restrictedFiles, []);
    assert.equal(typeof initial.maxTrialItems, 'number');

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

    // Simulate process restart with new store instance
    const store2 = createRealMediaTrialStore({ storageDir });
    const restored = store2.getConfig();
    assert.deepEqual(restored, updated);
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
  assert.equal(readDirCalls, 0);
  assert.equal(probeCalls, 0);
  assert.equal(provider.diagnostics.isolatedNamespace, 'vreconder-real-media-trial');
}

// 4. Multi-root + restrictedFiles + maxTrialItems cap + no re-probing already-admitted files
{
  const probedPaths = [];
  const mockRootMap = {
    'M:/Mock/RootA': [
      { path: 'M:/Mock/RootA/alpha.mp4', size: 10000, duration: 60 },
      { path: 'M:/Mock/RootA/beta.mp4', size: 20000, duration: 90 },
      { path: 'M:/Mock/RootA/ignored_not_in_restricted.mp4', size: 30000, duration: 120 }
    ],
    'M:/Mock/RootB': [
      { path: 'M:/Mock/RootB/gamma.mp4', size: 40000, duration: 150 }
    ],
    'M:/Mock/OfflineRoot': [
      { path: 'M:/Mock/OfflineRoot/offline.mp4', size: 50000, duration: 180 }
    ]
  };

  const existingAdmissionsByPath = new Map([
    ['M:/Mock/RootA/alpha.mp4', { allowed: true, classification: 'VR_READY', matchedEnvelopeId: 'env-1' }]
  ]);

  const provider = createRealMediaTrialProvider({
    config: {
      enabled: true,
      roots: [
        { rootId: 'root-a', path: 'M:/Mock/RootA', accessible: true },
        { rootId: 'root-b', path: 'M:/Mock/RootB', accessible: true },
        { rootId: 'root-off', path: 'M:/Mock/OfflineRoot', accessible: false }
      ],
      restrictedFiles: [
        'M:/Mock/RootA/alpha.mp4',
        'M:/Mock/RootA/beta.mp4',
        'M:/Mock/RootB/gamma.mp4',
        'M:/Mock/OfflineRoot/offline.mp4'
      ],
      maxTrialItems: 2
    },
    existingAdmissionsByPath,
    readDirFn: (rootPath) => mockRootMap[rootPath] || [],
    probeFn: (entry) => probedPaths.push(entry.path)
  });

  assert.equal(provider.rootAvailability['root-a'].accessible, true);
  assert.equal(provider.rootAvailability['root-off'].accessible, false);

  const snapshot = provider.stashSnapshotProvider();
  assert.equal(snapshot.data.findScenes.count, 2);
  assert.equal(provider.diagnostics.totalConfiguredRoots, 3);
  assert.equal(provider.diagnostics.limitedItemCount, 2);
  assert.equal(provider.diagnostics.skippedReprobeCount, 1);
  assert.deepEqual(probedPaths, ['M:/Mock/RootA/beta.mp4']);

  const [scene1, scene2] = snapshot.data.findScenes.scenes;
  assert.equal(scene1.files[0].path, 'M:/Mock/RootA/alpha.mp4');
  assert.equal(scene1.files[0].alreadyAdmitted, true);
  assert.equal(scene2.files[0].path, 'M:/Mock/RootA/beta.mp4');
  assert.equal(scene2.files[0].alreadyAdmitted, false);
}

// 5. Explicit restrictedFiles without readDirFn + no path-only permanent identity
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

    // Record watch events only in realHistory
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

console.log('PASS: test-real-media-trial-provider.mjs (all assertions passed)');
