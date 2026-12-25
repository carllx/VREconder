import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import https from 'node:https';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createVreconderServer } from './server.mjs';
import { ensureCertificates, getLocalIPs } from './src/server/cert-helper.mjs';
import { createPilotSyntheticCatalogProvider } from './src/server/pilot-trial-catalog-provider.mjs';
import { createRealMediaTrialStore, createRealMediaTrialProvider } from './src/server/real-media-trial-provider.mjs';
import { importReadOnlyAdmissions } from './src/server/real-media-admission-importer.mjs';

const __filename = fileURLToPath(import.meta.url);

export const DEFAULT_PILOT_HOST = '127.0.0.1';
export const DEFAULT_HTTP_PORT = 8080;
export const DEFAULT_HTTPS_PORT = 8443;

const activeInProcessServers = new Map();

/** Resolves isolated directory paths for a pilot run. */
export function resolvePilotPaths(pilotDir) {
  const root = path.resolve(pilotDir || path.join(os.tmpdir(), 'vreconder-pilot'));
  return {
    pilotDir: root,
    certsDir: path.join(root, 'certs'),
    mediaDir: path.join(root, 'media'),
    storageDir: path.join(root, 'storage'),
    pidFile: path.join(root, 'pilot.pid.json'),
    diagnosticsFile: path.join(root, 'pilot_diagnostics.json')
  };
}

/** Checks whether a TCP port can be bound on the given host (0 = ephemeral). */
export function checkPortAvailable(host, port) {
  if (port === 0) {
    return Promise.resolve({ available: true, host, port: 0, ephemeral: true });
  }
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', (err) => {
      resolve({ available: false, host, port, code: err.code || 'ERR_PORT_UNAVAILABLE', error: err.message });
    });
    probe.once('listening', () => {
      probe.close(() => resolve({ available: true, host, port, ephemeral: false }));
    });
    probe.listen({ host, port, exclusive: true });
  });
}

/** Checks whether ffmpeg is available on PATH. */
export function checkFfmpegAvailable() {
  const res = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8', timeout: 5000 });
  if (res.status === 0) {
    const firstLine = (res.stdout || '').split(/\r?\n/)[0]?.trim() || 'ffmpeg available';
    return { ok: true, available: true, version: firstLine };
  }
  return { ok: false, available: false, error: res.error?.message || res.stderr?.trim() || 'ffmpeg not found' };
}

const SYNTHETIC_FIXTURE_SPECS = [
  { name: 'synth_a_warm_v2.mp4', label: 'CLIP A  WARM', accent: 'orange', colorBalance: 'rs=0.55:gs=0.18:bs=-0.50:rm=0.45:gm=0.12:bm=-0.45:rh=0.35:gh=0.08:bh=-0.35' },
  { name: 'synth_b_cool_v2.mp4', label: 'CLIP B  COOL', accent: 'cyan', colorBalance: 'rs=-0.50:gs=0.12:bs=0.55:rm=-0.45:gm=0.08:bm=0.45:rh=-0.35:gh=0.05:bh=0.35' }
];
const LEGACY_SYNTHETIC_FILENAMES = ['synth_alpha.mp4', 'synth_beta.mp4'];

function resolveDrawtextFontPrefix() {
  const candidates = [
    'C:/Windows/Fonts/arial.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
    '/System/Library/Fonts/Helvetica.ttc'
  ];
  const found = candidates.find((p) => fs.existsSync(p));
  return found ? `fontfile='${found.replace(/:/g, '\\:')}':` : '';
}

