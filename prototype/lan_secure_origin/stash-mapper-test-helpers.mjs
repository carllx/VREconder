import assert from 'node:assert/strict';

export const INSTANCE_ID = 'stash-v0.32.1-isolated';

export function assertCountClosure(mapped, queueSession = null) {
  const c = mapped.counts;
  assert.equal(c.inputFileRefs, c.preRejectedFileCount + c.expandedObservations, 'inputFileRefs closure');
  assert.equal(c.expandedObservations, c.emittedItems + c.quarantinedObservations, 'expandedObservations closure');
  assert.equal(
    mapped.quarantinedItems.length,
    c.sceneErrorCount + c.preRejectedFileCount + c.quarantinedGroups,
    'quarantinedItems closure'
  );
  assert.equal(c.emittedItems, mapped.items.length, 'emittedItems matches items.length');
  assert.ok(c.uniqueAssets <= c.emittedItems, 'uniqueAssets <= emittedItems');
  if (queueSession) {
    assert.ok(queueSession.frozenItems.length <= c.uniqueAssets, 'finalQueuedCount <= uniqueAssets');
  }
}
