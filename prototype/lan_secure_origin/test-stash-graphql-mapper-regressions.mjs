/**
 * Regression & Snapshot Completeness Test Suite for Stash v0.32.1 GraphQL Mapper
 * Ticket 34.3 / Issue #36
 */

import assert from 'node:assert/strict';

import {
  mapStashGraphQLResponse,
  buildQueueFromStashSnapshot,
  QUEUE_MODE,
  HISTORY_STATUS,
  QUARANTINE_REASON
} from './src/catalog/stash-graphql-mapper.mjs';
import { INSTANCE_ID, assertCountClosure } from './stash-mapper-test-helpers.mjs';

function runGroupB_Regressions() {
  console.log('=== Group B Regressions (Reg 1 - Reg 9) ===');
  const baseRoots = {
    root_vr: { basePath: 'G:/Media/VR', accessible: true },
    root_vr_sub: { basePath: 'G:/Media/VR/Sub', accessible: true }
  };

  // Reg 1: Multi-Scene referencing the same VideoFile (identical -> deduplicated cleanly)
  {
    console.log('[Reg 1] Multi-Scene referencing same VideoFile');
    const sharedFile = { id: '50', path: 'G:/Media/VR/shared.mp4', size: 2048, duration: 30 };
    const payload = {
      findScenes: {
        count: 2,
        scenes: [
          { id: '201', files: [sharedFile] },
          { id: '202', files: [{ ...sharedFile }] }
        ]
      }
    };
    const mapped = mapStashGraphQLResponse(payload, { instanceId: INSTANCE_ID, rootAvailability: baseRoots });
    assert.equal(mapped.counts.inputScenes, 2);
    assert.equal(mapped.counts.declaredSceneCount, 2);
    assert.equal(mapped.counts.inputFileRefs, 2);
    assert.equal(mapped.counts.expandedObservations, 2);
    assert.equal(mapped.counts.preRejectedFileCount, 0);
    assert.equal(mapped.counts.sceneErrorCount, 0);
    assert.equal(mapped.counts.quarantinedGroups, 0);
    assert.equal(mapped.counts.quarantinedObservations, 0);
    assert.equal(mapped.counts.emittedItems, 2);
    assert.equal(mapped.counts.uniqueAssets, 1);
    const queue = buildQueueFromStashSnapshot(mapped, { mode: QUEUE_MODE.BALANCED, seed: 5 });
    assert.equal(queue.frozenItems.length, 1);
    assertCountClosure(mapped, queue);
  }

  // Reg 2 / Browser Defect 2: Multi-observation whole-group conflict quarantine
  {
    console.log('[Reg 2] Multi-observation whole-group conflict quarantine (Browser Defect 2)');
    const payload = {
      findScenes: {
        count: 2,
        scenes: [
          { id: '203', files: [{ id: '60', path: 'G:/Media/VR/x.mp4', size: 1000, duration: 10 }] },
          { id: '204', files: [{ id: '60', path: 'G:/Media/VR/x.mp4', size: 9999, duration: 10 }] }
        ]
      }
    };
    const mapped = mapStashGraphQLResponse(payload, { instanceId: INSTANCE_ID, rootAvailability: baseRoots });
    assert.equal(mapped.counts.expandedObservations, 2);
    assert.equal(mapped.counts.emittedItems, 0);
    assert.equal(mapped.counts.quarantinedGroups, 1);
    assert.equal(mapped.counts.quarantinedObservations, 2);
    assert.equal(mapped.counts.uniqueAssets, 0);
    assert.equal(mapped.items.length, 0);
    assert.equal(mapped.quarantinedItems.length, 1);
    assert.equal(mapped.quarantinedItems[0].reason, QUARANTINE_REASON.METADATA_CONFLICT);
    assert.equal(mapped.quarantinedItems[0].candidateCount, 2);
    assertCountClosure(mapped);
  }

  // Reg 3: Duplicate identical observations deduplication & count closure
  {
    console.log('[Reg 3] Duplicate identical observations deduplication & count closure');
    const fileObj = { id: '70', path: 'G:/Media/VR/dup.mp4', size: 512, duration: 5 };
    const payload = {
      findScenes: { count: 1, scenes: [{ id: '205', files: [fileObj, { ...fileObj }, { ...fileObj }] }] }
    };
    const mapped = mapStashGraphQLResponse(payload, { instanceId: INSTANCE_ID, rootAvailability: baseRoots });
    assert.equal(mapped.counts.inputFileRefs, 3);
    assert.equal(mapped.counts.expandedObservations, 3);
    assert.equal(mapped.counts.preRejectedFileCount, 0);
    assert.equal(mapped.counts.sceneErrorCount, 0);
    assert.equal(mapped.counts.quarantinedGroups, 0);
    assert.equal(mapped.counts.quarantinedObservations, 0);
    assert.equal(mapped.counts.emittedItems, 3);
    assert.equal(mapped.counts.uniqueAssets, 1);
    const queue = buildQueueFromStashSnapshot(mapped, { mode: QUEUE_MODE.BALANCED, seed: 7 });
    assert.equal(queue.frozenItems.length, 1);
    assertCountClosure(mapped, queue);
  }

  // Reg 4: GraphQL partial failure (errors.length > 0) MUST set isCompleteSnapshot === false and ok === false
  {
    console.log('[Reg 4] GraphQL partial failure sets ok=false & isCompleteSnapshot=false');
    const payload = {
      errors: [{ message: 'resolver timeout on scene 99' }],
      data: {
        findScenes: {
          count: 1,
          scenes: [{ id: '206', files: [{ id: '80', path: 'G:/Media/VR/ok.mp4', size: 100, duration: 10 }] }]
        }
      }
    };
    const mapped = mapStashGraphQLResponse(payload, { instanceId: INSTANCE_ID, rootAvailability: baseRoots });
    assert.equal(mapped.ok, false);
    assert.equal(mapped.isCompleteSnapshot, false);
    assert.equal(mapped.snapshotCompletenessReason, 'GRAPHQL_ERRORS');
    assert.equal(mapped.graphqlErrors.length, 1);
    assert.equal(mapped.items.length, 1);
    assertCountClosure(mapped);
    assert.throws(() => buildQueueFromStashSnapshot(mapped), /INCOMPLETE_STASH_SNAPSHOT/);
  }

  // Reg 5: Unknown root, overlapping roots (longest boundary match wins), and path boundary rejection
  {
    console.log('[Reg 5] Unknown root, overlapping roots (longest match), & path boundary rejection');
    const payload = { findScenes: { count: 1, scenes: [{ id: '207', files: [
      { id: '91', path: 'G:/Media/VR/Sub/nested.mp4', size: 100, duration: 10 },
      { id: '92', path: 'G:/Media/VR_extra/outside.mp4', size: 100, duration: 10 },
      { id: '93', path: 'Z:/Unknown/file.mp4', size: 100, duration: 10 }
    ] }] } };
    const mapped = mapStashGraphQLResponse(payload, { instanceId: INSTANCE_ID, rootAvailability: baseRoots });
    assert.equal(mapped.items.length, 1);
    assert.equal(mapped.items[0].assetId, `stash:${INSTANCE_ID}:file:91`);
    assert.equal(mapped.items[0].rootId, 'root_vr_sub');
    assert.equal(mapped.items[0].filePath, 'nested.mp4');
    assert.equal(mapped.quarantinedItems.length, 2);
    for (const q of mapped.quarantinedItems) {
      assert.equal(q.reason, QUARANTINE_REASON.OUTSIDE_AUTHORIZED_ROOT);
    }
  }

  // Reg 6: Missing/empty instanceId rejected
  {
    console.log('[Reg 6] Missing/empty instanceId rejected');
    const payload = { findScenes: { scenes: [] } };
    for (const badId of [undefined, null, '', '   ', 123]) {
      const mapped = mapStashGraphQLResponse(payload, { instanceId: badId, rootAvailability: baseRoots });
      assert.equal(mapped.ok, false);
      assert.equal(mapped.isCompleteSnapshot, false);
      assert.equal(mapped.items.length, 0);
      assert.equal(mapped.quarantinedItems[0].code, 'MISSING_INSTANCE_NAMESPACE');
    }
  }

  // Reg 7: Non-safe integers and abnormal numbers rejected
  {
    console.log('[Reg 7] Non-safe integers & abnormal numbers rejected');
    const payload = { findScenes: { count: 1, scenes: [{ id: '208', files: [
      { id: '701', path: 'G:/Media/VR/a.mp4', size: Number.MAX_SAFE_INTEGER + 1, duration: 10 },
      { id: '702', path: 'G:/Media/VR/b.mp4', size: 12.5, duration: 10 },
      { id: '703', path: 'G:/Media/VR/c.mp4', size: -1, duration: 10 },
      { id: '704', path: 'G:/Media/VR/d.mp4', size: 100, duration: Number.NaN },
      { id: '705', path: 'G:/Media/VR/e.mp4', size: 100, duration: Number.POSITIVE_INFINITY },
      { id: '706', path: 'G:/Media/VR/f.mp4', size: 100, duration: -5 }
    ] }] } };
    const mapped = mapStashGraphQLResponse(payload, { instanceId: INSTANCE_ID, rootAvailability: baseRoots });
    assert.equal(mapped.items.length, 0);
    assert.equal(mapped.counts.preRejectedFileCount, 6);
    assert.equal(mapped.quarantinedItems.length, 6);
    for (const q of mapped.quarantinedItems) {
      assert.equal(q.reason, QUARANTINE_REASON.INVALID_ATTRIBUTES);
    }
    assertCountClosure(mapped);
  }

  // Reg 8: Input scene/file order permutation produces identical deterministic output & #35 queue
  {
    console.log('[Reg 8] Input permutation produces identical deterministic output & #35 queue');
    const sA = { id: '301', files: [
      { id: '801', path: 'G:/Media/VR/1.mp4', size: 100, duration: 10 },
      { id: '802', path: 'G:/Media/VR/2.mp4', size: 200, duration: 20 }
    ] };
    const sB = { id: '302', files: [{ id: '803', path: 'G:/Media/VR/3.mp4', size: 300, duration: 30 }] };
    const mapped1 = mapStashGraphQLResponse({ findScenes: { count: 2, scenes: [sA, sB] } }, { instanceId: INSTANCE_ID, rootAvailability: baseRoots });
    const mapped2 = mapStashGraphQLResponse({ findScenes: { count: 2, scenes: [sB, { id: '301', files: [sA.files[1], sA.files[0]] }] } }, { instanceId: INSTANCE_ID, rootAvailability: baseRoots });
    assert.deepEqual(mapped1.items, mapped2.items);
    assert.deepEqual(mapped1.counts, mapped2.counts);
    const q1 = buildQueueFromStashSnapshot(mapped1, { mode: QUEUE_MODE.BALANCED, seed: 99 });
    const q2 = buildQueueFromStashSnapshot(mapped2, { mode: QUEUE_MODE.BALANCED, seed: 99 });
    assert.deepEqual(q1.frozenItems, q2.frozenItems);
  }

  // Reg 9: Strict CONFIRMED_ZERO vs UNKNOWN history distinction
  {
    console.log('[Reg 9] Strict CONFIRMED_ZERO vs UNKNOWN history distinction');
    const payload = { findScenes: { count: 1, scenes: [{ id: '303', files: [
      { id: '901', path: 'G:/Media/VR/cz.mp4', size: 100, duration: 10 },
      { id: '902', path: 'G:/Media/VR/unk.mp4', size: 100, duration: 10 }
    ] }] } };
    const mapped = mapStashGraphQLResponse(payload, {
      instanceId: INSTANCE_ID,
      rootAvailability: baseRoots,
      verifiedHistoryByAssetId: { [`stash:${INSTANCE_ID}:file:901`]: {
        hasVerifiedAssetHistory: true, historyStatus: HISTORY_STATUS.CONFIRMED_ZERO, effectivePlayCount: 0, totalWatchSeconds: 0, lastPlayedAt: null
      } }
    });
    const cz = mapped.items.find(i => i.assetId === `stash:${INSTANCE_ID}:file:901`);
    const unk = mapped.items.find(i => i.assetId === `stash:${INSTANCE_ID}:file:902`);
    assert.equal(cz.historyStatus, HISTORY_STATUS.CONFIRMED_ZERO);
    assert.equal(unk.historyStatus, HISTORY_STATUS.UNKNOWN);
  }
}

