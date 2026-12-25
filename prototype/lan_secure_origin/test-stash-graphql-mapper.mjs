/**
 * Offline Replay & Anomaly Test Suite for Stash v0.32.1 GraphQL Mapper
 * Ticket 34.3 / Issue #36
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  mapStashGraphQLResponse,
  buildQueueFromStashSnapshot,
  parseStrictPreferenceBoolean,
  QUEUE_MODE,
  HISTORY_STATUS,
  IDENTITY_STATUS,
  QUARANTINE_REASON
} from './src/catalog/stash-graphql-mapper.mjs';
import { INSTANCE_ID, assertCountClosure } from './stash-mapper-test-helpers.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'stash-v0.32.1');

function loadFixture(name) {
  return JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8'));
}

function makeRoots(opts = {}) {
  return {
    root_a: { basePath: '<EXP_ROOT>\\media_root_a', accessible: opts.rootA ?? true },
    root_b: { basePath: '<EXP_ROOT>\\media_root_b', accessible: opts.rootB ?? true }
  };
}

function runGroupA_RealResponseReplay() {
  console.log('=== Group A: Stash v0.32.1 Real-Response Replay ===');
  const initialScenes = loadFixture('initial_findScenes.json');
  const finalScenes = loadFixture('final_findScenes.json');
  const initialFolders = loadFixture('initial_findFolders.json');

  // A1: Initial snapshot & folder fixture verification (T1, T4)
  {
    console.log('[A1] Initial snapshot replay + findFolders root structure (T1, T4)');
    assert.equal(initialFolders.findFolders.count, 4);
    const rootFolders = initialFolders.findFolders.folders.filter(f => f.parent_folder === null);
    assert.equal(rootFolders.length, 2);

    const mapped = mapStashGraphQLResponse(initialScenes, {
      instanceId: INSTANCE_ID,
      rootAvailability: makeRoots()
    });
    assert.equal(mapped.ok, true);
    assert.equal(mapped.isCompleteSnapshot, true);
    assert.equal(mapped.snapshotCompletenessReason, 'COMPLETE');
    assert.deepEqual(mapped.counts, {
      inputScenes: 7,
      declaredSceneCount: 7,
      inputFileRefs: 7,
      expandedObservations: 7,
      preRejectedFileCount: 0,
      sceneErrorCount: 0,
      quarantinedGroups: 0,
      quarantinedObservations: 0,
      emittedItems: 7,
      uniqueAssets: 7
    });
    assertCountClosure(mapped);

    const nestedItem = mapped.items.find(i => i.assetId === `stash:${INSTANCE_ID}:file:1`);
    assert.equal(nestedItem.rootId, 'root_a');
    assert.equal(nestedItem.filePath, '<EXP_ROOT>/media_root_a/nested/t4_nested.mp4');
  }

  // A2: Multi-file Scene expansion & primary file reorder resilience (T2, T7)
  {
    console.log('[A2] Multi-file Scene 8 expansion & T7 reorder resilience (T2, T7)');
    const mapped = mapStashGraphQLResponse(finalScenes, {
      instanceId: INSTANCE_ID,
      rootAvailability: makeRoots()
    });
    const file3 = mapped.items.find(i => i.assetId === `stash:${INSTANCE_ID}:file:3`);
    const file4 = mapped.items.find(i => i.assetId === `stash:${INSTANCE_ID}:file:4`);
    assert.ok(file3 && file4, 'Both files of Scene 8 must expand to distinct VideoFile assetIds');
    assert.equal(mapped.items.find(i => i.assetId === `stash:${INSTANCE_ID}:file:8`), undefined);
    assert.equal(file3.filePath, '<EXP_ROOT>/media_root_a/t2_part1.mp4');
    assert.equal(file4.filePath, '<EXP_ROOT>/media_root_a/t2_part2.mp4');
    assert.equal(file4.fileSize, 6461);
  }

  // A3: Same filename + same size across distinct roots remain distinct (T3)
  {
    console.log('[A3] Same filename & size across roots remain distinct UNRESOLVED assets (T3)');
    const mapped = mapStashGraphQLResponse(finalScenes, {
      instanceId: INSTANCE_ID,
      rootAvailability: makeRoots()
    });
    const f5 = mapped.items.find(i => i.assetId === `stash:${INSTANCE_ID}:file:5`);
    const f6 = mapped.items.find(i => i.assetId === `stash:${INSTANCE_ID}:file:6`);
    assert.ok(f5 && f6);
    assert.equal(f5.rootId, 'root_a');
    assert.equal(f6.rootId, 'root_b');
    assert.equal(f5.fileSize, 3061);
    assert.equal(f6.fileSize, 3061);
    assert.equal(f5.identityStatus, IDENTITY_STATUS.UNRESOLVED);
    assert.equal(f6.identityStatus, IDENTITY_STATUS.UNRESOLVED);
    assert.equal(f5.logicalMediaKey, null);
    assert.equal(f6.logicalMediaKey, null);
  }

  // A4: Scene-level play history is ignored without verified file-level history (T5, T6)
  {
    console.log('[A4] Scene-level play_count/last_played_at ignored -> UNKNOWN (T5, T6)');
    const mapped = mapStashGraphQLResponse(finalScenes, {
      instanceId: INSTANCE_ID,
      rootAvailability: makeRoots()
    });
    const f2 = mapped.items.find(i => i.assetId === `stash:${INSTANCE_ID}:file:2`);
    assert.equal(f2.historyStatus, HISTORY_STATUS.UNKNOWN);
    assert.equal(f2.effectivePlayCount, 0);
    assert.equal(f2.totalWatchSeconds, 0);
    assert.equal(f2.lastPlayedAt, null);
  }

  // A5: Stash tags, rating100, and custom_fields never leak into preferences (T10)
  {
    console.log('[A5] Stash rating100/tags/custom_fields never inherited as prefs (T10)');
    const mapped = mapStashGraphQLResponse(finalScenes, {
      instanceId: INSTANCE_ID,
      rootAvailability: makeRoots()
    });
    const f2 = mapped.items.find(i => i.assetId === `stash:${INSTANCE_ID}:file:2`);
    assert.equal(f2.isFavorite, false);
    assert.equal(f2.isDisliked, false);
  }

  // A6: Offline root resilience preserves items with accessible: false (T8)
  {
    console.log('[A6] Offline root_b preserves file:6 with accessible: false (T8)');
    const mapped = mapStashGraphQLResponse(finalScenes, {
      instanceId: INSTANCE_ID,
      rootAvailability: makeRoots({ rootA: true, rootB: false })
    });
    assert.equal(mapped.counts.emittedItems, 7);
    assert.equal(mapped.counts.quarantinedObservations, 0);
    const f6 = mapped.items.find(i => i.assetId === `stash:${INSTANCE_ID}:file:6`);
    const f1 = mapped.items.find(i => i.assetId === `stash:${INSTANCE_ID}:file:1`);
    assert.equal(f6.accessible, false);
    assert.equal(f1.accessible, true);
  }

  // A7: Move/rename retains VideoFile.id & updates root/scopedPath + #35 queue count closure (T9)
  {
    console.log('[A7] Move/rename identity stability (T9) & count closure with #35 queue');
    const initMapped = mapStashGraphQLResponse(initialScenes, {
      instanceId: INSTANCE_ID,
      rootAvailability: makeRoots()
    });
    const finalMapped = mapStashGraphQLResponse(finalScenes, {
      instanceId: INSTANCE_ID,
      rootAvailability: makeRoots(),
      verifiedPrefsByAssetId: {
        [`stash:${INSTANCE_ID}:file:5`]: { isDisliked: true },
        [`stash:${INSTANCE_ID}:file:2`]: { isFavorite: true }
      }
    });

    const f7Before = initMapped.items.find(i => i.assetId === `stash:${INSTANCE_ID}:file:7`);
    const f7After = finalMapped.items.find(i => i.assetId === `stash:${INSTANCE_ID}:file:7`);
    assert.equal(f7Before.rootId, 'root_b');
    assert.equal(f7Before.filePath, '<EXP_ROOT>/media_root_b/t9_move_test.mp4');
    assert.equal(f7After.rootId, 'root_a');
    assert.equal(f7After.filePath, '<EXP_ROOT>/media_root_a/moved_sub/t9_renamed_moved.mp4');

    const queue = buildQueueFromStashSnapshot(finalMapped, { mode: QUEUE_MODE.BALANCED, seed: 42 });
    assert.deepEqual(finalMapped.counts, {
      inputScenes: 6,
      declaredSceneCount: 6,
      inputFileRefs: 7,
      expandedObservations: 7,
      preRejectedFileCount: 0,
      sceneErrorCount: 0,
      quarantinedGroups: 0,
      quarantinedObservations: 0,
      emittedItems: 7,
      uniqueAssets: 7
    });
    const finalQueuedCount = queue.frozenItems.length;
    assert.equal(finalQueuedCount, 6);
    assert.ok(!queue.frozenItems.some(i => i.assetId === `stash:${INSTANCE_ID}:file:5`));
    assertCountClosure(finalMapped, queue);
  }
}

function runGroupB_SyntheticEdgeCases() {
  console.log('=== Group B-Edge: Synthetic Edge Cases ===');
  const baseRoots = {
    root_vr: { basePath: 'G:/Media/VR', accessible: true },
    root_vr_sub: { basePath: 'G:/Media/VR/Sub', accessible: true }
  };

  // B-Edge 1: Path traversal & outside-root rejection + no raw path leakage
  {
    console.log('[B-Edge 1] Path traversal & outside-root rejection without leakage');
    const payload = { findScenes: { count: 1, scenes: [{ id: '10', files: [
      { id: '101', path: 'G:/Media/VR/../../secret.mp4', size: 100, duration: 10 },
      { id: '102', path: 'H:/Private/secret.mp4', size: 100, duration: 10 }
    ] }] } };
    const mapped = mapStashGraphQLResponse(payload, { instanceId: INSTANCE_ID, rootAvailability: baseRoots });
    assert.equal(mapped.items.length, 0);
    assert.equal(mapped.quarantinedItems.length, 2);
    for (const q of mapped.quarantinedItems) {
      assert.ok([QUARANTINE_REASON.PATH_TRAVERSAL_RISK, QUARANTINE_REASON.OUTSIDE_AUTHORIZED_ROOT].includes(q.reason));
      assert.ok(!q.details.includes('secret') && !q.details.includes('H:/Private'));
    }
  }

  // B-Edge 2: Query token redaction
  {
    console.log('[B-Edge 2] Query token redaction in scopedPath');
    const payload = { findScenes: { count: 1, scenes: [{ id: '11', files: [
      { id: '111', path: 'G:/Media/VR/clip.mp4?token=secret123', size: 100, duration: 10 }
    ] }] } };
    const mapped = mapStashGraphQLResponse(payload, { instanceId: INSTANCE_ID, rootAvailability: baseRoots });
    assert.equal(mapped.items.length, 1);
    assert.equal(mapped.items[0].filePath, 'clip.mp4');
  }

  // B-Edge 3: Strict preference boolean validation
  {
    console.log('[B-Edge 3] parseStrictPreferenceBoolean rejects loose/coercible types');
    for (const okVal of [true, false, undefined, null]) assert.equal(parseStrictPreferenceBoolean(okVal).valid, true);
    for (const bad of [0, 1, '0', 'false', 'true', {}, []]) assert.equal(parseStrictPreferenceBoolean(bad).valid, false);
    const payload = { findScenes: { count: 1, scenes: [{ id: '12', files: [{ id: '121', path: 'G:/Media/VR/a.mp4', size: 100, duration: 10 }] }] } };
    const mapped = mapStashGraphQLResponse(payload, {
      instanceId: INSTANCE_ID,
      rootAvailability: baseRoots,
      verifiedPrefsByAssetId: { [`stash:${INSTANCE_ID}:file:121`]: { isDisliked: '0' } }
    });
    assert.equal(mapped.items.length, 0);
    assert.equal(mapped.counts.preRejectedFileCount, 1);
    assert.equal(mapped.quarantinedItems[0].reason, QUARANTINE_REASON.INVALID_ATTRIBUTES);
    assertCountClosure(mapped);
  }

  // B-Edge 4: PLAYED with non-positive count falls back to UNKNOWN with null lastPlayedAt
  {
    console.log('[B-Edge 4] PLAYED with 0 count falls back to UNKNOWN');
    const assetId = `stash:${INSTANCE_ID}:file:131`;
    const payload = { findScenes: { count: 1, scenes: [{ id: '13', files: [{ id: '131', path: 'G:/Media/VR/b.mp4', size: 100, duration: 10 }] }] } };
    const mapped = mapStashGraphQLResponse(payload, {
      instanceId: INSTANCE_ID,
      rootAvailability: baseRoots,
      verifiedHistoryByAssetId: { [assetId]: {
        hasVerifiedAssetHistory: true, historyStatus: HISTORY_STATUS.PLAYED, effectivePlayCount: 0, lastPlayedAt: '2026-12-25T10:00:00Z'
      } }
    });
    assert.equal(mapped.items[0].historyStatus, HISTORY_STATUS.UNKNOWN);
    assert.equal(mapped.items[0].effectivePlayCount, 0);
    assert.equal(mapped.items[0].lastPlayedAt, null);
  }

  // B-Edge 5: logicalMediaKey defaults UNRESOLVED, becomes RESOLVED when verified
  {
    console.log('[B-Edge 5] logicalMediaKey UNRESOLVED default vs verified RESOLVED');
    const assetId = `stash:${INSTANCE_ID}:file:141`;
    const payload = { findScenes: { count: 1, scenes: [{ id: '14', files: [{ id: '141', path: 'G:/Media/VR/c.mp4', size: 100, duration: 10 }] }] } };
    const mapped = mapStashGraphQLResponse(payload, {
      instanceId: INSTANCE_ID, rootAvailability: baseRoots, verifiedLogicalKeyByAssetId: { [assetId]: 'logical-key-141' }
    });
    assert.equal(mapped.items[0].identityStatus, IDENTITY_STATUS.RESOLVED);
    assert.equal(mapped.items[0].logicalMediaKey, 'logical-key-141');
  }

  // B-Edge 6: buildQueueFromStashSnapshot input guard & FAVORITES mode
  {
    console.log('[B-Edge 6] buildQueueFromStashSnapshot guard & FAVORITES mode');
    assert.throws(() => buildQueueFromStashSnapshot(null), TypeError);
    assert.throws(() => buildQueueFromStashSnapshot({}), TypeError);
    const payload = { findScenes: { count: 1, scenes: [{ id: '15', files: [
      { id: '151', path: 'G:/Media/VR/fav.mp4', size: 100, duration: 10 },
      { id: '152', path: 'G:/Media/VR/reg.mp4', size: 100, duration: 10 }
    ] }] } };
    const mapped = mapStashGraphQLResponse(payload, {
      instanceId: INSTANCE_ID,
      rootAvailability: baseRoots,
      verifiedPrefsByAssetId: { [`stash:${INSTANCE_ID}:file:151`]: { isFavorite: true } }
    });
    const favQueue = buildQueueFromStashSnapshot(mapped, { mode: QUEUE_MODE.FAVORITES, seed: 1 });
    assert.equal(favQueue.frozenItems.length, 1);
    assert.equal(favQueue.frozenItems[0].assetId, `stash:${INSTANCE_ID}:file:151`);
  }
}

runGroupA_RealResponseReplay();
runGroupB_SyntheticEdgeCases();
console.log('✅ ALL STASH GRAPHQL MAPPER REPLAY & EDGE TESTS PASSED!');
