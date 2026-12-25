// ============================================================
// Issue #29: Offline LAN Authority Policy Test Matrix
// ============================================================
import assert from 'node:assert/strict';
import {
  ACTOR_ROLE,
  CAPABILITY,
  isStrictLoopbackAddress,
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

console.log('=== RUNNING ISSUE #29 LAN AUTHORITY POLICY TEST MATRIX ===\n');

const NOW = 1_750_000_000_000;
const BASE_STATE = {
  now: NOW,
  sessions: new Map([
    ['sess-valid-1', { deviceId: 'vision-pro-1', expiresAt: NOW + 60_000, revoked: false }],
    ['sess-expired-1', { deviceId: 'vision-pro-2', expiresAt: NOW - 1_000, revoked: false }],
    ['sess-boundary-1', { deviceId: 'vision-pro-3', expiresAt: NOW, revoked: false }],
    ['sess-revoked-flag', { deviceId: 'vision-pro-4', expiresAt: NOW + 60_000, revoked: true }],
    ['sess-revoked-set', { deviceId: 'vision-pro-5', expiresAt: NOW + 60_000, revoked: false }]
  ]),
  revokedSessionIds: new Set(['sess-revoked-set']),
  validProbeNonces: new Map([
    ['nonce-valid-1', { expiresAt: NOW + 30_000, used: false }],
    ['nonce-used-1', { expiresAt: NOW + 30_000, used: true }],
    ['nonce-expired-1', { expiresAt: NOW - 5_000, used: false }]
  ])
};

const ALL_CAPABILITIES = Object.values(CAPABILITY);

// 1. Strict loopback & spoofing resistance
test('isStrictLoopbackAddress accepts only 127.0.0.1, ::1, ::ffff:127.0.0.1', () => {
  assert.equal(isStrictLoopbackAddress('127.0.0.1'), true);
  assert.equal(isStrictLoopbackAddress('::1'), true);
  assert.equal(isStrictLoopbackAddress('::ffff:127.0.0.1'), true);
  assert.equal(isStrictLoopbackAddress('127.0.0.2'), false);
  assert.equal(isStrictLoopbackAddress('192.168.1.10'), false);
  assert.equal(isStrictLoopbackAddress('10.0.0.1'), false);
  assert.equal(isStrictLoopbackAddress(''), false);
  assert.equal(isStrictLoopbackAddress(null), false);
});

test('Spoofed X-Forwarded-For / Forwarded / Host / X-Real-IP never elevate LAN to loopback admin', () => {
  const ctx = {
    remoteAddress: '192.168.1.55',
    transport: 'https',
    port: 8443,
    capability: CAPABILITY.ROOT_AND_CATALOG_ADMIN,
    headers: {
      'x-forwarded-for': '127.0.0.1',
      forwarded: 'for=127.0.0.1;proto=https',
      'x-real-ip': '::1',
      host: 'localhost:8443'
    }
  };
  const decision = evaluateLanAuthority(ctx, BASE_STATE);
  assert.equal(decision.actorRole, ACTOR_ROLE.UNPAIRED_DEVICE);
  assert.equal(decision.allowed, false);
  assert.equal(decision.diagnostics.ignoredForwardingHeaders, true);
  assert.equal(decision.constraints.stripStashCredentials, true);
});

test('Paired LAN device with spoofed X-Forwarded-For still cannot perform admin actions', () => {
  const ctx = {
    remoteAddress: '192.168.1.55',
    transport: 'https',
    port: 8443,
    sessionToken: 'sess-valid-1',
    capability: CAPABILITY.SYSTEM_ADMIN,
    headers: { 'x-forwarded-for': '127.0.0.1', host: '127.0.0.1:8443' }
  };
  const decision = evaluateLanAuthority(ctx, BASE_STATE);
  assert.equal(decision.actorRole, ACTOR_ROLE.PAIRED_DEVICE);
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, 'ADMIN_CAPABILITY_DENIED_FOR_PAIRED_DEVICE');
});

// 2. Full Matrix: PC_LOOPBACK_ADMIN on HTTPS :8443 vs HTTP :8080
test('PC_LOOPBACK_ADMIN allowed all known capabilities on HTTPS :8443', () => {
  for (const addr of ['127.0.0.1', '::1']) {
    for (const capability of ALL_CAPABILITIES) {
      const d = evaluateLanAuthority({
        remoteAddress: addr,
        transport: 'https',
        port: 8443,
        capability
      }, BASE_STATE);
      assert.equal(d.actorRole, ACTOR_ROLE.PC_LOOPBACK_ADMIN);
      assert.equal(d.allowed, true, `Expected ${addr} HTTPS ${capability} allowed`);
      assert.equal(d.constraints.stripStashCredentials, false);
    }
  }
});

