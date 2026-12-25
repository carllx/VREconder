// ============================================================
// Issue #29: Pure Offline LAN Authority Policy Core (v0.1)
// Fail-closed, least-privilege capability evaluator for LAN
// onboarding, paired playback, and loopback-only admin.
// ============================================================

export const ACTOR_ROLE = Object.freeze({
  PC_LOOPBACK_ADMIN: 'PC_LOOPBACK_ADMIN',
  PAIRED_DEVICE: 'PAIRED_DEVICE',
  UNPAIRED_DEVICE: 'UNPAIRED_DEVICE',
  UNKNOWN_OR_EXPIRED: 'UNKNOWN_OR_EXPIRED'
});

export const CAPABILITY = Object.freeze({
  ONBOARDING_CA: 'ONBOARDING_CA',
  PAIRING_EXCHANGE: 'PAIRING_EXCHANGE',
  PLAYBACK_READ_STREAM: 'PLAYBACK_READ_STREAM',
  ROOT_AND_CATALOG_ADMIN: 'ROOT_AND_CATALOG_ADMIN',
  PREFERENCE_WRITE: 'PREFERENCE_WRITE',
  PLAYBACK_EVENT_REPORT: 'PLAYBACK_EVENT_REPORT',
  CALIBRATION_EVIDENCE_SUBMIT: 'CALIBRATION_EVIDENCE_SUBMIT',
  CALIBRATION_TRUTH_PROMOTE: 'CALIBRATION_TRUTH_PROMOTE',
  SYSTEM_ADMIN: 'SYSTEM_ADMIN'
});

const KNOWN_CAPABILITIES = new Set(Object.values(CAPABILITY));
const STRICT_LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

const PAIRED_ALLOWED_CAPABILITIES = new Set([
  CAPABILITY.ONBOARDING_CA,
  CAPABILITY.PAIRING_EXCHANGE,
  CAPABILITY.PLAYBACK_READ_STREAM,
  CAPABILITY.PREFERENCE_WRITE,
  CAPABILITY.PLAYBACK_EVENT_REPORT,
  CAPABILITY.CALIBRATION_EVIDENCE_SUBMIT
]);

const UNPAIRED_OR_EXPIRED_HTTPS_CAPABILITIES = new Set([
  CAPABILITY.ONBOARDING_CA,
  CAPABILITY.PAIRING_EXCHANGE
]);

const SENSITIVE_KEY_PATTERNS = [
  /stash/i,
  /^(?:api_?key|.*_?token|.*_?secret|password|passwd|credentials?|private_?key|ca_?key)$/i,
  /^(?:cookie|set-?cookie|authorization|database_?path|db_?path|certs?_?dir|certs?_?path)$/i
];