function generateSyntheticMp4(targetPath, spec) {
  const fontPrefix = resolveDrawtextFontPrefix();
  const bgFilter = [
    `testsrc2=size=1280x720:rate=24:duration=30`,
    `eq=saturation=0.45`,
    `colorbalance=${spec.colorBalance}`
  ].join(',');
  const filterComplex = [
    `[0:v]drawbox=x=0:y=692:w=1280:h=28:color=black@0.7:t=fill`,
    `drawbox=x=40:y=48:w=310:h=90:color=${spec.accent}@0.9:t=fill`,
    `drawtext=${fontPrefix}text='${spec.label}':x=60:y=76:fontsize=36:fontcolor=black`,
    `drawtext=${fontPrefix}text='t=%{pts\\:hms}':x=40:y=152:fontsize=30:fontcolor=white:box=1:boxcolor=black@0.65:boxborderw=8[bg];`,
    `[bg][1:v]overlay=x='(W*t/30)-W':y=694:shortest=1`
  ].join(',');
  const filterGraph = filterComplex.replace('[bg];,', '[bg];');

  const res = spawnSync(
    'ffmpeg',
    [
      '-v', 'error', '-y',
      '-f', 'lavfi', '-i', bgFilter,
      '-f', 'lavfi', '-i', `color=c=${spec.accent}:s=1280x24:r=24:d=30`,
      '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=mono',
      '-filter_complex', filterGraph,
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-movflags', '+faststart', '-shortest',
      targetPath
    ],
    { encoding: 'utf8', timeout: 120000 }
  );
  if (res.status !== 0 || !fs.existsSync(targetPath)) {
    throw new Error(`Failed to generate ${path.basename(targetPath)}: ${res.stderr || res.error?.message || 'unknown'}`);
  }
}

/** Ensures synth_a_warm_v2.mp4 and synth_b_cool_v2.mp4 exist in the isolated media dir. */
export function ensureSyntheticMediaFixtures(mediaDir, options = {}) {
  fs.mkdirSync(mediaDir, { recursive: true });
  for (const legacyName of LEGACY_SYNTHETIC_FILENAMES) {
    const legacyPath = path.join(mediaDir, legacyName);
    if (fs.existsSync(legacyPath)) {
      fs.unlinkSync(legacyPath);
    }
  }
  const fixtures = SYNTHETIC_FIXTURE_SPECS.map((spec) => {
    const targetPath = path.join(mediaDir, spec.name);
    const exists = fs.existsSync(targetPath) && fs.statSync(targetPath).size > 0;
    if (!exists || options.forceRegenerate) generateSyntheticMp4(targetPath, spec);
    return { name: spec.name, path: targetPath, sizeBytes: fs.statSync(targetPath).size };
  });
  return { ok: true, mediaDir, fixtures };
}

/** Builds a sanitized LAN trial preview config without binding 0.0.0.0. */
export function buildLanPreviewConfig(options = {}) {
  const httpPort = options.httpPort ?? DEFAULT_HTTP_PORT;
  const httpsPort = options.httpsPort ?? DEFAULT_HTTPS_PORT;
  const detectedLanIps = getLocalIPs();
  const primaryLanIp = detectedLanIps.find((ip) => ip.startsWith('192.168.')) || detectedLanIps[0] || '127.0.0.1';
  const legacy = Boolean(options.legacy);

  return {
    previewOnly: true,
    actualBoundHost: DEFAULT_PILOT_HOST,
    wouldBindHost: '0.0.0.0',
    lanSocketsOpened: false,
    httpPort,
    httpsPort,
    detectedLanIps,
    primaryLanIp,
    onboardingUrl: `http://${primaryLanIp}:${httpPort}/`,
    playerUrl: `https://${primaryLanIp}:${httpsPort}/`,
    pilotEnabled: !legacy,
    cliFlagToEnable: '--lan',
    note: 'Preview only. Automated runs bind 127.0.0.1 and never open 0.0.0.0 LAN ports.'
  };
}