test('HTTP :8080 denies all non-onboarding capabilities even for loopback and paired devices', () => {
  const actors = [
    { label: 'loopback', extra: { remoteAddress: '127.0.0.1' } },
    { label: 'paired', extra: { remoteAddress: '192.168.1.20', sessionToken: 'sess-valid-1' } },
    { label: 'unpaired', extra: { remoteAddress: '192.168.1.21' } },
    { label: 'expired', extra: { remoteAddress: '192.168.1.22', sessionToken: 'sess-expired-1' } }
  ];

  for (const actor of actors) {
    for (const capability of ALL_CAPABILITIES) {
      const d = evaluateLanAuthority({
        ...actor.extra,
        transport: 'http',
        port: 8080,
        capability
      }, BASE_STATE);
      if (capability === CAPABILITY.ONBOARDING_CA) {
        assert.equal(d.allowed, true, `${actor.label} HTTP ONBOARDING_CA should be allowed`);
      } else {
        assert.equal(d.allowed, false, `${actor.label} HTTP ${capability} must be denied`);
        assert.equal(d.reason, 'HTTP_NON_ONBOARDING_DENIED');
      }
    }
  }
});

// 3. Full Matrix: PAIRED_DEVICE on HTTPS :8443
test('PAIRED_DEVICE least-privilege matrix on HTTPS :8443', () => {
  const expectedAllowed = new Set([
    CAPABILITY.ONBOARDING_CA,
    CAPABILITY.PAIRING_EXCHANGE,
    CAPABILITY.PLAYBACK_READ_STREAM,
    CAPABILITY.PREFERENCE_WRITE,
    CAPABILITY.PLAYBACK_EVENT_REPORT,
    CAPABILITY.CALIBRATION_EVIDENCE_SUBMIT
  ]);

  for (const capability of ALL_CAPABILITIES) {
    const d = evaluateLanAuthority({
      remoteAddress: '192.168.1.30',
      transport: 'https',
      port: 8443,
      sessionToken: 'sess-valid-1',
      capability,
      probeNonce: capability === CAPABILITY.CALIBRATION_EVIDENCE_SUBMIT ? 'nonce-valid-1' : undefined
    }, BASE_STATE);

    assert.equal(d.actorRole, ACTOR_ROLE.PAIRED_DEVICE);
    assert.equal(d.constraints.stripStashCredentials, true);
    assert.equal(d.allowed, expectedAllowed.has(capability), `Mismatch for PAIRED_DEVICE ${capability}`);

    if (capability === CAPABILITY.PREFERENCE_WRITE) {
      assert.equal(d.constraints.mustForceUncalibrated, true);
    } else {
      assert.equal(d.constraints.mustForceUncalibrated, false);
    }

    if (capability === CAPABILITY.CALIBRATION_EVIDENCE_SUBMIT) {
      assert.equal(d.constraints.observationOnly, true);
      assert.equal(d.constraints.requiresServerProbeNonce, true);
      assert.equal(d.diagnostics.probeNonceValidated, true);
    }
  }
});

test('PAIRED_DEVICE CALIBRATION_EVIDENCE_SUBMIT fails closed without valid server probeNonce', () => {
  for (const badNonce of [undefined, null, '', '   ', 'unknown-nonce', 'nonce-used-1', 'nonce-expired-1']) {
    const d = evaluateLanAuthority({
      remoteAddress: '192.168.1.30',
      transport: 'https',
      port: 8443,
      sessionToken: 'sess-valid-1',
      capability: CAPABILITY.CALIBRATION_EVIDENCE_SUBMIT,
      probeNonce: badNonce
    }, BASE_STATE);
    assert.equal(d.allowed, false, `Bad nonce ${String(badNonce)} must be denied`);
    assert.equal(d.reason, 'MISSING_OR_INVALID_PROBE_NONCE');
  }
});

