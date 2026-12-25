import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { createVreconderServer } from './server.mjs';
import { getLocalIPs } from './src/server/cert-helper.mjs';

const PHONE_HEADERS = { 'x-test-remote-addr': '192.168.1.50' };

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  [PASS] ${name}`);
    passed++;
  } catch (err) {
    console.error(`  [FAIL] ${name}: ${err.stack || err.message}`);
    failed++;
  }
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function trustedHttpsRequest(port, {
  method = 'GET',
  path: reqPath = '/',
  headers = {},
  body = null,
  ca,
  servername
} = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const reqHeaders = { ...headers };
    if (payload !== null && !reqHeaders['Content-Type']) {
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }

    const reqOptions = {
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers: reqHeaders,
      ca,
      rejectUnauthorized: true,
      // Disable connection pooling so each test performs a fresh TLS handshake.
      agent: false
    };
    if (servername) {
      reqOptions.servername = servername;
    }

    const req = https.request(reqOptions, (res) => {
      const peerCert = typeof res.socket?.getPeerCertificate === 'function'
        ? res.socket.getPeerCertificate(true)
        : null;
      const authorized = res.socket?.authorized ?? false;
      const authorizationError = res.socket?.authorizationError ?? null;

      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const buffer = Buffer.concat(chunks);
        const text = buffer.toString('utf8');
        let json = null;
        if ((res.headers['content-type'] || '').includes('application/json')) {
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
        }
        resolve({
          status: res.statusCode,
          headers: res.headers,
          text,
          buffer,
          json,
          tls: { authorized, authorizationError, peerCert }
        });
      });
    });

    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function prepareTempEnv() {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vre-pilot-trusted-https-'));
  const certsDir = path.join(rootDir, 'certs');
  const dataDir = path.join(rootDir, 'data');
  const mediaDir = path.join(rootDir, 'media');
  const storageDir = path.join(rootDir, 'storage');
  const rogueDir = path.join(rootDir, 'rogue');

  for (const dir of [certsDir, dataDir, mediaDir, storageDir, rogueDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  return {
    rootDir,
    certsDir,
    dataDir,
    mediaDir,
    storageDir,
    rogueDir,
    cleanup() {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  };
}

function generateRogueCa(rogueDir) {
  const rogueKey = path.join(rogueDir, 'rogue-ca.key');
  const rogueCrt = path.join(rogueDir, 'rogue-ca.crt');
  execFileSync(
    'openssl',
    [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', rogueKey,
      '-out', rogueCrt,
      '-days', '1',
      '-subj', '/CN=Rogue Untrusted CA/O=Test/OU=Negative'
    ],
    { stdio: 'ignore' }
  );
  return fs.readFileSync(rogueCrt, 'utf8');
}

function makeServerOptions(env) {
  return {
    host: '127.0.0.1',
    httpPort: 0,
    httpsPort: 0,
    certsDir: env.certsDir,
    dataDir: env.dataDir,
    mediaRoot: env.mediaDir,
    autoScan: true,
    disableHeartbeat: true,
    quiet: true,
    pilot: {
      enabled: true,
      enableTestHeaders: true,
      storageDir: env.storageDir,
      instanceId: 'pilot-trusted-https-test'
    }
  };
}

console.log('=== PILOT TRUSTED HTTPS CERTIFICATE CHAIN VERIFICATION ===\n');

const env = prepareTempEnv();

try {
  let srv = await createVreconderServer(makeServerOptions(env));
  const caCertPath = path.join(env.certsDir, 'ca.crt');
  const serverCertPath = path.join(env.certsDir, 'server.crt');

  try {
    assert.ok(fs.existsSync(caCertPath), 'Expected ca.crt to be generated in isolated certsDir');
    assert.ok(fs.existsSync(serverCertPath), 'Expected server.crt to be generated in isolated certsDir');
    const caPem = fs.readFileSync(caCertPath, 'utf8');

    await test('1. GET /api/pilot/status succeeds with ca: caPem and rejectUnauthorized: true', async () => {
      const res = await trustedHttpsRequest(srv.httpsPort, {
        path: '/api/pilot/status',
        ca: caPem
      });
      assert.equal(res.status, 200);
      assert.equal(res.json?.pilotEnabled, true);
      assert.equal(res.tls.authorized, true);
      assert.equal(res.tls.authorizationError, null);
    });

    await test('2. End-to-end pairing flow (create -> exchange -> GET /api/videos) succeeds with rejectUnauthorized: true', async () => {
      const createRes = await trustedHttpsRequest(srv.httpsPort, {
        method: 'POST',
        path: '/api/pairing/create',
        ca: caPem
      });
      assert.equal(createRes.status, 200);
      assert.ok(typeof createRes.json?.code === 'string' && createRes.json.code.length >= 8);

      const exchangeRes = await trustedHttpsRequest(srv.httpsPort, {
        method: 'POST',
        path: '/api/pairing/exchange',
        headers: PHONE_HEADERS,
        body: { code: createRes.json.code },
        ca: caPem
      });
      assert.equal(exchangeRes.status, 200);
      assert.equal(exchangeRes.json?.paired, true);

      const setCookie = Array.isArray(exchangeRes.headers['set-cookie'])
        ? exchangeRes.headers['set-cookie'][0]
        : exchangeRes.headers['set-cookie'];
      assert.ok(typeof setCookie === 'string' && setCookie.startsWith('vre_session='));
      const cookiePair = setCookie.split(';')[0];

      const videosRes = await trustedHttpsRequest(srv.httpsPort, {
        path: '/api/videos',
        headers: { ...PHONE_HEADERS, Cookie: cookiePair },
        ca: caPem
      });
      assert.equal(videosRes.status, 200);
      assert.ok(Array.isArray(videosRes.json?.videos));
    });

    await test('3. Leaf server certificate SAN includes 127.0.0.1 and candidate LAN IPs from getLocalIPs()', async () => {
      const res = await trustedHttpsRequest(srv.httpsPort, {
        path: '/api/pilot/status',
        ca: caPem
      });
      assert.ok(res.tls.peerCert?.raw, 'Expected peer certificate raw DER buffer from TLS socket');

      const peerX509 = new crypto.X509Certificate(res.tls.peerCert.raw);
      const diskX509 = new crypto.X509Certificate(fs.readFileSync(serverCertPath));
      assert.equal(peerX509.fingerprint256, diskX509.fingerprint256, 'Live TLS leaf cert must match server.crt on disk');

      const san = peerX509.subjectAltName || '';
      assert.ok(san.includes('IP Address:127.0.0.1'), `Expected IP Address:127.0.0.1 in SAN, got: ${san}`);

      const localIps = getLocalIPs();
      for (const ip of localIps) {
        assert.ok(
          san.includes(`IP Address:${ip}`),
          `Expected candidate LAN IP ${ip} in SAN, got: ${san}`
        );
      }
    });

    await test('4. Negative trust: rogue self-signed CA is rejected under rejectUnauthorized: true', async () => {
      const rogueCaPem = generateRogueCa(env.rogueDir);
      await assert.rejects(
        () => trustedHttpsRequest(srv.httpsPort, {
          path: '/api/pilot/status',
          ca: rogueCaPem
        }),
        (err) => {
          const code = err?.code || '';
          const msg = err?.message || '';
          return (
            /UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN|ERR_TLS_CERT_IN_CHAIN|DEPTH_ZERO_SELF_SIGNED_CERT|UNABLE_TO_GET_ISSUER_CERT/i.test(code) ||
            /unable to verify|self-signed|certificate/i.test(msg)
          );
        }
      );
    });

    await test('5. Negative trust: mismatched servername is rejected with ALTNAME / hostname mismatch', async () => {
      await assert.rejects(
        () => trustedHttpsRequest(srv.httpsPort, {
          path: '/api/pilot/status',
          ca: caPem,
          servername: 'wrong-host.invalid'
        }),
        (err) => {
          const code = err?.code || '';
          const msg = err?.message || '';
          return code === 'ERR_TLS_CERT_ALTNAME_INVALID' || /altname|hostname|mismatch/i.test(msg);
        }
      );
    });

    await test('6. Restart stability: ca.crt and server.crt SHA-256 unchanged and previously loaded caPem still trusted', async () => {
      const caShaBefore = sha256File(caCertPath);
      const serverShaBefore = sha256File(serverCertPath);

      await srv.close();
      srv = await createVreconderServer(makeServerOptions(env));

      const caShaAfter = sha256File(caCertPath);
      const serverShaAfter = sha256File(serverCertPath);
      assert.equal(caShaAfter, caShaBefore, 'ca.crt SHA-256 must remain unchanged across restart');
      assert.equal(serverShaAfter, serverShaBefore, 'server.crt SHA-256 must remain unchanged across restart');

      const res = await trustedHttpsRequest(srv.httpsPort, {
        path: '/api/pilot/status',
        ca: caPem
      });
      assert.equal(res.status, 200);
      assert.equal(res.json?.pilotEnabled, true);
      assert.equal(res.tls.authorized, true);
    });
  } finally {
    await srv.close();
  }
} finally {
  env.cleanup();
}

console.log(`\n=== SUMMARY: ${passed} passed, ${failed} failed ===`);
if (failed > 0) process.exit(1);