function sanitizeCheckResult(preflight) {
  return {
    timestamp: preflight.timestamp,
    mode: preflight.legacy ? 'legacy' : 'pilot',
    pilotEnabled: !preflight.legacy,
    host: preflight.host,
    httpPort: preflight.httpPort,
    httpsPort: preflight.httpsPort,
    ok: preflight.ok,
    errors: preflight.errors,
    checks: {
      ports: preflight.checks.ports,
      ffmpeg: preflight.checks.ffmpeg,
      certs: { ok: preflight.checks.certs.ok, files: preflight.checks.certs.files || [], error: preflight.checks.certs.error || null },
      syntheticMedia: {
        ok: preflight.checks.syntheticMedia.ok,
        fixtures: (preflight.checks.syntheticMedia.fixtures || []).map((f) => ({ name: f.name, sizeBytes: f.sizeBytes })),
        error: preflight.checks.syntheticMedia.error || null
      },
      storage: { ok: preflight.checks.storage.ok, error: preflight.checks.storage.error || null }
    },
    lanPreview: preflight.lanPreview
  };
}

/** Runs all isolated pilot preflight checks and writes pilot_diagnostics.json. */
export async function runPilotPreflight(options = {}) {
  const host = options.lan ? '0.0.0.0' : (options.host ?? DEFAULT_PILOT_HOST);
  const httpPort = options.httpPort ?? DEFAULT_HTTP_PORT;
  const httpsPort = options.httpsPort ?? DEFAULT_HTTPS_PORT;
  const legacy = Boolean(options.legacy);
  const paths = resolvePilotPaths(options.pilotDir);

  fs.mkdirSync(paths.pilotDir, { recursive: true });
  const errors = [];

  const [httpCheck, httpsCheck] = await Promise.all([
    checkPortAvailable(host, httpPort),
    checkPortAvailable(host, httpsPort)
  ]);
  const sameNonZeroPort = httpPort !== 0 && httpPort === httpsPort;
  const portsOk = httpCheck.available && httpsCheck.available && !sameNonZeroPort;
  if (!httpCheck.available) errors.push(`HTTP port ${httpPort} unavailable on ${host}: ${httpCheck.error}`);
  if (!httpsCheck.available) errors.push(`HTTPS port ${httpsPort} unavailable on ${host}: ${httpsCheck.error}`);
  if (sameNonZeroPort) errors.push(`HTTP and HTTPS ports must differ (${httpPort})`);

  const ffmpeg = checkFfmpegAvailable();
  if (!ffmpeg.ok) errors.push(`ffmpeg check failed: ${ffmpeg.error}`);

  let certs = { ok: false, certsDir: paths.certsDir, files: [] };
  try {
    const certFiles = ensureCertificates(paths.certsDir);
    const allPresent = ['caCrt', 'serverCrt', 'serverKey']
      .every((k) => certFiles[k] && fs.existsSync(certFiles[k]) && fs.statSync(certFiles[k]).size > 0);
    if (!allPresent) throw new Error('Generated certificate files are missing or empty');
    certs = { ok: true, certsDir: paths.certsDir, files: ['ca.crt', 'server.crt', 'server.key'] };
  } catch (err) {
    certs = { ok: false, certsDir: paths.certsDir, files: [], error: err.message };
    errors.push(`Certificate check failed: ${err.message}`);
  }

  const skipSynthetic = Boolean((options.realMedia || options.controlledDir) && !legacy);
  let syntheticMedia = { ok: true, mediaDir: paths.mediaDir, fixtures: [], skipped: skipSynthetic };
  if (skipSynthetic) {
    fs.mkdirSync(paths.mediaDir, { recursive: true });
  } else {
    if (ffmpeg.ok) {
      try {
        syntheticMedia = ensureSyntheticMediaFixtures(paths.mediaDir, { forceRegenerate: Boolean(options.forceRegenerate) });
      } catch (err) {
        syntheticMedia = { ok: false, mediaDir: paths.mediaDir, fixtures: [], error: err.message };
        errors.push(`Synthetic MP4 generation failed: ${err.message}`);
      }
    } else {
      syntheticMedia = { ok: false, mediaDir: paths.mediaDir, fixtures: [], error: 'Skipped because ffmpeg is unavailable' };
    }
  }

  let storage = { ok: false, storageDir: paths.storageDir };
  try {
    fs.mkdirSync(paths.storageDir, { recursive: true });
    const probeFile = path.join(paths.storageDir, '.write-probe');
    fs.writeFileSync(probeFile, 'ok', 'utf8');
    fs.unlinkSync(probeFile);
    storage = { ok: true, storageDir: paths.storageDir };
  } catch (err) {
    storage = { ok: false, storageDir: paths.storageDir, error: err.message };
    errors.push(`Storage directory check failed: ${err.message}`);
  }

  const lanPreview = buildLanPreviewConfig({ httpPort, httpsPort, legacy });
  const preflight = {
    ok: errors.length === 0,
    timestamp: new Date().toISOString(),
    host,
    httpPort,
    httpsPort,
    legacy,
    pilotEnabled: !legacy,
    paths,
    errors,
    checks: { ports: { ok: portsOk, http: httpCheck, https: httpsCheck }, ffmpeg, certs, syntheticMedia, storage },
    lanPreview
  };

  const sanitized = sanitizeCheckResult(preflight);
  fs.writeFileSync(paths.diagnosticsFile, JSON.stringify(sanitized, null, 2), 'utf8');
  return { ...preflight, diagnosticsFile: paths.diagnosticsFile, sanitizedDiagnostics: sanitized };
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function readPidRecord(pidFile) {
  if (!fs.existsSync(pidFile)) return null;
  try {
    return JSON.parse(fs.readFileSync(pidFile, 'utf8'));
  } catch {
    return null;
  }
}

/** Starts an isolated VREconder pilot server on 127.0.0.1 and writes pilot.pid.json. */
export async function startIsolatedPilot(options = {}) {
  const preflight = await runPilotPreflight(options);
  if (!preflight.ok) {
    throw new Error(`Pilot preflight failed: ${preflight.errors.join('; ')}`);
  }

  const { paths, host, httpPort, httpsPort, legacy } = preflight;
  const existingPid = readPidRecord(paths.pidFile);
  if (existingPid && isPidAlive(existingPid.pid) && existingPid.pid !== process.pid) {
    throw new Error(`Pilot already running with PID ${existingPid.pid} (${paths.pidFile})`);
  }

  const controlledDir = !legacy && Boolean(options.controlledDir);
  const realMedia = !legacy && !controlledDir && Boolean(options.realMedia);
  const authorizedRoots = Array.isArray(options.authorizedRoots) ? options.authorizedRoots.map((r) => String(r).trim()).filter(Boolean) : [];
  const initialActiveRoot = options.initialActiveRoot || authorizedRoots[0] || null;
  const controlledStorageDir = path.join(paths.storageDir, 'controlled_dir');
  const pilotStorageDir = controlledDir ? controlledStorageDir : (realMedia ? path.join(paths.storageDir, 'real_media') : paths.storageDir);
  let realMediaProvider = null;
  let catalogProvider = null;

  if (realMedia) {
    const trialStore = createRealMediaTrialStore({ storageDir: pilotStorageDir });
    const patch = { enabled: true };
    if (Array.isArray(options.realRoots)) patch.roots = options.realRoots.map((r) => (typeof r === 'string' ? { path: r } : r));
    if (Array.isArray(options.realFiles)) patch.restrictedFiles = options.realFiles;
    if (options.maxTrialItems !== undefined) patch.maxTrialItems = options.maxTrialItems;
    else if (!fs.existsSync(trialStore.configPath)) patch.maxTrialItems = 5;
    let trialConfig = trialStore.updateConfig(patch);

    const admissionsPath = path.join(pilotStorageDir, 'real_media_admissions.json');
    let existingAdmissionsByPath = options.existingAdmissionsByPath || null;
    if (existingAdmissionsByPath) {
      fs.mkdirSync(pilotStorageDir, { recursive: true });
      const serializable = existingAdmissionsByPath instanceof Map ? Object.fromEntries(existingAdmissionsByPath) : existingAdmissionsByPath;
      fs.writeFileSync(admissionsPath, JSON.stringify(serializable, null, 2), 'utf8');
    } else if (!fs.existsSync(admissionsPath) || options.admissionCachePath) {
      const imported = importReadOnlyAdmissions({
        admissionCachePath: options.admissionCachePath,
        healthRegistryPath: options.healthRegistryPath,
        provisionalAdmissionsPath: options.provisionalAdmissionsPath,
        allowedRoots: trialConfig.roots.map((r) => r.path)
      });
      if (Object.keys(imported.admissionsByPath).length > 0) {
        for (const rec of Object.values(imported.admissionsByPath)) {
          try {
            const st = fs.statSync(rec.canonicalPath || rec.path);
            if (st.size === rec.sizeBytes && Math.floor(st.mtimeMs) === Math.floor(rec.mtimeMs)) rec.mtimeMs = st.mtimeMs;
          } catch {}
        }
        existingAdmissionsByPath = imported.admissionsByPath;
        fs.mkdirSync(pilotStorageDir, { recursive: true });
        fs.writeFileSync(admissionsPath, JSON.stringify(existingAdmissionsByPath, null, 2), 'utf8');
        const importedList = Object.values(imported.entriesByPath);
        const nextFiles = (Array.isArray(options.realFiles) || trialConfig.restrictedFiles.length > 0)
          ? trialConfig.restrictedFiles.map((f) => {
              const m = imported.entriesByPath[f.path] || importedList.find((e) => e.path.toLowerCase() === f.path.toLowerCase());
              return m ? { ...f, duration: f.duration ?? m.durationSeconds, durationSeconds: m.durationSeconds, fingerprintId: f.fingerprintId ?? m.fingerprintId } : f;
            })
          : importedList.map((e) => ({
              path: e.path, duration: e.durationSeconds, durationSeconds: e.durationSeconds,
              size: e.sizeBytes, mtimeMs: e.mtimeMs, fingerprintId: e.fingerprintId
            }));
        trialConfig = trialStore.updateConfig({ restrictedFiles: nextFiles });
      }
    } else if (fs.existsSync(admissionsPath)) {
      try { existingAdmissionsByPath = JSON.parse(fs.readFileSync(admissionsPath, 'utf8')); } catch {}
    }
    realMediaProvider = createRealMediaTrialProvider({ config: trialConfig, storageDir: pilotStorageDir, existingAdmissionsByPath });
    catalogProvider = realMediaProvider;
  } else if (!legacy && !controlledDir) {
    catalogProvider = createPilotSyntheticCatalogProvider({ mediaDir: paths.mediaDir });
  }

  const server = await createVreconderServer({
    host,
    httpPort,
    httpsPort,
    certsDir: paths.certsDir,
    dataDir: pilotStorageDir,
    mediaRoot: (controlledDir && initialActiveRoot) ? initialActiveRoot : paths.mediaDir,
    autoScan: false,
    disableHeartbeat: options.disableHeartbeat ?? true,
    quiet: options.quiet ?? true,
    pilot: {
      enabled: !legacy,
      storageDir: pilotStorageDir,
      ...(controlledDir ? { controlledDir: true, authorizedRoots, initialActiveRoot } : {}),
      ...(catalogProvider ? {
        stashSnapshotProvider: catalogProvider.stashSnapshotProvider,
        rootAvailability: catalogProvider.rootAvailability,
        instanceId: catalogProvider.instanceId,
        ...(realMediaProvider ? { realMediaProvider } : {})
      } : {})
    }
  });

  const pidRecord = {
    pid: process.pid, host: server.host, httpPort: server.httpPort, httpsPort: server.httpsPort,
    legacy, realMedia, controlledDir, pilotEnabled: !legacy, pilotDir: paths.pilotDir,
    certsDir: paths.certsDir, mediaDir: paths.mediaDir, storageDir: pilotStorageDir,
    startedAt: new Date().toISOString()
  };

  fs.writeFileSync(paths.pidFile, JSON.stringify(pidRecord, null, 2), 'utf8');
  activeInProcessServers.set(paths.pilotDir, server);

  return {
    host: server.host, httpPort: server.httpPort, httpsPort: server.httpsPort,
    legacy, pilotEnabled: !legacy, pilotDir: paths.pilotDir,
    pidFile: paths.pidFile, diagnosticsFile: paths.diagnosticsFile,
    preflight, server, stop: () => stopIsolatedPilot({ pilotDir: paths.pilotDir })
  };
}

async function waitForPortRelease(host, port, timeoutMs = 3000) {
  if (!port || port === 0) return true;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await checkPortAvailable(host, port)).available) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