const URL_WITH_CREDS_RE = /(?:https?|wss?):\/\/[^/\s:@]+:[^/\s@]+@[^\s]+/i;
const SERVICE_URL_RE = /(?:https?|wss?):\/\/(?:[^/\s@]+@)?(\[[^\]]+\]|[^:/\s?#]+)/gi;
const HOST_PATH_RE = /(?:^|[\s"'=])(?:[a-zA-Z]:[\\/]|\\\\[^\\\s]+\\[^\\\s]+|\/(?:Users|home|var|etc|opt|srv|root|tmp|mnt|Volumes|System|Library|Applications|proc|dev)(?:\/|$))/;

/**
 * Checks whether a raw socket remoteAddress is strictly local loopback.
 * Forwarding headers (X-Forwarded-For, Forwarded, Host) are never consulted.
 */
export function isStrictLoopbackAddress(remoteAddress) {
  if (typeof remoteAddress !== 'string' || remoteAddress.length === 0) {
    return false;
  }
  return STRICT_LOOPBACK_ADDRS.has(remoteAddress);
}

function hasForwardingOrHostHeaders(headers) {
  if (!headers || typeof headers !== 'object') return false;
  for (const key of Object.keys(headers)) {
    const lower = key.toLowerCase();
    if (lower === 'x-forwarded-for' || lower === 'forwarded' || lower === 'x-real-ip' || lower === 'host') {
      return true;
    }
  }
  return false;
}

function parseTimestampMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return NaN;
}

function lookupSessionRecord(sessions, sessionId) {
  if (!sessions) return null;
  if (sessions instanceof Map) {
    return sessions.get(sessionId) ?? null;
  }
  if (typeof sessions === 'object' && Object.prototype.hasOwnProperty.call(sessions, sessionId)) {
    return sessions[sessionId] ?? null;
  }
  return null;
}

function isSessionRevoked(revokedSessionIds, sessionId, record) {
  if (record && record.revoked === true) return true;
  if (!revokedSessionIds) return false;
  if (revokedSessionIds instanceof Set) return revokedSessionIds.has(sessionId);
  if (Array.isArray(revokedSessionIds)) return revokedSessionIds.includes(sessionId);
  return false;
}

/**
 * Resolves the actor's trust role from socket remoteAddress and session state.
 * Never elevates trust based on HTTP forwarding or Host headers.
 */
export function resolveActorRole(requestContext, policyState = {}) {
  if (!requestContext || typeof requestContext !== 'object') {
    return {
      actorRole: ACTOR_ROLE.UNKNOWN_OR_EXPIRED,
      reason: 'INVALID_REQUEST_CONTEXT',
      sessionId: null,
      remoteAddress: null,
      ignoredForwardingHeaders: false
    };
  }

  const remoteAddress = requestContext.remoteAddress;
  const ignoredForwardingHeaders = hasForwardingOrHostHeaders(requestContext.headers);

  if (typeof remoteAddress !== 'string' || remoteAddress.trim().length === 0 || remoteAddress.includes(',')) {
    return {
      actorRole: ACTOR_ROLE.UNKNOWN_OR_EXPIRED,
      reason: 'MISSING_OR_MALFORMED_REMOTE_ADDRESS',
      sessionId: null,
      remoteAddress: typeof remoteAddress === 'string' ? remoteAddress : null,
      ignoredForwardingHeaders
    };
  }

  if (isStrictLoopbackAddress(remoteAddress)) {
    return {
      actorRole: ACTOR_ROLE.PC_LOOPBACK_ADMIN,
      reason: 'STRICT_LOOPBACK_VERIFIED',
      sessionId: null,
      remoteAddress,
      ignoredForwardingHeaders
    };
  }

  const rawSession = requestContext.sessionToken ?? requestContext.sessionId ?? requestContext.session;
  if (rawSession === undefined || rawSession === null) {
    return {
      actorRole: ACTOR_ROLE.UNPAIRED_DEVICE,
      reason: 'NO_SESSION_PRESENT',
      sessionId: null,
      remoteAddress,
      ignoredForwardingHeaders
    };
  }

  if (typeof rawSession !== 'string' || rawSession.trim().length === 0 || rawSession !== rawSession.trim()) {
    return {
      actorRole: ACTOR_ROLE.UNKNOWN_OR_EXPIRED,
      reason: 'MALFORMED_SESSION_TOKEN',
      sessionId: null,
      remoteAddress,
      ignoredForwardingHeaders
    };
  }

  const record = lookupSessionRecord(policyState?.sessions, rawSession);
  if (!record || typeof record !== 'object') {
    return {
      actorRole: ACTOR_ROLE.UNKNOWN_OR_EXPIRED,
      reason: 'SESSION_NOT_FOUND',
      sessionId: rawSession,
      remoteAddress,
      ignoredForwardingHeaders
    };
  }

  if (isSessionRevoked(policyState?.revokedSessionIds, rawSession, record)) {
    return {
      actorRole: ACTOR_ROLE.UNKNOWN_OR_EXPIRED,
      reason: 'SESSION_REVOKED',
      sessionId: rawSession,
      remoteAddress,
      ignoredForwardingHeaders
    };
  }

  const nowMs = parseTimestampMs(requestContext.now ?? policyState?.now ?? Date.now());
  const expiresAtMs = parseTimestampMs(record.expiresAt);
  if (!Number.isFinite(nowMs) || !Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
    return {
      actorRole: ACTOR_ROLE.UNKNOWN_OR_EXPIRED,
      reason: 'SESSION_EXPIRED',
      sessionId: rawSession,
      remoteAddress,
      ignoredForwardingHeaders
    };
  }

  return {
    actorRole: ACTOR_ROLE.PAIRED_DEVICE,
    reason: 'PAIRED_SESSION_VALID',
    sessionId: rawSession,
    remoteAddress,
    ignoredForwardingHeaders
  };
}

function validateProbeNonce(probeNonce, policyState, nowMs) {
  if (typeof probeNonce !== 'string' || probeNonce.trim().length === 0 || probeNonce !== probeNonce.trim()) {
    return false;
  }
  const store = policyState?.validProbeNonces;
  if (!store) return false;
  if (store instanceof Set) {
    return store.has(probeNonce);
  }
  if (Array.isArray(store)) {
    return store.includes(probeNonce);
  }
  if (store instanceof Map) {
    if (!store.has(probeNonce)) return false;
    const entry = store.get(probeNonce);
    if (entry === true) return true;
    if (!entry || typeof entry !== 'object' || entry.used === true) return false;
    if (entry.expiresAt !== undefined) {
      const exp = parseTimestampMs(entry.expiresAt);
      if (!Number.isFinite(exp) || exp <= nowMs) return false;
    }
    return true;
  }
  if (typeof store === 'object' && Object.prototype.hasOwnProperty.call(store, probeNonce)) {
    const entry = store[probeNonce];
    if (entry === true) return true;
    if (!entry || typeof entry !== 'object' || entry.used === true) return false;
    if (entry.expiresAt !== undefined) {
      const exp = parseTimestampMs(entry.expiresAt);
      if (!Number.isFinite(exp) || exp <= nowMs) return false;
    }
    return true;
  }
  return false;
}

function buildDecision({
  allowed,
  actorRole,
  capability,
  transport,
  reason,
  constraints = {},
  diagnostics = {}
}) {
  return Object.freeze({
    allowed: Boolean(allowed),
    actorRole,
    capability: capability ?? null,
    transport: transport ?? null,
    reason,
    constraints: Object.freeze({
      mustForceUncalibrated: false,
      observationOnly: false,
      requiresServerProbeNonce: false,
      stripStashCredentials: actorRole !== ACTOR_ROLE.PC_LOOPBACK_ADMIN,
      ...constraints
    }),
    diagnostics: Object.freeze({
      remoteAddress: null,
      ignoredForwardingHeaders: false,
      sessionId: null,
      probeNonceValidated: false,
      ...diagnostics
    })
  });
}

/**
 * Pure, fail-closed LAN authority decision evaluator.
 *
 * @param {object} requestContext
 * @param {object} [policyState]
 * @returns {object}
 */
export function evaluateLanAuthority(requestContext, policyState = {}) {
  const actor = resolveActorRole(requestContext, policyState);
  const rawTransport = typeof requestContext?.transport === 'string'
    ? requestContext.transport.toLowerCase()
    : null;
  const port = requestContext?.port;
  const capability = typeof requestContext?.capability === 'string' ? requestContext.capability : null;
  const diagnostics = {
    remoteAddress: actor.remoteAddress,
    ignoredForwardingHeaders: actor.ignoredForwardingHeaders,
    sessionId: actor.sessionId,
    probeNonceValidated: false
  };

  if (!requestContext || typeof requestContext !== 'object') {
    return buildDecision({
      allowed: false,
      actorRole: ACTOR_ROLE.UNKNOWN_OR_EXPIRED,
      capability: null,
      transport: null,
      reason: 'INVALID_REQUEST_CONTEXT',
      diagnostics
    });
  }

  if (!capability || !KNOWN_CAPABILITIES.has(capability)) {
    return buildDecision({
      allowed: false,
      actorRole: actor.actorRole,
      capability,
      transport: rawTransport,
      reason: 'UNKNOWN_CAPABILITY',
      diagnostics
    });
  }

  if (rawTransport !== 'http' && rawTransport !== 'https') {
    return buildDecision({
      allowed: false,
      actorRole: actor.actorRole,
      capability,
      transport: rawTransport,
      reason: 'UNSUPPORTED_OR_MISSING_TRANSPORT',
      diagnostics
    });
  }

  if (rawTransport === 'http' && port !== undefined && port !== null && port !== 8080) {
    return buildDecision({
      allowed: false,
      actorRole: actor.actorRole,
      capability,
      transport: rawTransport,
      reason: 'INVALID_HTTP_PORT',
      diagnostics
    });
  }

  if (rawTransport === 'https' && port !== undefined && port !== null && port !== 8443) {
    return buildDecision({
      allowed: false,
      actorRole: actor.actorRole,
      capability,
      transport: rawTransport,
      reason: 'INVALID_HTTPS_PORT',
      diagnostics
    });
  }

  // HTTP :8080 is strictly restricted to ONBOARDING_CA for all actors.
  if (rawTransport === 'http' || port === 8080) {
    if (capability === CAPABILITY.ONBOARDING_CA) {
      return buildDecision({
        allowed: true,
        actorRole: actor.actorRole,
        capability,
        transport: rawTransport,
        reason: 'ONBOARDING_CA_ALLOWED_ON_HTTP',
        diagnostics
      });
    }
    return buildDecision({
      allowed: false,
      actorRole: actor.actorRole,
      capability,
      transport: rawTransport,
      reason: 'HTTP_NON_ONBOARDING_DENIED',
      diagnostics
    });
  }

  // HTTPS :8443 evaluation by actor role
  if (actor.actorRole === ACTOR_ROLE.PC_LOOPBACK_ADMIN) {
    return buildDecision({
      allowed: true,
      actorRole: actor.actorRole,
      capability,
      transport: rawTransport,
      reason: 'LOOPBACK_ADMIN_ALLOWED',
      constraints: {
        observationOnly: capability === CAPABILITY.CALIBRATION_EVIDENCE_SUBMIT
      },
      diagnostics
    });
  }

  if (actor.actorRole === ACTOR_ROLE.PAIRED_DEVICE) {
    if (!PAIRED_ALLOWED_CAPABILITIES.has(capability)) {
      return buildDecision({
        allowed: false,
        actorRole: actor.actorRole,
        capability,
        transport: rawTransport,
        reason: 'ADMIN_CAPABILITY_DENIED_FOR_PAIRED_DEVICE',
        diagnostics
      });
    }

    if (capability === CAPABILITY.PREFERENCE_WRITE) {
      return buildDecision({
        allowed: true,
        actorRole: actor.actorRole,
        capability,
        transport: rawTransport,
        reason: 'PAIRED_PREFERENCE_WRITE_ALLOWED_UNCALIBRATED',
        constraints: {
          mustForceUncalibrated: true
        },
        diagnostics
      });
    }

    if (capability === CAPABILITY.CALIBRATION_EVIDENCE_SUBMIT) {
      const nowMs = parseTimestampMs(requestContext.now ?? policyState?.now ?? Date.now());
      const nonceOk = validateProbeNonce(requestContext.probeNonce, policyState, nowMs);
      if (!nonceOk) {
        return buildDecision({
          allowed: false,
          actorRole: actor.actorRole,
          capability,
          transport: rawTransport,
          reason: 'MISSING_OR_INVALID_PROBE_NONCE',
          constraints: {
            observationOnly: true,
            requiresServerProbeNonce: true
          },
          diagnostics
        });
      }
      return buildDecision({
        allowed: true,
        actorRole: actor.actorRole,
        capability,
        transport: rawTransport,
        reason: 'CALIBRATION_EVIDENCE_ALLOWED_OBSERVATION_ONLY',
        constraints: {
          observationOnly: true,
          requiresServerProbeNonce: true
        },
        diagnostics: {
          ...diagnostics,
          probeNonceValidated: true
        }
      });
    }

    return buildDecision({
      allowed: true,
      actorRole: actor.actorRole,
      capability,
      transport: rawTransport,
      reason: 'PAIRED_DEVICE_CAPABILITY_ALLOWED',
      diagnostics
    });
  }

  // UNPAIRED_DEVICE or UNKNOWN_OR_EXPIRED on HTTPS :8443
  if (UNPAIRED_OR_EXPIRED_HTTPS_CAPABILITIES.has(capability)) {
    return buildDecision({
      allowed: true,
      actorRole: actor.actorRole,
      capability,
      transport: rawTransport,
      reason: capability === CAPABILITY.PAIRING_EXCHANGE
        ? 'PAIRING_EXCHANGE_ALLOWED_ON_HTTPS'
        : 'ONBOARDING_CA_ALLOWED_ON_HTTPS',
      diagnostics
    });
  }

  return buildDecision({
    allowed: false,
    actorRole: actor.actorRole,
    capability,
    transport: rawTransport,
    reason: actor.reason === 'NO_SESSION_PRESENT'
      ? 'UNPAIRED_DEVICE_CAPABILITY_DENIED'
      : `DENIED_${actor.reason}`,
    diagnostics
  });
}

function isSensitiveKey(key) {
  return SENSITIVE_KEY_PATTERNS.some((re) => re.test(key));
}

function isInternalHost(rawHost) {
  const host = rawHost.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host === '::1' || host === '0.0.0.0' || host.endsWith('.local')) {
    return true;
  }
  return (
    /^127\.(?:\d{1,3}\.){2}\d{1,3}$/.test(host) ||
    /^10\.(?:\d{1,3}\.){2}\d{1,3}$/.test(host) ||
    /^172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}$/.test(host) ||
    /^192\.168\.\d{1,3}\.\d{1,3}$/.test(host)
  );
}

