import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getLocalIPs,
  ensureCertificates,
  isLoopbackIp,
  getActiveMediaRoot,
  setActiveMediaRoot,
  scanRealVRVideos,
  getCachedVideos
} from './src/server/cert-helper.mjs';
import { streamVideo, getRecentRangeLifecycles, onActiveStreamCountChange } from './src/media/video-streamer.mjs';
import { recordPlayerLoadFromTelemetry } from './src/normalization/player-load-evidence.mjs';
import { handlePreflightRoutes, getEngineInstance, notifyPlaybackChange, checkPlaybackAdmission, isActiveBatchProbeTarget } from './src/server/preflight-router.mjs';
import { handleProfileRoutes } from './src/server/profile-router.mjs';
import { recordIncident } from './src/telemetry/incident-store.mjs';
import { handleMediaHealthRoutes } from './src/health/media-health-router.mjs';
import { createPilotRouter } from './src/server/pilot-router.mjs';
import { createPilotDiagnosticsHandler } from './src/server/pilot-diagnostics-router.mjs';
import { createServerControlledDirectory, resolveControlledMediaPath } from './src/server/controlled-directory-router.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_HTTP_PORT = 8080;
const DEFAULT_HTTPS_PORT = 8443;

// Hook normalization engine to active video streams
const engine = getEngineInstance();
onActiveStreamCountChange(count => {
  engine.notifyPlaybackState(count > 0);
  notifyPlaybackChange(count, count > 0);
});

function renderOnboardingPage(res, httpsPort) {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  const localIps = getLocalIPs();
  const primaryIp = localIps.find(ip => ip.startsWith('192.168.')) || localIps[0] || '127.0.0.1';
  res.end(`<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>VREconder CA Onboarding</title><style>body{font-family:-apple-system,sans-serif;padding:20px;line-height:1.6;background:#0f172a;color:#f8fafc;margin:0;}.card{background:#1e293b;border-radius:12px;padding:16px;margin-bottom:16px;border:1px solid #334155;}.btn{display:inline-block;background:#2563eb;color:white;padding:12px 18px;border-radius:8px;text-decoration:none;font-weight:bold;margin:8px 0;}.btn-green{background:#16a34a;}code{background:#334155;padding:2px 6px;border-radius:4px;font-size:0.9em;color:#38bdf8;}ol{padding-left:20px;}li{margin-bottom:8px;}.badge{display:inline-block;padding:3px 8px;border-radius:4px;font-size:0.8em;font-weight:bold;background:#0284c7;}</style></head><body><h2>🔒 VREconder Local HTTPS CA Setup</h2><div class="card"><span class="badge">Step 1</span><h3>Download & Install Root CA Profile</h3><p>Tap below in iPhone Safari to download the root certificate:</p><a class="btn" href="/ca.crt">📥 Download Root CA Profile</a><ol><li>Tap <b>Allow</b> when Safari asks to download profile.</li><li>Open iPhone <b>Settings</b> &rarr; tap <b>Profile Downloaded</b> &rarr; tap <b>Install</b>.</li></ol></div><div class="card"><span class="badge">Step 2</span><h3>Enable Full Trust for Root CA</h3><ol><li>In iPhone <b>Settings</b>, go to: <code>General &gt; About &gt; Certificate Trust Settings</code>.</li><li>Turn ON <b>VREconder LAN Root CA</b> &rarr; tap <b>Continue</b>.</li></ol></div><div class="card"><span class="badge">Step 3</span><h3>Open Secure VR Player</h3><a class="btn btn-green" href="https://${primaryIp}:${httpsPort}/">🚀 Open HTTPS VR Player (https://${primaryIp}:${httpsPort})</a></div></body></html>`);
}

function getAllowedRoots() {
  const primary = getActiveMediaRoot();
  const roots = [primary];
  const renderRoot = 'G:\\Media\\VR\\Render';
  if (fs.existsSync(renderRoot)) roots.push(renderRoot);
  return roots;
}

function resolveSecureMediaPath(relParam, controlledManager = null) {
  return resolveControlledMediaPath(relParam, controlledManager, getAllowedRoots());
}