async function terminateExternalPid(pid, timeoutMs = 3000) {
  if (!isPidAlive(pid)) return true;
  try { process.kill(pid, 'SIGTERM'); } catch {}

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  if (process.platform === 'win32' && isPidAlive(pid)) {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { encoding: 'utf8', timeout: 5000 });
    await new Promise((r) => setTimeout(r, 100));
  }
  return !isPidAlive(pid);
}

/** Stops an isolated pilot instance using pilot.pid.json and verifies port release. */
export async function stopIsolatedPilot(options = {}) {
  const paths = resolvePilotPaths(options.pilotDir);
  const record = readPidRecord(paths.pidFile);
  const inProcess = activeInProcessServers.get(paths.pilotDir);

  if (!record && !inProcess) {
    return { stopped: false, reason: 'not-running', pidFile: paths.pidFile, portReleased: true };
  }

  const host = record?.host || inProcess?.host || DEFAULT_PILOT_HOST;
  const httpPort = record?.httpPort ?? inProcess?.httpPort ?? null;
  const httpsPort = record?.httpsPort ?? inProcess?.httpsPort ?? null;
  const pid = record?.pid ?? process.pid;

  if (inProcess) {
    await inProcess.close();
    activeInProcessServers.delete(paths.pilotDir);
  } else if (pid !== process.pid) {
    await terminateExternalPid(pid);
  }

  if (fs.existsSync(paths.pidFile)) fs.unlinkSync(paths.pidFile);

  const [httpReleased, httpsReleased] = await Promise.all([
    waitForPortRelease(host, httpPort),
    waitForPortRelease(host, httpsPort)
  ]);

  return { stopped: true, pid, host, httpPort, httpsPort, pidFile: paths.pidFile, portReleased: httpReleased && httpsReleased };
}

