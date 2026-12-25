// ============================================================
// Issue #29: Offline HTTP :8080 & HTTPS :8443 Request-Context
// Integration Tests against lan-authority-policy.mjs
// ============================================================
import assert from 'node:assert/strict';
import {
  ACTOR_ROLE,
  CAPABILITY,
  resolveActorRole,
  evaluateLanAuthority,
  sanitizeForClientExposure,
  checkResponseExposurePolicy
} from './src/server/lan-authority-policy.mjs';

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  [PASS] ${name}`);
    passed++;
  } catch (err) {
    console.error(`  [FAIL] ${name}: ${err.message}`);
    failed++;
  }
}

const NOW = 1_750_000_000_000;

function createPolicyState() {
  return {
    now: NOW,
    sessions: new Map([
      ['iphone-paired-sess-1', { deviceId: 'iphone-16-pro', expiresAt: NOW + 120_000, revoked: false }],
      ['iphone-expired-sess', { deviceId: 'iphone-old', expiresAt: NOW - 1_000, revoked: false }],
      ['iphone-boundary-sess', { deviceId: 'iphone-edge', expiresAt: NOW, revoked: false }],
      ['iphone-revoked-flag', { deviceId: 'iphone-rev1', expiresAt: NOW + 120_000, revoked: true }],
      ['iphone-revoked-set', { deviceId: 'iphone-rev2', expiresAt: NOW + 120_000, revoked: false }]
    ]),
    revokedSessionIds: new Set(['iphone-revoked-set']),
    validProbeNonces: new Map([
      ['probe-nonce-fresh', { expiresAt: NOW + 30_000, used: false }],
      ['probe-nonce-used', { expiresAt: NOW + 30_000, used: true }],
      ['probe-nonce-expired', { expiresAt: NOW - 500, used: false }]
    ])
  };
}

const ENDPOINT_ROUTES = Object.freeze([
  { method: 'GET', path: '/ca.crt', capability: CAPABILITY.ONBOARDING_CA },
  { method: 'POST', path: '/api/pairing/exchange', capability: CAPABILITY.PAIRING_EXCHANGE },
  { method: 'GET', path: '/video?path=studio%2Fclip.mp4', capability: CAPABILITY.PLAYBACK_READ_STREAM },
  { method: 'POST', path: '/api/watch-history/events', capability: CAPABILITY.PLAYBACK_EVENT_REPORT },
  { method: 'PUT', path: '/api/preferences/stereo', capability: CAPABILITY.PREFERENCE_WRITE },
  { method: 'POST', path: '/api/calibration/probe-evidence', capability: CAPABILITY.CALIBRATION_EVIDENCE_SUBMIT },
  { method: 'POST', path: '/api/calibration/promote-truth', capability: CAPABILITY.CALIBRATION_TRUTH_PROMOTE },
  { method: 'POST', path: '/api/admin/roots-and-catalog', capability: CAPABILITY.ROOT_AND_CATALOG_ADMIN },
  { method: 'POST', path: '/api/admin/system', capability: CAPABILITY.SYSTEM_ADMIN }
]);

function simulateHttpRequest({
  transport,
  port,
  remoteAddress,
  headers = {},
  method = 'GET',
  path = '/',
  capability,
  sessionToken,
  probeNonce,
  body = null
}, policyState) {
  const requestContext = {
    transport,
    port,
    remoteAddress,
    headers,
    method,
    path,
    capability,
    sessionToken,
    probeNonce,
    now: policyState.now
  };
  const actor = resolveActorRole(requestContext, policyState);
  const decision = evaluateLanAuthority(requestContext, policyState);
  return { actor, decision, body };
}

console.log('=== RUNNING ISSUE #29 OFFLINE REQUEST INTEGRATION TESTS ===\n');

// ------------------------------------------------------------
// 1. PC Loopback Admin (127.0.0.1, ::1, and X-Forwarded-For spoofing)
// ------------------------------------------------------------
test('1a. PC loopback (127.0.0.1 & ::1) allowed all endpoints on HTTPS :8443', () => {
  const state = createPolicyState();
  for (const loopbackIp of ['127.0.0.1', '::1']) {
    for (const route of ENDPOINT_ROUTES) {
      const { actor, decision } = simulateHttpRequest({
        transport: 'https',
        port: 8443,
        remoteAddress: loopbackIp,
        method: route.method,
        path: route.path,
        capability: route.capability,
        headers: { host: '127.0.0.1:8443' }
      }, state);
      assert.equal(actor.actorRole, ACTOR_ROLE.PC_LOOPBACK_ADMIN, `${loopbackIp} ${route.path}`);
      assert.equal(decision.allowed, true, `${loopbackIp} should allow ${route.capability}`);
      assert.equal(decision.constraints.stripStashCredentials, false);
    }
  }
});

test('1b. PC loopback on HTTP :8080 is restricted strictly to CA onboarding', () => {
  const state = createPolicyState();
  for (const route of ENDPOINT_ROUTES) {
    const { decision } = simulateHttpRequest({
      transport: 'http',
      port: 8080,
      remoteAddress: '127.0.0.1',
      method: route.method,
      path: route.path,
      capability: route.capability
    }, state);
    if (route.capability === CAPABILITY.ONBOARDING_CA) {
      assert.equal(decision.allowed, true);
    } else {
      assert.equal(decision.allowed, false, `HTTP :8080 must deny ${route.capability}`);
      assert.equal(decision.reason, 'HTTP_NON_ONBOARDING_DENIED');
    }
  }
});

test('1c. X-Forwarded-For / Forwarded / X-Real-IP / Host spoofing from LAN is blocked', () => {
  const state = createPolicyState();
  const spoofedHeaders = {
    'x-forwarded-for': '127.0.0.1, ::1',
    forwarded: 'for=127.0.0.1;proto=https',
    'x-real-ip': '127.0.0.1',
    host: 'localhost:8443'
  };

  const unpairedAdmin = simulateHttpRequest({
    transport: 'https',
    port: 8443,
    remoteAddress: '192.168.1.42',
    headers: spoofedHeaders,
    method: 'POST',
    path: '/api/admin/roots-and-catalog',
    capability: CAPABILITY.ROOT_AND_CATALOG_ADMIN
  }, state);
  assert.equal(unpairedAdmin.actor.actorRole, ACTOR_ROLE.UNPAIRED_DEVICE);
  assert.equal(unpairedAdmin.decision.allowed, false);
  assert.equal(unpairedAdmin.decision.diagnostics.ignoredForwardingHeaders, true);

  const pairedAdmin = simulateHttpRequest({
    transport: 'https',
    port: 8443,
    remoteAddress: '192.168.1.42',
    sessionToken: 'iphone-paired-sess-1',
    headers: spoofedHeaders,
    method: 'POST',
    path: '/api/admin/system',
    capability: CAPABILITY.SYSTEM_ADMIN
  }, state);
  assert.equal(pairedAdmin.actor.actorRole, ACTOR_ROLE.PAIRED_DEVICE);
  assert.equal(pairedAdmin.decision.allowed, false);
  assert.equal(pairedAdmin.decision.reason, 'ADMIN_CAPABILITY_DENIED_FOR_PAIRED_DEVICE');
});

// ------------------------------------------------------------
// 2. Paired iPhone Headset Permissions & Constraints
// ------------------------------------------------------------
test('2a. Paired iPhone allowed playback stream and watch-history event reporting on HTTPS :8443', () => {
  const state = createPolicyState();
  const streamRes = simulateHttpRequest({
    transport: 'https',
    port: 8443,
    remoteAddress: '192.168.1.88',
    sessionToken: 'iphone-paired-sess-1',
    method: 'GET',
    path: '/video?path=studio%2Fclip.mp4',
    capability: CAPABILITY.PLAYBACK_READ_STREAM
  }, state);
  assert.equal(streamRes.decision.allowed, true);
  assert.equal(streamRes.decision.actorRole, ACTOR_ROLE.PAIRED_DEVICE);
  assert.equal(streamRes.decision.constraints.stripStashCredentials, true);

  const historyRes = simulateHttpRequest({
    transport: 'https',
    port: 8443,
    remoteAddress: '192.168.1.88',
    sessionToken: 'iphone-paired-sess-1',
    method: 'POST',
    path: '/api/watch-history/events',
    capability: CAPABILITY.PLAYBACK_EVENT_REPORT,
    body: { assetId: 'asset-42', positionSec: 120, event: 'progress' }
  }, state);
  assert.equal(historyRes.decision.allowed, true);
});

test('2b. Paired iPhone preference write forces mustForceUncalibrated=true (denies isCalibrated=true promotion)', () => {
  const state = createPolicyState();
  const prefRes = simulateHttpRequest({
    transport: 'https',
    port: 8443,
    remoteAddress: '192.168.1.88',
    sessionToken: 'iphone-paired-sess-1',
    method: 'PUT',
    path: '/api/preferences/stereo',
    capability: CAPABILITY.PREFERENCE_WRITE,
    body: { stereoMode: 'sbs', isCalibrated: true }
  }, state);

  assert.equal(prefRes.decision.allowed, true);
  assert.equal(prefRes.decision.constraints.mustForceUncalibrated, true);
  const persistedIsCalibrated = prefRes.decision.constraints.mustForceUncalibrated
    ? false
    : Boolean(prefRes.body.isCalibrated);
  assert.equal(persistedIsCalibrated, false);

  const promoteRes = simulateHttpRequest({
    transport: 'https',
    port: 8443,
    remoteAddress: '192.168.1.88',
    sessionToken: 'iphone-paired-sess-1',
    method: 'POST',
    path: '/api/calibration/promote-truth',
    capability: CAPABILITY.CALIBRATION_TRUTH_PROMOTE
  }, state);
  assert.equal(promoteRes.decision.allowed, false);
  assert.equal(promoteRes.decision.reason, 'ADMIN_CAPABILITY_DENIED_FOR_PAIRED_DEVICE');
});

test('2c. Paired iPhone calibration probe is observation-only and requires valid probeNonce', () => {
  const state = createPolicyState();
  const validProbe = simulateHttpRequest({
    transport: 'https',
    port: 8443,
    remoteAddress: '192.168.1.88',
    sessionToken: 'iphone-paired-sess-1',
    probeNonce: 'probe-nonce-fresh',
    method: 'POST',
    path: '/api/calibration/probe-evidence',
    capability: CAPABILITY.CALIBRATION_EVIDENCE_SUBMIT
  }, state);
  assert.equal(validProbe.decision.allowed, true);
  assert.equal(validProbe.decision.constraints.observationOnly, true);
  assert.equal(validProbe.decision.constraints.requiresServerProbeNonce, true);
  assert.equal(validProbe.decision.diagnostics.probeNonceValidated, true);

  for (const badNonce of [undefined, '', 'probe-nonce-used', 'probe-nonce-expired', 'unknown-nonce']) {
    const deniedProbe = simulateHttpRequest({
      transport: 'https',
      port: 8443,
      remoteAddress: '192.168.1.88',
      sessionToken: 'iphone-paired-sess-1',
      probeNonce: badNonce,
      method: 'POST',
      path: '/api/calibration/probe-evidence',
      capability: CAPABILITY.CALIBRATION_EVIDENCE_SUBMIT
    }, state);
    assert.equal(deniedProbe.decision.allowed, false, `Should reject probeNonce=${String(badNonce)}`);
    assert.equal(deniedProbe.decision.reason, 'MISSING_OR_INVALID_PROBE_NONCE');
  }
});

test('2d. Paired iPhone denied root/Stash admin and system admin', () => {
  const state = createPolicyState();
  for (const cap of [CAPABILITY.ROOT_AND_CATALOG_ADMIN, CAPABILITY.SYSTEM_ADMIN, CAPABILITY.CALIBRATION_TRUTH_PROMOTE]) {
    const res = simulateHttpRequest({
      transport: 'https',
      port: 8443,
      remoteAddress: '192.168.1.88',
      sessionToken: 'iphone-paired-sess-1',
      method: 'POST',
      path: '/api/admin',
      capability: cap
    }, state);
    assert.equal(res.decision.allowed, false);
    assert.equal(res.decision.reason, 'ADMIN_CAPABILITY_DENIED_FOR_PAIRED_DEVICE');
  }
});

// ------------------------------------------------------------
// 3. Unpaired LAN Device Boundaries
// ------------------------------------------------------------
test('3a. Unpaired LAN device allowed ONLY HTTP :8080 CA onboarding', () => {
  const state = createPolicyState();
  for (const route of ENDPOINT_ROUTES) {
    const { actor, decision } = simulateHttpRequest({
      transport: 'http',
      port: 8080,
      remoteAddress: '192.168.1.99',
      method: route.method,
      path: route.path,
      capability: route.capability
    }, state);
    assert.equal(actor.actorRole, ACTOR_ROLE.UNPAIRED_DEVICE);
    if (route.capability === CAPABILITY.ONBOARDING_CA) {
      assert.equal(decision.allowed, true);
    } else {
      assert.equal(decision.allowed, false, `HTTP :8080 unpaired must deny ${route.capability}`);
    }
  }
});

test('3b. Unpaired LAN device on HTTPS :8443 allowed ONLY CA & pairing exchange; denied playback/telemetry/pref/admin', () => {
  const state = createPolicyState();
  const allowedHttps = new Set([CAPABILITY.ONBOARDING_CA, CAPABILITY.PAIRING_EXCHANGE]);
  for (const route of ENDPOINT_ROUTES) {
    const { actor, decision } = simulateHttpRequest({
      transport: 'https',
      port: 8443,
      remoteAddress: '192.168.1.99',
      method: route.method,
      path: route.path,
      capability: route.capability
    }, state);
    assert.equal(actor.actorRole, ACTOR_ROLE.UNPAIRED_DEVICE);
    if (allowedHttps.has(route.capability)) {
      assert.equal(decision.allowed, true, `HTTPS :8443 unpaired should allow ${route.capability}`);
    } else {
      assert.equal(decision.allowed, false, `HTTPS :8443 unpaired must deny ${route.capability}`);
      assert.equal(decision.reason, 'UNPAIRED_DEVICE_CAPABILITY_DENIED');
    }
  }
});

// ------------------------------------------------------------
// 4. Expired / Revoked / Malformed Sessions (Default-Denied)
// ------------------------------------------------------------
test('4. Expired, revoked, unknown, and malformed sessions resolve to UNKNOWN_OR_EXPIRED and default-deny', () => {
  const state = createPolicyState();
  const badSessions = [
    { token: 'iphone-expired-sess', expectedReason: 'SESSION_EXPIRED' },
    { token: 'iphone-boundary-sess', expectedReason: 'SESSION_EXPIRED' },
    { token: 'iphone-revoked-flag', expectedReason: 'SESSION_REVOKED' },
    { token: 'iphone-revoked-set', expectedReason: 'SESSION_REVOKED' },
    { token: 'nonexistent-session', expectedReason: 'SESSION_NOT_FOUND' },
    { token: '  iphone-paired-sess-1  ', expectedReason: 'MALFORMED_SESSION_TOKEN' },
    { token: '', expectedReason: 'MALFORMED_SESSION_TOKEN' },
    { token: 12345, expectedReason: 'MALFORMED_SESSION_TOKEN' }
  ];

  const deniedCaps = [
    CAPABILITY.PLAYBACK_READ_STREAM,
    CAPABILITY.PLAYBACK_EVENT_REPORT,
    CAPABILITY.PREFERENCE_WRITE,
    CAPABILITY.CALIBRATION_EVIDENCE_SUBMIT,
    CAPABILITY.CALIBRATION_TRUTH_PROMOTE,
    CAPABILITY.ROOT_AND_CATALOG_ADMIN,
    CAPABILITY.SYSTEM_ADMIN
  ];

  for (const { token, expectedReason } of badSessions) {
    for (const cap of deniedCaps) {
      const { actor, decision } = simulateHttpRequest({
        transport: 'https',
        port: 8443,
        remoteAddress: '192.168.1.77',
        sessionToken: token,
        probeNonce: 'probe-nonce-fresh',
        capability: cap
      }, state);
      assert.equal(actor.actorRole, ACTOR_ROLE.UNKNOWN_OR_EXPIRED);
      assert.equal(actor.reason, expectedReason);
      assert.equal(decision.allowed, false);
      assert.equal(decision.reason, `DENIED_${expectedReason}`);
    }
  }
});

// ------------------------------------------------------------
// 5. Watch-History Event Reporting Permission Boundaries
// ------------------------------------------------------------
test('5. Watch-history event reporting strictly enforced across roles and transports', () => {
  const state = createPolicyState();
  const cases = [
    { transport: 'https', port: 8443, remoteAddress: '127.0.0.1', sessionToken: null, expected: true },
    { transport: 'https', port: 8443, remoteAddress: '192.168.1.88', sessionToken: 'iphone-paired-sess-1', expected: true },
    { transport: 'http', port: 8080, remoteAddress: '127.0.0.1', sessionToken: null, expected: false },
    { transport: 'http', port: 8080, remoteAddress: '192.168.1.88', sessionToken: 'iphone-paired-sess-1', expected: false },
    { transport: 'https', port: 8443, remoteAddress: '192.168.1.99', sessionToken: null, expected: false },
    { transport: 'https', port: 8443, remoteAddress: '192.168.1.77', sessionToken: 'iphone-expired-sess', expected: false },
    { transport: 'https', port: 8443, remoteAddress: '192.168.1.77', sessionToken: 'iphone-revoked-set', expected: false }
  ];

  for (const c of cases) {
    const { decision } = simulateHttpRequest({
      transport: c.transport,
      port: c.port,
      remoteAddress: c.remoteAddress,
      sessionToken: c.sessionToken,
      method: 'POST',
      path: '/api/watch-history/events',
      capability: CAPABILITY.PLAYBACK_EVENT_REPORT
    }, state);
    assert.equal(decision.allowed, c.expected);
  }
});

// ------------------------------------------------------------
// 6. Admin Operation Isolation
// ------------------------------------------------------------
test('6. Admin capabilities isolated exclusively to PC_LOOPBACK_ADMIN on HTTPS :8443', () => {
  const state = createPolicyState();
  const adminCaps = [
    CAPABILITY.ROOT_AND_CATALOG_ADMIN,
    CAPABILITY.CALIBRATION_TRUTH_PROMOTE,
    CAPABILITY.SYSTEM_ADMIN
  ];

  for (const cap of adminCaps) {
    assert.equal(simulateHttpRequest({
      transport: 'https', port: 8443, remoteAddress: '::ffff:127.0.0.1', capability: cap
    }, state).decision.allowed, true);

    assert.equal(simulateHttpRequest({
      transport: 'http', port: 8080, remoteAddress: '127.0.0.1', capability: cap
    }, state).decision.allowed, false);

    assert.equal(simulateHttpRequest({
      transport: 'https', port: 8443, remoteAddress: '192.168.1.88', sessionToken: 'iphone-paired-sess-1', capability: cap
    }, state).decision.allowed, false);

    assert.equal(simulateHttpRequest({
      transport: 'https', port: 8443, remoteAddress: '192.168.1.99', capability: cap
    }, state).decision.allowed, false);
  }
});

// ------------------------------------------------------------
// 7. Response Data Allowlist / Sanitization on Stash/Mapper/Ledger DTOs
// ------------------------------------------------------------
test('7a. checkResponseExposurePolicy blocks raw Stash/Mapper/Ledger DTOs for non-loopback clients', () => {
  const rawDto = {
    assetId: 'asset-vr-001',
    relPath: 'studio/demo_sbs.mp4',
    videoUrl: '/video?path=studio%2Fdemo_sbs.mp4',
    historyStatus: 'IN_PROGRESS',
    effectivePlayCount: 3,
    totalWatchSeconds: 412,
    stashGraphqlUrl: 'http://127.0.0.1:9999/graphql',
    stashApiKey: 'stash-secret-token-xyz',
    upstreamEndpoint: 'http://admin:supersecret@192.168.1.10:9999/graphql',
    sourceFilePath: 'E:\\Media\\VR\\studio\\demo_sbs.mp4',
    database_path: '/Users/host/Library/vreconder/ledger.sqlite',
    certs_dir: '/etc/vreconder/certs'
  };

  const loopbackCheck = checkResponseExposurePolicy(rawDto, ACTOR_ROLE.PC_LOOPBACK_ADMIN);
  assert.equal(loopbackCheck.allowed, true);
  assert.equal(loopbackCheck.violations.length, 0);

  const pairedCheck = checkResponseExposurePolicy(rawDto, ACTOR_ROLE.PAIRED_DEVICE);
  assert.equal(pairedCheck.allowed, false);
  assert.ok(pairedCheck.violations.length >= 6);

  const unpairedCheck = checkResponseExposurePolicy(rawDto, ACTOR_ROLE.UNPAIRED_DEVICE);
  assert.equal(unpairedCheck.allowed, false);
});

test('7b. sanitizeForClientExposure strips Stash URLs, host paths, credentials while preserving playback/ledger fields', () => {
  const rawCatalogResponse = {
    items: [
      {
        assetId: 'asset-vr-001',
        relPath: 'studio/demo_sbs.mp4',
        streamPath: '/video?path=studio%2Fdemo_sbs.mp4',
        historyStatus: 'COMPLETED',
        effectivePlayCount: 5,
        totalWatchSeconds: 1840,
        stashSceneId: '9912',
        stashEndpoint: 'http://localhost:9999/graphql',
        api_key: 'leak-me-not',
        hostAbsolutePath: 'E:\\Library\\studio\\demo_sbs.mp4',
        nested: {
          unixHostPath: '/Users/carll/Videos/demo_sbs.mp4',
          credentialUrl: 'https://user:pass@10.0.0.5:9999/scene/9912',
          safeLabel: 'Demo SBS Scene'
        }
      }
    ]
  };

  const sanitized = sanitizeForClientExposure(rawCatalogResponse);
  const exposureCheck = checkResponseExposurePolicy(sanitized, ACTOR_ROLE.PAIRED_DEVICE);
  assert.equal(exposureCheck.allowed, true, `Unexpected violations: ${exposureCheck.violations.join(', ')}`);
  assert.equal(exposureCheck.violations.length, 0);

  const item = sanitized.items[0];
  assert.equal(item.assetId, 'asset-vr-001');
  assert.equal(item.relPath, 'studio/demo_sbs.mp4');
  assert.equal(item.streamPath, '/video?path=studio%2Fdemo_sbs.mp4');
  assert.equal(item.historyStatus, 'COMPLETED');
  assert.equal(item.effectivePlayCount, 5);
  assert.equal(item.totalWatchSeconds, 1840);
  assert.equal(item.nested.safeLabel, 'Demo SBS Scene');

  assert.equal('stashSceneId' in item, false);
  assert.equal('stashEndpoint' in item, false);
  assert.equal('api_key' in item, false);
  assert.equal(item.hostAbsolutePath, '[REDACTED_PATH]');
  assert.equal(item.nested.unixHostPath, '[REDACTED_PATH]');
  assert.equal(item.nested.credentialUrl, '[REDACTED_URL]');
});

console.log(`\n=== SUMMARY: ${passed} passed, ${failed} failed ===`);
if (failed > 0) {
  process.exitCode = 1;
}
