import path from 'node:path';
import { runRollingBackupReleasePlan } from '../src/normalization/rolling-backup-release-runner.mjs';

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) out[a.slice(2)] = argv[++i];
    else out[a.slice(2)] = true;
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const execute = Boolean(args.execute);
  const dryRun = !execute;

  const dataDir = path.resolve(String(args['data-dir'] || 'E:\\PROJECTS\\VREconder\\prototype\\lan_secure_origin'));
  const mediaRoot = path.resolve(String(args['media-root'] || 'G:\\Media\\VR\\Render'));
  const backupRoot = path.resolve(String(args['backup-root'] || 'E:\\PROJECTS\\VREconder_backups\\rolling_wave_10bit_1'));
  const manifestPath = path.resolve(String(args.manifest || path.join(backupRoot, 'backup_manifest.json')));
  const txJournalPath = path.resolve(String(args['tx-journal'] || path.join(backupRoot, 'tx_journal.json')));
  const caPath = path.resolve(String(args.ca || path.join(dataDir, 'certs', 'ca.crt')));
  const deletionLogPath = args['audit-log'] ? path.resolve(String(args['audit-log'])) : undefined;
  const registryPaths = args.registry
    ? String(args.registry).split(',').map(p => path.resolve(p.trim())).filter(Boolean)
    : [path.join(dataDir, 'media_health_registry.jsonl')];
  const filterNewFps = args['filter-new-fps']
    ? String(args['filter-new-fps']).split(',').map(s => s.trim()).filter(Boolean)
    : null;

  const summary = await runRollingBackupReleasePlan({
    backupRoot,
    manifestPath,
    txJournalPath,
    dataDir,
    mediaRoot,
    registryPaths,
    deletionLogPath,
    caPath,
    host: String(args.host || '127.0.0.1'),
    port: Number(args.port || 8443),
    filterNewFps,
    dryRun
  });

  console.log('ROLLING_BACKUP_RELEASE_SUMMARY=' + JSON.stringify({
    dryRun: summary.dryRun,
    txState: summary.txState,
    historyState: summary.historyState,
    inspected: summary.inspected,
    eligibleCount: summary.eligibleCount,
    retainedCount: summary.retainedCount,
    deletedCount: summary.deletedCount,
    candidateGiB: summary.candidateGiB,
    freedGiB: summary.freedGiB,
    retainReasonCounts: summary.retainReasonCounts
  }, null, 2));
}

main().catch(err => {
  console.error('ROLLING_BACKUP_RELEASE_ERROR:', err?.message || err);
  process.exit(1);
});
