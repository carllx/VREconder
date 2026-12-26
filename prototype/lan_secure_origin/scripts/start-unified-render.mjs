import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createVreconderServer } from '../server.mjs';
import { hydrateAdmissionFromRegistry } from '../src/server/preflight-router.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const PROTO_ROOT = path.resolve(SCRIPT_DIR, '..');

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('=');
    if (eq > 0) {
      out[a.slice(2, eq)] = a.slice(eq + 1);
    } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      out[a.slice(2)] = argv[++i];
    } else {
      out[a.slice(2)] = true;
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const dataDir = path.resolve(String(args['data-dir'] || PROTO_ROOT));
const certsDir = path.resolve(String(args['certs-dir'] || path.join(PROTO_ROOT, 'certs')));
const mediaRoot = args['media-root'] ? path.resolve(String(args['media-root'])) : path.resolve('G:\\Media\\VR\\Render');
const httpPort = Number(args['http-port'] ?? 8080);
const httpsPort = Number(args['https-port'] ?? 8443);
const host = String(args.host || '0.0.0.0');
const dryRun = Boolean(args['dry-run']);

for (const name of ['ca.crt', 'server.crt', 'server.key']) {
  const p = path.join(certsDir, name);
  if (!fs.existsSync(p)) {
    throw new Error(`Missing required TLS file: ${p}`);
  }
}

const hydrateStats = hydrateAdmissionFromRegistry({ baseDir: dataDir });
const config = { host, httpPort, httpsPort, dataDir, certsDir, mediaRoot, hydrateStats };
if (dryRun) {
  console.log('UNIFIED_LAUNCHER_DRY_RUN=' + JSON.stringify(config));
  process.exit(0);
}

const server = await createVreconderServer({
  host,
  httpPort,
  httpsPort,
  certsDir,
  dataDir,
  mediaRoot,
  autoScan: true,
  disableHeartbeat: false,
  quiet: false,
  pilot: {
    enabled: true,
    storageDir: dataDir,
    authorizedRoots: [mediaRoot]
  }
});

console.log('UNIFIED_SERVER_READY=' + JSON.stringify({
  httpPort: server.httpPort,
  httpsPort: server.httpsPort,
  dataDir,
  certsDir,
  mediaRoot,
  hydrateStats
}));

const shutdown = async () => {
  await server.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