// 4. Full Matrix: UNPAIRED_DEVICE & UNKNOWN_OR_EXPIRED on HTTPS :8443
test('UNPAIRED_DEVICE and UNKNOWN_OR_EXPIRED allowed ONLY ONBOARDING_CA / PAIRING_EXCHANGE on HTTPS :8443', () => {
  const cases = [
    { label: 'unpaired', ctx: { remoteAddress: '192.168.1.40' }, role: ACTOR_ROLE.UNPAIRED_DEVICE },
    { label: 'expired', ctx: { remoteAddress: '192.168.1.41', sessionToken: 'sess-expired-1' }, role: ACTOR_ROLE.UNKNOWN_OR_EXPIRED },
    { label: 'boundary-exp', ctx: { remoteAddress: '192.168.1.42', sessionToken: 'sess-boundary-1' }, role: ACTOR_ROLE.UNKNOWN_OR_EXPIRED },
    { label: 'revoked-flag', ctx: { remoteAddress: '192.168.1.43', sessionToken: 'sess-revoked-flag' }, role: ACTOR_ROLE.UNKNOWN_OR_EXPIRED },
    { label: 'revoked-set', ctx: { remoteAddress: '192.168.1.44', sessionToken: 'sess-revoked-set' }, role: ACTOR_ROLE.UNKNOWN_OR_EXPIRED },
    { label: 'unknown-sess', ctx: { remoteAddress: '192.168.1.45', sessionToken: 'sess-does-not-exist' }, role: ACTOR_ROLE.UNKNOWN_OR_EXPIRED },
    { label: 'malformed-sess', ctx: { remoteAddress: '192.168.1.46', sessionToken: ' sess-valid-1 ' }, role: ACTOR_ROLE.UNKNOWN_OR_EXPIRED }
  ];

  for (const c of cases) {
    for (const capability of ALL_CAPABILITIES) {
      const d = evaluateLanAuthority({
        ...c.ctx,
        transport: 'https',
        port: 8443,
        capability,
        probeNonce: 'nonce-valid-1'
      }, BASE_STATE);
      assert.equal(d.actorRole, c.role);
      const shouldAllow = capability === CAPABILITY.ONBOARDING_CA || capability === CAPABILITY.PAIRING_EXCHANGE;
      assert.equal(d.allowed, shouldAllow, `${c.label} HTTPS ${capability} expected ${shouldAllow}`);
    }
  }
});

// 5. Fail-closed unknown/malformed inputs
test('Fail-closed on unknown capabilities, missing/invalid transport, port mismatches, and null context', () => {
  assert.equal(evaluateLanAuthority(null, BASE_STATE).allowed, false);
  assert.equal(evaluateLanAuthority(undefined, BASE_STATE).allowed, false);

  for (const badCap of ['UNKNOWN_ACTION', '', null, undefined, 123]) {
    const d = evaluateLanAuthority({
      remoteAddress: '127.0.0.1',
      transport: 'https',
      port: 8443,
      capability: badCap
    }, BASE_STATE);
    assert.equal(d.allowed, false);
    assert.equal(d.reason, 'UNKNOWN_CAPABILITY');
  }

  for (const badTransport of [undefined, null, 'ws', 'ftp', '']) {
    const d = evaluateLanAuthority({
      remoteAddress: '127.0.0.1',
      transport: badTransport,
      capability: CAPABILITY.PLAYBACK_READ_STREAM
    }, BASE_STATE);
    assert.equal(d.allowed, false);
    assert.equal(d.reason, 'UNSUPPORTED_OR_MISSING_TRANSPORT');
  }

  assert.equal(evaluateLanAuthority({
    remoteAddress: '127.0.0.1',
    transport: 'http',
    port: 8443,
    capability: CAPABILITY.ONBOARDING_CA
  }, BASE_STATE).allowed, false);

  assert.equal(evaluateLanAuthority({
    remoteAddress: '127.0.0.1',
    transport: 'https',
    port: 8080,
    capability: CAPABILITY.ONBOARDING_CA
  }, BASE_STATE).allowed, false);

  const commaIp = resolveActorRole({ remoteAddress: '127.0.0.1, 192.168.1.1' }, BASE_STATE);
  assert.equal(commaIp.actorRole, ACTOR_ROLE.UNKNOWN_OR_EXPIRED);
});

