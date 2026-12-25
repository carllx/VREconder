// ============================================================================
// Test Suite: PilotQueueClient (Smart Playback Queue Integration)
// ============================================================================
import assert from 'node:assert';
import { PilotQueueClient } from './src/media/pilot-queue-client.js';

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body;
    }
  };
}

async function runTests() {
  console.log('============================================================');
  console.log('🧪 RUNNING PILOT QUEUE CLIENT TEST SUITE');
  console.log('============================================================\n');

  // 1. Pilot disabled fallback (explicit false, 404, network error)
  {
    const clientFalse = new PilotQueueClient({
      fetchFn: async () => jsonResponse({ pilotEnabled: false }, 200)
    });
    const stFalse = await clientFalse.fetchPilotStatus();
    assert.strictEqual(stFalse.pilotEnabled, false);
    assert.strictEqual(clientFalse.pilotEnabled, false);

    const client404 = new PilotQueueClient({
      fetchFn: async () => jsonResponse({ error: 'Not found' }, 404)
    });
    const st404 = await client404.fetchPilotStatus();
    assert.strictEqual(st404.pilotEnabled, false);

    const clientNetErr = new PilotQueueClient({
      fetchFn: async () => { throw new Error('ECONNREFUSED'); }
    });
    const stErr = await clientNetErr.fetchPilotStatus();
    assert.strictEqual(stErr.pilotEnabled, false);
    console.log('✅ [PASS] 1. Pilot disabled fallback (false / 404 / network error)');
  }

  // 2. UNWATCHED_FIRST initial queue freeze & offline filtering & mapping
  {
    let serverOrder = [
      {
        assetId: 'ast-unwatched-1',
        filePath: '4K/unwatched_1.mp4',
        historyStatus: 'CONFIRMED_ZERO',
        effectivePlayCount: 0,
        accessible: true
      },
      {
        assetId: 'ast-offline-9',
        filePath: '4K/offline_9.mp4',
        historyStatus: 'CONFIRMED_ZERO',
        effectivePlayCount: 0,
        accessible: false,
        availabilityStatus: 'OFFLINE'
      },
      {
        assetId: 'ast-played-2',
        filePath: '4K/played_2.mp4',
        historyStatus: 'PLAYED',
        effectivePlayCount: 3,
        accessible: true
      }
    ];

    let fetchCount = 0;
    const client = new PilotQueueClient({
      fetchFn: async (url) => {
        fetchCount += 1;
        if (url.startsWith('/api/pilot/status')) {
          return jsonResponse({ pilotEnabled: true }, 200);
        }
        if (url.startsWith('/api/queue?mode=UNWATCHED_FIRST&seed=1')) {
          return jsonResponse({ ok: true, items: serverOrder }, 200);
        }
        return jsonResponse({ ok: false }, 404);
      }
    });

    const status = await client.fetchPilotStatus();
    assert.strictEqual(status.pilotEnabled, true);

    const initial = await client.loadFrozenQueue({ mode: 'UNWATCHED_FIRST', seed: 1 });
    assert.strictEqual(initial.ok, true);
    assert.strictEqual(initial.items.length, 2, 'Offline item must be excluded');
    assert.deepStrictEqual(
      initial.items.map(i => ({
        name: i.name,
        relPath: i.relPath,
        assetId: i.assetId,
        historyStatus: i.historyStatus,
        effectivePlayCount: i.effectivePlayCount
      })),
      [
        {
          name: 'unwatched_1.mp4',
          relPath: '4K/unwatched_1.mp4',
          assetId: 'ast-unwatched-1',
          historyStatus: 'CONFIRMED_ZERO',
          effectivePlayCount: 0
        },
        {
          name: 'played_2.mp4',
          relPath: '4K/played_2.mp4',
          assetId: 'ast-played-2',
          historyStatus: 'PLAYED',
          effectivePlayCount: 3
        }
      ]
    );

    // Simulate background history update on server (unwatched_1 is now PLAYED)
    serverOrder = [
      {
        assetId: 'ast-played-2',
        filePath: '4K/played_2.mp4',
        historyStatus: 'PLAYED',
        effectivePlayCount: 3,
        accessible: true
      },
      {
        assetId: 'ast-unwatched-1',
        filePath: '4K/unwatched_1.mp4',
        historyStatus: 'PLAYED',
        effectivePlayCount: 1,
        accessible: true
      }
    ];

    // Calling loadFrozenQueue again without force must NOT reorder/jump active queue
    const callsBefore = fetchCount;
    const secondLoad = await client.loadFrozenQueue({ mode: 'UNWATCHED_FIRST', seed: 1 });
    assert.strictEqual(secondLoad.ok, true);
    assert.strictEqual(fetchCount, callsBefore, 'Frozen queue must not re-fetch or reorder automatically');
    assert.deepStrictEqual(
      client.getFrozenQueue().map(i => i.assetId),
      ['ast-unwatched-1', 'ast-played-2'],
      'Active queue order must remain frozen'
    );
    console.log('✅ [PASS] 2. UNWATCHED_FIRST initial queue freeze & offline filtering');

    // 3. Explicit refreshQueue() rebuilds queue after watch history updates
    const clientWithRefresh = new PilotQueueClient({
      fetchFn: async (url, init) => {
        if (url === '/api/queue/refresh' && init?.method === 'POST') {
          return jsonResponse({ ok: true, items: serverOrder }, 200);
        }
        return jsonResponse({ ok: true, items: [serverOrder[1], serverOrder[0]] }, 200);
      }
    });
    await clientWithRefresh.loadFrozenQueue({ mode: 'UNWATCHED_FIRST', seed: 1 });
    assert.deepStrictEqual(
      clientWithRefresh.getFrozenQueue().map(i => i.assetId),
      ['ast-unwatched-1', 'ast-played-2']
    );

    const refreshed = await clientWithRefresh.refreshQueue();
    assert.strictEqual(refreshed.ok, true);
    assert.deepStrictEqual(
      clientWithRefresh.getFrozenQueue().map(i => i.assetId),
      ['ast-played-2', 'ast-unwatched-1'],
      'Explicit refreshQueue() must rebuild queue with updated history'
    );
    console.log('✅ [PASS] 3. Explicit refreshQueue() rebuilds queue after watch history updates');
  }

  // 4. Incomplete / rejected snapshot (ok: false / 4xx / 5xx) fails safely without crashing
  {
    const client = new PilotQueueClient({
      fetchFn: async (url) => {
        if (url.startsWith('/api/queue?')) {
          return jsonResponse({
            ok: true,
            items: [{ assetId: 'ast-safe-1', filePath: '4K/safe.mp4', accessible: true }]
          }, 200);
        }
        return jsonResponse({ ok: false, error: 'Snapshot incomplete' }, 200);
      }
    });

    const initial = await client.loadFrozenQueue();
    assert.strictEqual(initial.ok, true);
    assert.strictEqual(client.getFrozenQueue().length, 1);

    // Rejected ok:false on refresh preserves existing frozen queue
    const rejectedRefresh = await client.refreshQueue();
    assert.strictEqual(rejectedRefresh.ok, false);
    assert.strictEqual(client.getFrozenQueue().length, 1);
    assert.strictEqual(client.getFrozenQueue()[0].assetId, 'ast-safe-1');

    // 500 error on fresh client fails safely
    const client500 = new PilotQueueClient({
      fetchFn: async () => jsonResponse({ error: 'Internal Server Error' }, 500)
    });
    const res500 = await client500.loadFrozenQueue();
    assert.strictEqual(res500.ok, false);
    assert.strictEqual(client500.getFrozenQueue().length, 0);

    // 422 / ok:false on fresh client fails safely
    const clientRejected = new PilotQueueClient({
      fetchFn: async () => jsonResponse({ ok: false, rejected: true, reason: 'Partial catalog' }, 200)
    });
    const resRejected = await clientRejected.loadFrozenQueue();
    assert.strictEqual(resRejected.ok, false);
    assert.strictEqual(clientRejected.getFrozenQueue().length, 0);

    console.log('✅ [PASS] 4. Incomplete/rejected snapshot (ok: false / 4xx / 5xx) fails safely');
  }

  console.log('\n🎉 ALL PILOT QUEUE CLIENT TESTS PASSED!');
}

runTests().catch((err) => {
  console.error('❌ Test suite failed:', err);
  process.exit(1);
});