function runGroupC_SnapshotCompletenessAndMixedFaults() {
  console.log('=== Group C: Snapshot Completeness & Mixed-Fault Closure ===');
  const roots = { root_vr: { basePath: 'G:/Media/VR', accessible: true } };
  const s1 = { id: '401', files: [{ id: '1001', path: 'G:/Media/VR/1.mp4', size: 100, duration: 10 }] };
  const s2 = { id: '402', files: [{ id: '1002', path: 'G:/Media/VR/2.mp4', size: 200, duration: 20 }] };

  // C1: Browser Defect 1 (count: 7, scenes.length: 1, errors: [])
  {
    console.log('[C1] Browser Defect 1: incomplete scene page preserves diagnostic items but blocks queue');
    const mapped = mapStashGraphQLResponse(
      { errors: [], data: { findScenes: { count: 7, scenes: [s1] } } },
      { instanceId: INSTANCE_ID, rootAvailability: roots }
    );
    assert.equal(mapped.ok, true);
    assert.equal(mapped.isCompleteSnapshot, false);
    assert.equal(mapped.snapshotCompletenessReason, 'INCOMPLETE_SCENE_PAGE');
    assert.equal(mapped.items.length, 1);
    assertCountClosure(mapped);
    assert.throws(() => buildQueueFromStashSnapshot(mapped), /INCOMPLETE_STASH_SNAPSHOT/);
  }

  // C2: count > scenes.length, count === scenes.length, count < scenes.length
  {
    console.log('[C2] Scene count comparison: > (incomplete), === (complete), < (mismatch)');
    const gt = mapStashGraphQLResponse({ findScenes: { count: 2, scenes: [s1] } }, { instanceId: INSTANCE_ID, rootAvailability: roots });
    const eq = mapStashGraphQLResponse({ findScenes: { count: 1, scenes: [s1] } }, { instanceId: INSTANCE_ID, rootAvailability: roots });
    const lt = mapStashGraphQLResponse({ findScenes: { count: 1, scenes: [s1, s2] } }, { instanceId: INSTANCE_ID, rootAvailability: roots });
    assert.equal(gt.isCompleteSnapshot, false);
    assert.equal(gt.snapshotCompletenessReason, 'INCOMPLETE_SCENE_PAGE');
    assert.equal(eq.isCompleteSnapshot, true);
    assert.equal(eq.snapshotCompletenessReason, 'COMPLETE');
    assert.equal(lt.isCompleteSnapshot, false);
    assert.equal(lt.snapshotCompletenessReason, 'SCENE_COUNT_MISMATCH');
    assert.throws(() => buildQueueFromStashSnapshot(lt), /INCOMPLETE_STASH_SNAPSHOT/);
  }

  // C3: Missing / invalid count -> MISSING_OR_INVALID_SCENE_COUNT
  {
    console.log('[C3] Missing/invalid count rejected as MISSING_OR_INVALID_SCENE_COUNT');
    for (const badCount of [undefined, null, -1, 1.5, '7']) {
      const findScenes = badCount === undefined ? { scenes: [s1] } : { count: badCount, scenes: [s1] };
      const mapped = mapStashGraphQLResponse({ findScenes }, { instanceId: INSTANCE_ID, rootAvailability: roots });
      assert.equal(mapped.isCompleteSnapshot, false);
      assert.equal(mapped.snapshotCompletenessReason, 'MISSING_OR_INVALID_SCENE_COUNT');
      assert.equal(mapped.counts.declaredSceneCount, null);
      assert.throws(() => buildQueueFromStashSnapshot(mapped), /INCOMPLETE_STASH_SNAPSHOT/);
    }
  }

  // C4: Empty library (count: 0, scenes: []) vs incomplete empty page (count: 5, scenes: [])
  {
    console.log('[C4] Empty library (COMPLETE) vs incomplete empty page (INCOMPLETE_SCENE_PAGE)');
    const emptyLib = mapStashGraphQLResponse({ findScenes: { count: 0, scenes: [] } }, { instanceId: INSTANCE_ID, rootAvailability: roots });
    assert.equal(emptyLib.isCompleteSnapshot, true);
    assert.equal(emptyLib.snapshotCompletenessReason, 'COMPLETE');
    const q = buildQueueFromStashSnapshot(emptyLib, { mode: QUEUE_MODE.BALANCED, seed: 1 });
    assert.equal(q.frozenItems.length, 0);
    assertCountClosure(emptyLib, q);

    const emptyPage = mapStashGraphQLResponse({ findScenes: { count: 5, scenes: [] } }, { instanceId: INSTANCE_ID, rootAvailability: roots });
    assert.equal(emptyPage.isCompleteSnapshot, false);
    assert.equal(emptyPage.snapshotCompletenessReason, 'INCOMPLETE_SCENE_PAGE');
    assert.throws(() => buildQueueFromStashSnapshot(emptyPage), /INCOMPLETE_STASH_SNAPSHOT/);
  }

  // C5: Multi-group conflict mixed with valid normal records
  {
    console.log('[C5] Multi-group conflicts mixed with valid records preserve exact count closure');
    const mapped = mapStashGraphQLResponse({
      findScenes: {
        count: 3,
        scenes: [
          { id: '410', files: [
            { id: 'c1', path: 'G:/Media/VR/c1.mp4', size: 100, duration: 10 },
            { id: 'c2', path: 'G:/Media/VR/c2.mp4', size: 200, duration: 20 },
            { id: 'ok1', path: 'G:/Media/VR/ok1.mp4', size: 300, duration: 30 }
          ] },
          { id: '411', files: [
            { id: 'c1', path: 'G:/Media/VR/c1.mp4', size: 999, duration: 10 },
            { id: 'c2', path: 'G:/Media/VR/c2.mp4', size: 888, duration: 20 },
            { id: 'ok2', path: 'G:/Media/VR/ok2.mp4', size: 400, duration: 40 }
          ] },
          { id: '412', files: [{ id: 'c2', path: 'G:/Media/VR/c2.mp4', size: 777, duration: 20 }] }
        ]
      }
    }, { instanceId: INSTANCE_ID, rootAvailability: roots });
    assert.equal(mapped.counts.quarantinedGroups, 2);
    assert.equal(mapped.counts.quarantinedObservations, 5);
    assert.equal(mapped.counts.emittedItems, 2);
    assert.equal(mapped.counts.uniqueAssets, 2);
    assertCountClosure(mapped);
  }

  // C6: Invalid Scene (null / missing files) mixed with invalid File (size: -1 / duration: NaN)
  {
    console.log('[C6] Invalid scenes mixed with invalid files -> SCENE_STRUCTURAL_ERRORS');
    const mapped = mapStashGraphQLResponse({
      findScenes: {
        count: 3,
        scenes: [
          null,
          { id: '420' },
          { id: '421', files: [
            { id: 'bad1', path: 'G:/Media/VR/b1.mp4', size: -1, duration: 10 },
            { id: 'bad2', path: 'G:/Media/VR/b2.mp4', size: 100, duration: Number.NaN },
            { id: 'good1', path: 'G:/Media/VR/g1.mp4', size: 100, duration: 10 }
          ] }
        ]
      }
    }, { instanceId: INSTANCE_ID, rootAvailability: roots });
    assert.equal(mapped.counts.sceneErrorCount, 2);
    assert.equal(mapped.counts.preRejectedFileCount, 2);
    assert.equal(mapped.counts.emittedItems, 1);
    assert.equal(mapped.isCompleteSnapshot, false);
    assert.equal(mapped.snapshotCompletenessReason, 'SCENE_STRUCTURAL_ERRORS');
    assertCountClosure(mapped);
    assert.throws(() => buildQueueFromStashSnapshot(mapped), /INCOMPLETE_STASH_SNAPSHOT/);
  }
}

runGroupB_Regressions();
runGroupC_SnapshotCompletenessAndMixedFaults();
console.log('✅ ALL STASH GRAPHQL MAPPER REGRESSION & COMPLETENESS TESTS PASSED!');