function queryHttpsPilotStatus(host, port) {
  return new Promise((resolve) => {
    if (!port) return resolve(null);
    const req = https.get(
      { hostname: host === '0.0.0.0' ? '127.0.0.1' : host, port, path: '/api/pilot/status', rejectUnauthorized: false, timeout: 1500 },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => { raw += chunk; });
        res.on('end', () => {
          try { resolve({ statusCode: res.statusCode, body: JSON.parse(raw) }); }
          catch { resolve({ statusCode: res.statusCode, body: null }); }
        });
      }
    );
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}

/** Returns the live status of an isolated pilot instance. */
export async function getIsolatedPilotStatus(options = {}) {
  const paths = resolvePilotPaths(options.pilotDir);
  const record = readPidRecord(paths.pidFile);
  if (!record) {
    return { running: false, pilotDir: paths.pilotDir, pidFile: paths.pidFile, diagnosticsExists: fs.existsSync(paths.diagnosticsFile) };
  }
  const alive = isPidAlive(record.pid);
  const probe = alive ? await queryHttpsPilotStatus(record.host, record.httpsPort) : null;
  return {
    running: alive,
    ...record,
    pidFile: paths.pidFile,
    diagnosticsExists: fs.existsSync(paths.diagnosticsFile),
    endpointReachable: Boolean(probe && probe.statusCode === 200),
    pilotStatusEndpoint: probe?.body || null
  };
}