function classifySensitiveString(value) {
  if (URL_WITH_CREDS_RE.test(value)) return 'embedded_credentials_url';
  SERVICE_URL_RE.lastIndex = 0;
  let match;
  while ((match = SERVICE_URL_RE.exec(value)) !== null) {
    if (isInternalHost(match[1])) return 'internal_service_url';
  }
  if (HOST_PATH_RE.test(value)) return 'host_filesystem_path';
  return null;
}

/**
 * Recursively strips sensitive keys, internal/private service URLs, and host
 * filesystem paths from payloads exposed to non-loopback clients.
 */
export function sanitizeForClientExposure(payload) {
  if (payload === null || payload === undefined) return payload;
  if (typeof payload === 'string') {
    const kind = classifySensitiveString(payload);
    if (kind === 'host_filesystem_path') return '[REDACTED_PATH]';
    if (kind) return '[REDACTED_URL]';
    return payload;
  }
  if (typeof payload !== 'object') return payload;
  if (Array.isArray(payload)) {
    return payload.map((item) => sanitizeForClientExposure(item));
  }

  const sanitized = {};
  for (const [key, value] of Object.entries(payload)) {
    if (isSensitiveKey(key)) continue;
    sanitized[key] = sanitizeForClientExposure(value);
  }
  return sanitized;
}

/**
 * Checks whether a response payload violates client credential/internal-origin
 * isolation policy for non-loopback actors.
 */
export function checkResponseExposurePolicy(payload, actorRole) {
  if (actorRole === ACTOR_ROLE.PC_LOOPBACK_ADMIN) {
    return Object.freeze({ allowed: true, violations: [] });
  }

  const violations = [];
  function scan(node, pathPrefix) {
    if (node === null || node === undefined) return;
    if (typeof node === 'string') {
      const kind = classifySensitiveString(node);
      if (kind) violations.push(`${pathPrefix || '<root>'}:${kind}`);
      return;
    }
    if (typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach((item, idx) => scan(item, `${pathPrefix}[${idx}]`));
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      const nextPath = pathPrefix ? `${pathPrefix}.${key}` : key;
      if (isSensitiveKey(key)) violations.push(nextPath);
      scan(value, nextPath);
    }
  }

  scan(payload, '');
  return Object.freeze({
    allowed: violations.length === 0,
    violations: Object.freeze(violations)
  });
}
