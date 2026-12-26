import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPilotRouter } from './src/server/pilot-router.mjs';

// Verifies that allowPairingFreeProbe in server.mjs never weakens pilot-router defaults
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vreconder-pairfree-test-'));
try {
  const router = createPilotRouter({
    enabled: true,
    storageDir: tmpDir,
    authorizedRoots: [tmpDir],
    enableTestHeaders: true
  });

  const makeMockRes = () => {
    const out = { status: 0, body: '' };
    return {
      out,
      writeHead(code) { out.status = code; },
      end(data) { out.body = String(data || ''); }
    };
  };
  const makeLanReq = (url, method = 'GET') => ({
    url,
    method,
    headers: { 'x-test-remote-addr': '192.168.110.53', 'x-test-transport': 'https' },
    socket: { remoteAddress: '192.168.110.53', encrypted: true }
  });

  // Unpaired LAN requests to management / catalog / non-probe video routes MUST remain 401
  for (const [pathname, method] of [
    ['/api/videos', 'GET'],
    ['/api/profiles/viewer', 'POST'],
    ['/api/media-root', 'POST'],
    ['/video', 'GET']
  ]) {
    const res = makeMockRes();
    const check = router.authorizeLegacyRoute(makeLanReq(pathname, method), res, pathname, true);
    assert.equal(check.allowed, false, `${pathname} must stay denied without pairing`);
    assert.equal(res.out.status, 401, `${pathname} must return 401`);
  }

  console.log('ALL 4/4 PAIRING-FREE SCOPE GUARD TESTS PASSED.');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