function parseCliArgs(argv) {
  const flags = {
    start: false, stop: false, status: false, prepareOnly: false, lanPreview: false,
    legacy: false, lan: false, json: false, realMedia: false, controlledDir: false
  };
  const boolFlags = {
    '--start': 'start', '--stop': 'stop', '--status': 'status',
    '--prepare-only': 'prepareOnly', '--lan-preview': 'lanPreview',
    '--legacy': 'legacy', '--lan': 'lan', '--json': 'json', '--real-media': 'realMedia',
    '--controlled-dir': 'controlledDir'
  };
  const valFlags = {
    '--pilot-dir': 'pilotDir', '--http-port': 'httpPort', '--https-port': 'httpsPort',
    '--real-roots': 'realRoots', '--real-files': 'realFiles', '--max-trial-items': 'maxTrialItems',
    '--authorized-roots': 'authorizedRoots',
    '--admission-cache': 'admissionCachePath', '--health-registry': 'healthRegistryPath',
    '--provisional-admissions': 'provisionalAdmissionsPath'
  };
  const intKeys = new Set(['httpPort', 'httpsPort', 'maxTrialItems']);
  const csvKeys = new Set(['realRoots', 'realFiles', 'authorizedRoots']);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (boolFlags[arg]) flags[boolFlags[arg]] = true;
    else if (valFlags[arg] && argv[i + 1] !== undefined) {
      const key = valFlags[arg];
      const raw = argv[++i];
      if (intKeys.has(key)) flags[key] = Number.parseInt(raw, 10);
      else if (csvKeys.has(key)) flags[key] = raw.split(',').map((s) => s.trim()).filter(Boolean);
      else flags[key] = raw;
    }
  }
  return flags;
}