// 6. Stash credential & URL isolation
test('sanitizeForClientExposure strips Stash credentials/URLs without mutating input', () => {
  const raw = {
    catalog: [{ id: 'v1', title: 'Clip 1' }],
    stashUrl: 'http://localhost:9999/graphql',
    stashApiKey: 'super-secret-stash-key',
    nested: {
      stashConfig: { endpoint: 'http://127.0.0.1:9999', apiKey: 'abc' },
      playbackUrl: '/video?id=v1',
      leakedCredUrl: 'https://admin:hunter2@stash.local/graphql',
      secret: 'do-not-leak'
    }
  };

  const preCheck = checkResponseExposurePolicy(raw, ACTOR_ROLE.PAIRED_DEVICE);
  assert.equal(preCheck.allowed, false);
  assert.ok(preCheck.violations.includes('stashUrl'));
  assert.ok(preCheck.violations.includes('stashApiKey'));
  assert.ok(preCheck.violations.includes('nested.stashConfig'));
  assert.ok(preCheck.violations.includes('nested.leakedCredUrl:embedded_credentials_url'));

  const sanitized = sanitizeForClientExposure(raw);
  assert.equal(sanitized.stashUrl, undefined);
  assert.equal(sanitized.stashApiKey, undefined);
  assert.equal(sanitized.nested.stashConfig, undefined);
  assert.equal(sanitized.nested.secret, undefined);
  assert.equal(sanitized.nested.leakedCredUrl, '[REDACTED_URL]');
  assert.equal(sanitized.nested.playbackUrl, '/video?id=v1');
  assert.deepEqual(sanitized.catalog, [{ id: 'v1', title: 'Clip 1' }]);

  // Input must remain unmutated
  assert.equal(raw.stashApiKey, 'super-secret-stash-key');

  const postCheck = checkResponseExposurePolicy(sanitized, ACTOR_ROLE.PAIRED_DEVICE);
  assert.equal(postCheck.allowed, true);
  assert.equal(postCheck.violations.length, 0);

  // Loopback admin is permitted to see local Stash config
  const loopbackCheck = checkResponseExposurePolicy(raw, ACTOR_ROLE.PC_LOOPBACK_ADMIN);
  assert.equal(loopbackCheck.allowed, true);
});

// 7. Generic-key internal URLs, host paths, nested arrays, and player field preservation
test('sanitizeForClientExposure & checkResponseExposurePolicy block internal URLs under generic keys', () => {
  const genericEndpoint = { endpoint: 'http://localhost:9999/graphql' };
  const endpointCheck = checkResponseExposurePolicy(genericEndpoint, ACTOR_ROLE.PAIRED_DEVICE);
  assert.equal(endpointCheck.allowed, false);
  assert.deepEqual(endpointCheck.violations, ['endpoint:internal_service_url']);
  assert.deepEqual(sanitizeForClientExposure(genericEndpoint), { endpoint: '[REDACTED_URL]' });

  const internalUrls = {
    url: 'https://127.0.0.1:9999/api',
    upstream: 'ws://[::1]:8080/ws',
    target: 'wss://0.0.0.0:8443/stream',
    host: 'http://10.0.0.42:9999',
    source: 'https://172.16.5.4:8443/graphql',
    rfc1918End: 'http://172.31.255.1/admin',
    lanIp: 'https://192.168.1.10:8443/video?id=v1',
    mdns: 'http://stash.local:9999/graphql',
    items: [{ endpoint: 'http://localhost:9999/graphql' }]
  };

  const checkUrls = checkResponseExposurePolicy(internalUrls, ACTOR_ROLE.UNPAIRED_DEVICE);
  assert.equal(checkUrls.allowed, false);
  assert.ok(checkUrls.violations.includes('url:internal_service_url'));
  assert.ok(checkUrls.violations.includes('upstream:internal_service_url'));
  assert.ok(checkUrls.violations.includes('target:internal_service_url'));
  assert.ok(checkUrls.violations.includes('host:internal_service_url'));
  assert.ok(checkUrls.violations.includes('source:internal_service_url'));
  assert.ok(checkUrls.violations.includes('rfc1918End:internal_service_url'));
  assert.ok(checkUrls.violations.includes('lanIp:internal_service_url'));
  assert.ok(checkUrls.violations.includes('mdns:internal_service_url'));
  assert.ok(checkUrls.violations.includes('items[0].endpoint:internal_service_url'));

  const sanitizedUrls = sanitizeForClientExposure(internalUrls);
  for (const k of ['url', 'upstream', 'target', 'host', 'source', 'rfc1918End', 'lanIp', 'mdns']) {
    assert.equal(sanitizedUrls[k], '[REDACTED_URL]', `Expected ${k} redacted`);
  }
  assert.equal(sanitizedUrls.items[0].endpoint, '[REDACTED_URL]');
  assert.equal(checkResponseExposurePolicy(sanitizedUrls, ACTOR_ROLE.PAIRED_DEVICE).allowed, true);
});

