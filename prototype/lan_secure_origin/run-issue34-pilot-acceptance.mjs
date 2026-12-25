#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

const PILOT_SUITES = [
  { id: '#35', file: 'prototype/lan_secure_origin/test-playback-queue-policy.mjs' },
  { id: '#36', file: 'prototype/lan_secure_origin/test-catalog-snapshot-provider.mjs' },
  { id: '34.3-main', file: 'prototype/lan_secure_origin/test-stash-graphql-mapper.mjs' },
  { id: '34.3-reg', file: 'prototype/lan_secure_origin/test-stash-graphql-mapper-regressions.mjs' },
  { id: '34.4-ledger', file: 'prototype/lan_secure_origin/test-watch-history-ledger.mjs' },
  { id: '34.4-persist', file: 'prototype/lan_secure_origin/test-watch-history-persistence.mjs' },
  { id: '34.4-ckpt', file: 'prototype/lan_secure_origin/test-watch-history-checkpoint.mjs' },
  { id: '34.4-rely', file: 'prototype/lan_secure_origin/test-watch-history-reliability.mjs' },
  { id: '#29-policy', file: 'prototype/lan_secure_origin/test-lan-authority-policy.mjs' },
  { id: '#29-http', file: 'prototype/lan_secure_origin/test-lan-auth-http.mjs' },
  { id: '#29-int', file: 'prototype/lan_secure_origin/test-issue-29-offline-integration.mjs' },
  { id: '#34-int', file: 'prototype/lan_secure_origin/test-issue-34-offline-integration.mjs' },
  { id: '#34-svc-e2e', file: 'prototype/lan_secure_origin/test-watch-history-service-e2e.mjs' },
  { id: 'pilot-srv', file: 'prototype/lan_secure_origin/test-server-pilot-integration.mjs' },
  { id: 'pilot-evt', file: 'prototype/lan_secure_origin/test-watch-event-collector.mjs' },
  { id: 'pilot-diag', file: 'prototype/lan_secure_origin/test-pilot-diagnostics.mjs' },
  { id: 'safari-diag', file: 'prototype/lan_secure_origin/test-safari-diagnostics-lifecycle.mjs' },
  { id: 'pilot-prefs', file: 'prototype/lan_secure_origin/test-pilot-preferences.mjs' },
  { id: 'real-trial', file: 'prototype/lan_secure_origin/test-real-media-trial-provider.mjs' },
  { id: 'real-acc', file: 'prototype/lan_secure_origin/test-real-media-pilot-acceptance.mjs' },
  { id: 'real-e2e', file: 'prototype/lan_secure_origin/test-real-media-e2e-launcher.mjs' },
  { id: 'real-cli', file: 'prototype/lan_secure_origin/test-real-media-cli-real-start.mjs' },
  { id: 'ctrl-dir', file: 'prototype/lan_secure_origin/test-controlled-directory-browser.mjs' },
  { id: 'reg-bridge', file: 'prototype/lan_secure_origin/test-preflight-registry-bridge.mjs' },
  { id: 'batch-prb', file: 'prototype/lan_secure_origin/test-batch-probe-manifest.mjs' },
  { id: 'pilot-queue', file: 'prototype/lan_secure_origin/test-pilot-queue-client.mjs' },
  { id: 'pilot-https', file: 'prototype/lan_secure_origin/test-pilot-https-pairing.mjs' },
  { id: 'pilot-trust', file: 'prototype/lan_secure_origin/test-pilot-https-trusted.mjs' },
  { id: 'pilot-thresh', file: 'prototype/lan_secure_origin/test-pilot-trial-threshold-e2e.mjs' },
  { id: 'pilot-launch', file: 'prototype/lan_secure_origin/test-pilot-launcher.mjs' },
  { id: 'pilot-e2e', file: 'prototype/lan_secure_origin/test-pilot-browser-e2e.mjs' }
];

const LINE_CHECK = {
  id: 'line-limits',
  file: 'scripts/check-line-limits.mjs',
  args: ['prototype/lan_secure_origin']
};

function runCheck(label, scriptRel, extraArgs = []) {
  const start = performance.now();
  const res = spawnSync(process.execPath, [path.join(REPO_ROOT, scriptRel), ...extraArgs], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: 'pipe'
  });
  const elapsedMs = Math.round(performance.now() - start);
  const exitCode = res.status ?? 1;
  return { label, scriptRel, exitCode, elapsedMs, stdout: res.stdout || '', stderr: res.stderr || '' };
}

console.log('============================================================');
console.log('VREconder Issue #34 Player Pilot Unified Acceptance Runner');
console.log('============================================================');

const results = [];
let failedCount = 0;

for (const suite of PILOT_SUITES) {
  const r = runCheck(suite.id, suite.file);
  results.push(r);
  const status = r.exitCode === 0 ? 'PASS' : 'FAIL';
  console.log(`[${status}] ${r.label.padEnd(12)} exit=${r.exitCode} (${r.elapsedMs}ms) ${r.scriptRel}`);
  if (r.exitCode !== 0) {
    failedCount++;
    if (r.stdout) console.error(r.stdout);
    if (r.stderr) console.error(r.stderr);
  }
}

const lineRes = runCheck(LINE_CHECK.id, LINE_CHECK.file, LINE_CHECK.args);
results.push(lineRes);
const lineStatus = lineRes.exitCode === 0 ? 'PASS' : 'FAIL';
console.log(`[${lineStatus}] ${lineRes.label.padEnd(12)} exit=${lineRes.exitCode} (${lineRes.elapsedMs}ms) ${lineRes.scriptRel} ${LINE_CHECK.args.join(' ')}`);
if (lineRes.exitCode !== 0) {
  failedCount++;
  if (lineRes.stdout) console.error(lineRes.stdout);
  if (lineRes.stderr) console.error(lineRes.stderr);
}

console.log('------------------------------------------------------------');
console.log(`TOTAL CHECKS: ${results.length} | PASSED: ${results.length - failedCount} | FAILED: ${failedCount}`);

if (failedCount > 0) {
  process.exit(1);
}
console.log('OVERALL PILOT ACCEPTANCE: PASS');