function listenServer(server, port, host) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve(server.address().port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

function closeServer(server) {
  if (!server) return Promise.resolve();
  return new Promise((resolve) => {
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
    server.close(() => resolve());
  });
}

/**
 * Creates and starts the VREconder HTTP + HTTPS server.
 * Pilot features (pairing, #29 LAN auth enforcement, #34 watch history/queue)
 * are OFF by default (`pilot: { enabled: false }`).
 */
export async function createVreconderServer(options = {}) {
  const host = options.host ?? '0.0.0.0';
  const requestedHttpPort = options.httpPort ?? DEFAULT_HTTP_PORT;
  const requestedHttpsPort = options.httpsPort ?? DEFAULT_HTTPS_PORT;
  const disableHttp = Boolean(options.disableHttp);
  const disableHttps = Boolean(options.disableHttps);
  const certsDir = options.certsDir || path.join(__dirname, 'certs');
  const dataDir = options.dataDir || __dirname;
  const autoScan = options.autoScan !== false;
  const disableHeartbeat = Boolean(options.disableHeartbeat);
  const quiet = Boolean(options.quiet);

  const sseClients = new Set();
  function broadcastCalibrationEvent(payload) {
    const msg = `data: ${JSON.stringify(payload)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(msg);
      } catch (e) {
        sseClients.delete(client);
      }
    }
  }

  const controlledManager = createServerControlledDirectory(options.pilot, dataDir, {
    setActiveMediaRoot, getCachedVideos, broadcastCalibrationEvent
  });
  const pilot = createPilotRouter({
    enabled: false,
    baseDir: dataDir,
    ...(options.pilot || {}),
    ...(controlledManager ? { controlledDirectoryManager: controlledManager } : {})
  });
  const realMediaProvider = options.pilot?.realMediaProvider || null;
  const handlePilotDiagnosticsRoute = createPilotDiagnosticsHandler({ quiet });

  let latestTelemetry = null;
  let lastLoggedPerfWindowSeq = -1;
  let lastIphoneTelemetryAt = 0;
  let boundHttpsPort = requestedHttpsPort;

  async function handleRequest(req, res, isHttps) {
    const urlObj = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = urlObj.pathname;

    if (!quiet && pathname !== '/api/calibration/events' && pathname !== '/api/telemetry') {
      console.log(`[REQ] ${req.method} ${pathname} (${req.socket.remoteAddress})`);
    }

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, HEAD, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (await pilot.handlePilotRoutes(req, res, pathname, urlObj, isHttps, dataDir)) {
      return;
    }

    if (pilot.pilotEnabled && await handlePilotDiagnosticsRoute(req, res, pathname, isHttps, pilot)) {
      return;
    }

    const probeRel = (options.allowPairingFreeProbe === true && isHttps && pathname === '/video' && req.method === 'GET' && urlObj.searchParams.get('batchProbe') === '1')
      ? urlObj.searchParams.get('path') : null;
    const isPairingFreeProbeVideo = Boolean(probeRel && isActiveBatchProbeTarget(resolveSecureMediaPath(probeRel, controlledManager)));
    const authCheck = isPairingFreeProbeVideo ? { handled: false, allowed: true, auth: null } : pilot.authorizeLegacyRoute(req, res, pathname, isHttps);
    if (authCheck.handled || !authCheck.allowed) {
      return;
    }
    const auth = authCheck.auth;

    if (pathname === '/manifest.json') {
      const manifestPath = path.join(__dirname, 'manifest.json');
      if (fs.existsSync(manifestPath)) {
        res.writeHead(200, { 'Content-Type': 'application/manifest+json; charset=utf-8' });
        fs.createReadStream(manifestPath).pipe(res);
        return;
      }
    }

    if (pathname === '/ca.crt' || pathname === '/download-ca') {
      const caFile = path.join(certsDir, 'ca.crt');
      if (fs.existsSync(caFile)) {
        res.writeHead(200, {
          'Content-Type': 'application/x-x509-ca-cert',
          'Content-Disposition': 'attachment; filename="vreconder-ca.crt"'
        });
        fs.createReadStream(caFile).pipe(res);
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('CA certificate not generated yet');
      return;
    }

    const resolveForPreflight = (p) => (pilot.pilotEnabled && realMediaProvider ? (realMediaProvider.isPathAllowed(p)?.fullPath || null) : resolveSecureMediaPath(p, controlledManager));
    if (handlePreflightRoutes(req, res, pathname, __dirname, getAllowedRoots(), resolveForPreflight)) {
      return;
    }

    if (handleProfileRoutes(req, res, pathname, dataDir)) {
      return;
    }

    if (handleMediaHealthRoutes(req, res, pathname)) {
      return;
    }

    if (pathname === '/api/calibration/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
        'Access-Control-Allow-Origin': '*'
      });
      res.write(': ping\n\n');
      res.write('data: {"type":"connected"}\n\n');
      sseClients.add(res);
      req.on('close', () => { sseClients.delete(res); });
      return;
    }

    if (pathname === '/api/calibration/control' && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        try {
          const payload = JSON.parse(body);
          broadcastCalibrationEvent(payload);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'ok', broadcasted: true }));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
      });
      return;
    }

    if (pathname === '/api/log' && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        try {
          const item = JSON.parse(body);
          const isStall = (typeof item.message === 'string' && item.message.startsWith('STALL_')) || (item.data && item.data.type === 'STALL_SNAPSHOT');
          if (isStall) {
            const stallData = item.data || {};
            const mediaPath = stallData.mediaPath || (stallData.mediaState ? stallData.mediaState.mediaPath : null);
            stallData.serverRangeEvidence = getRecentRangeLifecycles({ sinceMs: 30000, mediaPath, limit: 10 });
            item.data = stallData;
          }
          const line = `[${new Date().toISOString()}] [${req.socket.remoteAddress}] [${item.level || 'INFO'}] ${item.message} ${item.data ? JSON.stringify(item.data) : ''}\n`;
          fs.appendFileSync(path.join(dataDir, 'live_client.log'), line);

          if (item.message === 'MEDIA_PLAYBACK_BLOCKED_BY_POLICY' || item.message === 'MEDIA_PLAYBACK_ERROR') {
            try {
              const d = item.data || {};
              recordIncident({
                eventType: item.message,
                severity: item.level === 'ERROR' ? 'ERROR' : 'WARN',
                fingerprintId: d.fingerprintId || null,
                localMediaName: d.mediaName || (d.mediaPath ? d.mediaPath.split('/').pop() : ''),
                localMediaPath: d.mediaPath || '',
                classification: d.classification || (item.message === 'MEDIA_PLAYBACK_ERROR' ? (d.name || 'MEDIA_PLAYBACK_ERROR') : 'UNCLASSIFIED'),
                reason: d.reason || (d.message ? `${d.name || 'ERROR'}: ${d.message}` : (d.name || item.message)),
                matchedEnvelopeId: d.matchedEnvelopeId || null,
                allowedNextActions: Array.isArray(d.allowedNextActions) ? d.allowedNextActions : [],
                occurrenceSource: 'client_telemetry',
                metadata: {
                  clientIp: req.socket.remoteAddress,
                  generation: d.generation,
                  code: d.code,
                  readyState: d.readyState,
                  networkState: d.networkState,
                  videoWidth: d.videoWidth,
                  videoHeight: d.videoHeight
                }
              });
            } catch (incErr) {
              console.warn('[Server] Failed to record client incident:', incErr.message);
            }
          }

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: e.message }));
        }
      });
      return;
    }

    if (pathname === '/api/telemetry' && req.method === 'GET') {
      const now = Date.now();
      const ageMs = lastIphoneTelemetryAt > 0 ? (now - lastIphoneTelemetryAt) : -1;
      let state = 'offline';
      if (ageMs >= 0 && ageMs <= 3000) state = 'active';
      else if (ageMs > 3000 && ageMs <= 10000) state = 'stale';

      const payload = {
        serverOnline: true,
        iphoneStatus: {
          state,
          ageMs: ageMs >= 0 ? ageMs : null,
          lastSeenAt: lastIphoneTelemetryAt > 0 ? new Date(lastIphoneTelemetryAt).toISOString() : null
        },
        latestTelemetry: latestTelemetry || null
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(auth ? auth.sanitize(payload) : payload, null, 2));
      return;
    }

    if (pathname === '/api/telemetry' && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        try {
          const payload = JSON.parse(body);
          payload.serverTimestamp = new Date().toISOString();
          payload.clientIp = req.socket.remoteAddress;

          if (payload.type === 'telemetry_sync') {
            lastIphoneTelemetryAt = Date.now();
            latestTelemetry = payload;
            recordPlayerLoadFromTelemetry({ dataDir, mediaRoot, payload });
            if (payload.perf && typeof payload.perf.windowSeq === 'number') {
              if (payload.perf.windowSeq !== lastLoggedPerfWindowSeq) {
                lastLoggedPerfWindowSeq = payload.perf.windowSeq;
                const perfLog = path.join(dataDir, 'prototype_perf_telemetry.log');
                const p = payload.perf;
                const cad = p.cadence || {};
                const ft = p.frameTimeMs || {};
                const pb = p.playback || {};
                const q = pb.quality || {};
                const mName = payload.mediaName || (payload.mediaPath ? payload.mediaPath.split('/').pop() : '--');
                const dDrop = (typeof q.windowDeltaDropped !== 'undefined') ? q.windowDeltaDropped : '--';
                const dTot = (typeof q.windowDeltaTotal !== 'undefined') ? q.windowDeltaTotal : '--';
                const dRate = (typeof q.windowDropRate !== 'undefined') ? q.windowDropRate + '%' : '--';
                const line = `[${payload.serverTimestamp}] Win:#${p.windowSeq} Mode:${p.performanceMode} Scale:${p.renderScale}x Media:${mName} Net:${pb.networkState} | rAF:${cad.rafPerSec} rVFC:${cad.rvfcPerSec} VidUp:${cad.videoUploadsPerSec} | avgFT:${ft.avg}ms p95FT:${ft.p95}ms | WinDropRate:${dRate} (dDrop:${dDrop}/dTot:${dTot})\n`;
                fs.appendFileSync(perfLog, line, 'utf8');
              }
            }
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'ok', received: true }));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
      });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/diagnostic-session') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        try {
          const payload = JSON.parse(body);
          payload.serverTimestamp = new Date().toISOString();
          payload.clientIp = req.socket.remoteAddress;
          fs.appendFileSync(path.join(dataDir, 'diagnostic_sessions.log'), JSON.stringify(payload) + '\n', 'utf8');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'ok' }));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
      });
      return;
    }

    if (pathname === '/api/media-root' && req.method === 'GET') {
      const currentRoot = getActiveMediaRoot();
      const videos = getCachedVideos();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ root: currentRoot, videoCount: videos.length }));
      return;
    }

    if (pathname === '/api/media-root' && req.method === 'POST') {
      if (!isLoopbackIp(req.socket.remoteAddress)) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Media root mutation is only allowed from loopback PC interface (127.0.0.1)' }));
        return;
      }
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        try {
          const payload = JSON.parse(body);
          const result = setActiveMediaRoot(payload.root);
          broadcastCalibrationEvent({ type: 'media_root_updated', root: result.root, videoCount: result.videoCount });
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(result));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: err.message }));
        }
      });
      return;
    }

    if (pathname === '/api/videos') {
      let payload;
      if (pilot.pilotEnabled && realMediaProvider) {
        payload = realMediaProvider.listAllowedVideos();
      } else {
        if (controlledManager?.activeRoot && getActiveMediaRoot() !== controlledManager.activeRoot) {
          setActiveMediaRoot(controlledManager.activeRoot);
        }
        let videos = getCachedVideos();
        if (videos.length === 0) videos = scanRealVRVideos();
        payload = { mediaRoot: getActiveMediaRoot(), count: videos.length, videos };
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(auth ? auth.sanitize(payload) : payload));
      return;
    }

    if (pathname === '/video' || pathname === '/sample.mp4') {
      const relParam = urlObj.searchParams.get('path');
      let targetPath = null;
      if (pilot.pilotEnabled && realMediaProvider) {
        const check = realMediaProvider.isPathAllowed(relParam || realMediaProvider.listAllowedVideos()?.videos?.[0]?.fullPath || '');
        if (!check?.allowed) {
          res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'REAL_MEDIA_WHITELIST_DENIED', reason: check?.reason || 'Not in real-media whitelist' }));
          return;
        }
        targetPath = check.fullPath || check.resolvedPath || relParam;
      } else if (relParam) {
        targetPath = resolveSecureMediaPath(relParam, controlledManager);
        if (!targetPath) {
          if (!quiet) console.warn(`[Security] Path outside allowed roots or missing: ${relParam}`);
          res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Access denied or file not found in media roots');
          return;
        }
      } else {
        let videos = getCachedVideos();
        if (videos.length === 0) videos = scanRealVRVideos();
        if (videos.length > 0) targetPath = videos[0].fullPath;
      }

      if (targetPath && fs.existsSync(targetPath)) {
        if (pilot.pilotEnabled && urlObj.searchParams.get('batchProbe') === '1' && isActiveBatchProbeTarget(targetPath)) {
          streamVideo(req, res, targetPath);
          return;
        }
        checkPlaybackAdmission(targetPath).then(admission => {
          if (!admission.allowed) {
            if (!quiet) console.warn(`[Admission Gate] Denied direct stream request for incompatible media: ${targetPath} (${admission.classification}: ${admission.reason})`);
            res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({
              error: 'Playback admission denied by Safari compatibility policy',
              classification: admission.classification,
              reason: admission.reason,
              targetPath: relParam || path.basename(targetPath)
            }));
            return;
          }
          streamVideo(req, res, targetPath);
        }).catch(err => {
          console.error(`[Admission Gate] Error verifying playback admission:`, err);
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Error verifying playback admission');
        });
      } else {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Video not found');
      }
      return;
    }

    if (pathname === '/' || pathname === '/index.html') {
      if (!isHttps && !disableHttps) {
        renderOnboardingPage(res, boundHttpsPort);
        return;
      }
      const indexPath = path.join(__dirname, 'index.html');
      if (fs.existsSync(indexPath)) {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        fs.createReadStream(indexPath).pipe(res);
        return;
      }
    }

    let safePath = path.normalize(path.join(__dirname, pathname));
    if (pathname === '/controller') safePath = path.join(__dirname, 'controller.html');
    if (pathname === '/native-diag' || pathname === '/native-diag.html') safePath = path.join(__dirname, 'native-video-diag.html');
    if (pathname === '/upload-diag' || pathname === '/upload-diag.html') safePath = path.join(__dirname, 'webgl-upload-diag.html');

    if (safePath.startsWith(__dirname) && fs.existsSync(safePath) && fs.statSync(safePath).isFile()) {
      const ext = path.extname(safePath).toLowerCase();
      const mimeTypes = {
        '.html': 'text/html; charset=utf-8',
        '.js': 'text/javascript; charset=utf-8',
        '.mjs': 'text/javascript; charset=utf-8',
        '.css': 'text/css; charset=utf-8',
        '.json': 'application/json; charset=utf-8',
        '.png': 'image/png',
        '.svg': 'image/svg+xml'
      };
      if (mimeTypes[ext]) {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.writeHead(200, { 'Content-Type': mimeTypes[ext] });
        fs.createReadStream(safePath).pipe(res);
        return;
      }
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('404 Not Found');
  }

  if (!disableHttps) {
    ensureCertificates(certsDir);
  }
  if (controlledManager?.activeRoot) {
    setActiveMediaRoot(controlledManager.activeRoot);
  } else if (options.mediaRoot) {
    setActiveMediaRoot(options.mediaRoot);
  } else if (autoScan) {
    scanRealVRVideos();
  }

  const localIps = getLocalIPs();
  const primaryIp = localIps.find(ip => ip.startsWith('192.168.')) || localIps[0] || '127.0.0.1';

  let httpServer = null;
  let boundHttpPort = null;
  if (!disableHttp) {
    httpServer = http.createServer((req, res) => handleRequest(req, res, false));
    boundHttpPort = await listenServer(httpServer, requestedHttpPort, host);
    if (!quiet) {
      console.log(`[HTTP Server]  Running on http://${primaryIp}:${boundHttpPort} (for CA download / onboarding)`);
    }
  }

  let httpsServer = null;
  if (!disableHttps) {
    const httpsOptions = {
      key: fs.readFileSync(path.join(certsDir, 'server.key')),
      cert: fs.readFileSync(path.join(certsDir, 'server.crt'))
    };
    httpsServer = https.createServer(httpsOptions, (req, res) => handleRequest(req, res, true));
    boundHttpsPort = await listenServer(httpsServer, requestedHttpsPort, host);
    if (!quiet) {
      console.log(`[HTTPS Server] Running on https://${primaryIp}:${boundHttpsPort} (Secure VR Player)`);
      console.log(`[Media Root]   Streaming VR videos from: ${getActiveMediaRoot()}`);
      console.log(`\n============================================================`);
      console.log(`⚡ [Automated Safari Preflight / 兼容性因果测试]:`);
      console.log(`   👉 https://${primaryIp}:${boundHttpsPort}/compat-preflight`);
      console.log(`💻 [PC Controller / 电脑控制台]:`);
      console.log(`   👉 https://127.0.0.1:${boundHttpsPort}/controller.html`);
      console.log(`📱 [iPhone VR Headset / 手机VR头显]:`);
      console.log(`   👉 https://${primaryIp}:${boundHttpsPort}/`);
      console.log(`============================================================\n`);
    }
  }

  pilot.setBoundPorts({
    httpPort: boundHttpPort,
    httpsPort: disableHttps ? null : boundHttpsPort
  });

  const heartbeatTimer = disableHeartbeat
    ? null
    : setInterval(() => {
        broadcastCalibrationEvent({ type: 'heartbeat', timestamp: Date.now() });
      }, 3000);

  async function close() {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    for (const client of sseClients) {
      try { client.end(); } catch (_) {}
    }
    sseClients.clear();
    pilot.close();
    await Promise.all([closeServer(httpServer), closeServer(httpsServer)]);
  }

  return {
    host,
    httpPort: boundHttpPort,
    httpsPort: disableHttps ? null : boundHttpsPort,
    httpServer,
    httpsServer,
    pilot,
    close
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  createVreconderServer().catch((err) => {
    console.error('[Server] Fatal startup error:', err);
    process.exit(1);
  });
}