async function runCli(argv) {
  const flags = parseCliArgs(argv);
  const opts = {
    pilotDir: flags.pilotDir,
    httpPort: Number.isFinite(flags.httpPort) ? flags.httpPort : undefined,
    httpsPort: Number.isFinite(flags.httpsPort) ? flags.httpsPort : undefined,
    legacy: flags.legacy,
    lan: flags.lan,
    realMedia: flags.realMedia,
    controlledDir: flags.controlledDir,
    authorizedRoots: flags.authorizedRoots,
    realRoots: flags.realRoots,
    realFiles: flags.realFiles,
    maxTrialItems: Number.isFinite(flags.maxTrialItems) ? flags.maxTrialItems : undefined,
    admissionCachePath: flags.admissionCachePath,
    healthRegistryPath: flags.healthRegistryPath,
    provisionalAdmissionsPath: flags.provisionalAdmissionsPath
  };

  if (flags.stop) {
    console.log(JSON.stringify(await stopIsolatedPilot(opts), null, 2));
    return;
  }
  if (flags.status) {
    console.log(JSON.stringify(await getIsolatedPilotStatus(opts), null, 2));
    return;
  }
  if (flags.lanPreview) {
    const preview = buildLanPreviewConfig(opts);
    const preflight = await runPilotPreflight({ ...opts, lan: false });
    console.log(JSON.stringify({ ...preview, preflightOk: preflight.ok, diagnosticsFile: preflight.diagnosticsFile }, null, 2));
    return;
  }
  if (flags.prepareOnly) {
    const preflight = await runPilotPreflight(opts);
    console.log(JSON.stringify(preflight.sanitizedDiagnostics, null, 2));
    if (!preflight.ok) process.exitCode = 1;
    return;
  }
  if (flags.start) {
    const handle = await startIsolatedPilot({ ...opts, quiet: flags.json });
    console.log(JSON.stringify({
      started: true, pid: process.pid, host: handle.host,
      httpPort: handle.httpPort, httpsPort: handle.httpsPort,
      legacy: handle.legacy, pilotEnabled: handle.pilotEnabled,
      pilotDir: handle.pilotDir, pidFile: handle.pidFile, diagnosticsFile: handle.diagnosticsFile
    }, null, 2));
    const shutdown = async () => { await handle.stop(); process.exit(0); };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    return;
  }

  console.error('Usage: node pilot-launcher.mjs <--start|--stop|--status|--prepare-only|--lan-preview> [--legacy] [--lan] [--pilot-dir <dir>] [--http-port <port>] [--https-port <port>]');
  process.exitCode = 1;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  runCli(process.argv.slice(2)).catch((err) => {
    console.error('[PilotLauncher] Error:', err.message);
    process.exit(1);
  });
}