test('Host filesystem paths and sensitive config keys are redacted/stripped while player fields are preserved', () => {
  const payload = {
    path: 'C:\\Users\\carll\\Videos\\clip.mp4',
    source: 'G:/Media/VR/clip.mp4',
    uncPath: '\\\\fileserver\\media\\clip.mp4',
    posixUsers: '/Users/alice/stash/config.yml',
    posixHome: '/home/bob/.stash',
    posixVar: '/var/lib/vreconder/db.sqlite',
    apiKey: 'k1',
    apikey: 'k2',
    token: 't1',
    secret: 's1',
    password: 'p1',
    cookie: 'c1',
    authorization: 'Bearer xyz',
    databasePath: 'C:\\db\\app.sqlite',
    certsDir: '/etc/vreconder/certs',
    relPath: 'vr/2026/demo.mp4',
    name: 'demo.mp4',
    sizeGB: 2.35,
    assetId: 'asset-1',
    rootId: 'root-1',
    mediaProfileId: 'profile-1',
    historyStatus: 'WATCHED',
    effectivePlayCount: 4,
    totalWatchSeconds: 320,
    lastPlayedAt: '2026-12-25T09:00:00Z',
    isFavorite: true,
    isDisliked: false,
    allowed: true,
    classification: 'LAN_PAIRED',
    reason: 'PAIRED_DEVICE_CAPABILITY_ALLOWED',
    matchedEnvelopeId: 'env-01',
    allowedNextActions: ['PLAY', 'REPORT_PROGRESS'],
    streamUrl: '/video?path=vr%2F2026%2Fdemo.mp4',
    catalogApi: '/api/videos'
  };

  const preCheck = checkResponseExposurePolicy(payload, ACTOR_ROLE.PAIRED_DEVICE);
  assert.equal(preCheck.allowed, false);
  assert.ok(preCheck.violations.includes('path:host_filesystem_path'));
  assert.ok(preCheck.violations.includes('source:host_filesystem_path'));
  assert.ok(preCheck.violations.includes('uncPath:host_filesystem_path'));
  assert.ok(preCheck.violations.includes('posixUsers:host_filesystem_path'));
  assert.ok(preCheck.violations.includes('posixHome:host_filesystem_path'));
  assert.ok(preCheck.violations.includes('posixVar:host_filesystem_path'));
  for (const k of ['apiKey', 'apikey', 'token', 'secret', 'password', 'cookie', 'authorization', 'databasePath', 'certsDir']) {
    assert.ok(preCheck.violations.includes(k), `Expected violation for ${k}`);
  }

  const sanitized = sanitizeForClientExposure(payload);
  assert.equal(sanitized.path, '[REDACTED_PATH]');
  assert.equal(sanitized.source, '[REDACTED_PATH]');
  assert.equal(sanitized.uncPath, '[REDACTED_PATH]');
  assert.equal(sanitized.posixUsers, '[REDACTED_PATH]');
  assert.equal(sanitized.posixHome, '[REDACTED_PATH]');
  assert.equal(sanitized.posixVar, '[REDACTED_PATH]');
  for (const k of ['apiKey', 'apikey', 'token', 'secret', 'password', 'cookie', 'authorization', 'databasePath', 'certsDir']) {
    assert.equal(sanitized[k], undefined, `Expected ${k} stripped`);
  }

  assert.equal(sanitized.relPath, 'vr/2026/demo.mp4');
  assert.equal(sanitized.name, 'demo.mp4');
  assert.equal(sanitized.sizeGB, 2.35);
  assert.equal(sanitized.assetId, 'asset-1');
  assert.equal(sanitized.rootId, 'root-1');
  assert.equal(sanitized.mediaProfileId, 'profile-1');
  assert.equal(sanitized.historyStatus, 'WATCHED');
  assert.equal(sanitized.effectivePlayCount, 4);
  assert.equal(sanitized.totalWatchSeconds, 320);
  assert.equal(sanitized.lastPlayedAt, '2026-12-25T09:00:00Z');
  assert.equal(sanitized.isFavorite, true);
  assert.equal(sanitized.isDisliked, false);
  assert.equal(sanitized.allowed, true);
  assert.equal(sanitized.classification, 'LAN_PAIRED');
  assert.equal(sanitized.reason, 'PAIRED_DEVICE_CAPABILITY_ALLOWED');
  assert.equal(sanitized.matchedEnvelopeId, 'env-01');
  assert.deepEqual(sanitized.allowedNextActions, ['PLAY', 'REPORT_PROGRESS']);
  assert.equal(sanitized.streamUrl, '/video?path=vr%2F2026%2Fdemo.mp4');
  assert.equal(sanitized.catalogApi, '/api/videos');

  const postCheck = checkResponseExposurePolicy(sanitized, ACTOR_ROLE.PAIRED_DEVICE);
  assert.equal(postCheck.allowed, true);
  assert.deepEqual(postCheck.violations, []);
});

console.log(`\n=== SUMMARY: ${passed} passed, ${failed} failed ===`);
if (failed > 0) {
  process.exitCode = 1;
}
