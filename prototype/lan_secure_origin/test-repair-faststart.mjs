import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { NormalizationEngine } from './src/normalization/normalization-engine.mjs';
import { CERTIFIED_REPAIR_RULES, findRepairCandidate } from './src/normalization/repair-rules.mjs';
import { probeMediaFacts, inspectMoovPlacement } from './src/normalization/ffprobe-facts.mjs';

function runFfmpeg(args, label) {
  const res = spawnSync('ffmpeg', ['-y', '-v', 'error', ...args], {
    encoding: 'utf8',
    timeout: 60000
  });
  if (res.status !== 0) {
    throw new Error(`ffmpeg failed for ${label}: ${res.stderr || res.error?.message || res.status}`);
  }
}

function makeHevcFacts({
  width = 4096,
  height = 2048,
  bitDepth = 8,
  profile = 'Main',
  level = 153,
  rFps = '60/1',
  avgFps = '60/1',
  tag = 'hev1',
  moovLocation = 'moov_first'
} = {}) {
  return {
    containerFormat: 'mov,mp4,m4a,3gp,3g2,mj2',
    streamCount: 2,
    videoCount: 1,
    audioCount: 1,
    subtitleCount: 0,
    otherStreams: [],
    chapterCount: 0,
    chapters: [],
    moovLocation,
    video: {
      codec: 'hevc',
      codecTag: tag,
      profile,
      level,
      bitDepth,
      pixFmt: bitDepth === 10 ? 'yuv420p10le' : 'yuv420p',
      width,
      height,
      rFps,
      avgFps,
      durationSec: 1.0
    },
    audio: { codec: 'aac', codecTag: 'mp4a', channels: 2, sampleRate: 48000 },
    audioStreams: [{ codec: 'aac', channels: 2, sampleRate: 48000 }]
  };
}

function hasFaststartFlags(ffmpegArgs) {
  const idx = ffmpegArgs.indexOf('-movflags');
  return idx !== -1 && ffmpegArgs[idx + 1] === '+faststart';
}

function createSyntheticHevcMp4(outPath, { fps, faststart = false, withChapters = false, tmpDir }) {
  const x265Params = 'level-idc=5.1:log-level=error';
  const args = [
    '-f', 'lavfi', '-i', `color=c=black:s=4096x2048:r=${fps}:d=0.2`,
    '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo'
  ];

  let metaPath = null;
  if (withChapters) {
    metaPath = path.join(tmpDir, 'chapters.ffmeta');
    fs.writeFileSync(
      metaPath,
      [
        ';FFMETADATA1',
        '[CHAPTER]',
        'TIMEBASE=1/1000',
        'START=0',
        'END=100',
        'title=Part 1',
        '[CHAPTER]',
        'TIMEBASE=1/1000',
        'START=100',
        'END=200',
        'title=Part 2',
        ''
      ].join('\n'),
      'utf8'
    );
    args.push('-i', metaPath, '-map', '0:v:0', '-map', '1:a:0', '-map_metadata', '2', '-map_chapters', '2');
  } else {
    args.push('-map', '0:v:0', '-map', '1:a:0');
  }

  args.push(
    '-shortest',
    '-c:v', 'libx265',
    '-preset', 'ultrafast',
    '-profile:v', 'main',
    '-pix_fmt', 'yuv420p',
    '-tag:v', 'hev1',
    '-x265-params', x265Params,
    '-video_track_timescale', fps === '60000/1001' ? '60000' : '15360',
    '-c:a', 'aac',
    '-b:a', '64k'
  );

  if (faststart) {
    args.push('-movflags', '+faststart');
  }
  args.push(outPath);

  runFfmpeg(args, path.basename(outPath));
  if (metaPath && fs.existsSync(metaPath)) fs.unlinkSync(metaPath);
}

console.log('Running repair-rules faststart & NormalizationEngine regression tests...');

// 1. Both CERTIFIED_REPAIR_RULES must include -movflags +faststart
for (const rule of CERTIFIED_REPAIR_RULES) {
  assert.ok(
    hasFaststartFlags(rule.operation?.ffmpegArgs || []),
    `Rule ${rule.ruleId} must include -movflags +faststart in ffmpegArgs`
  );
}
assert.equal(CERTIFIED_REPAIR_RULES.length, 2, 'Expected exactly 2 certified repair rules');
console.log('  [PASS] 1. Both certified repair rules include -movflags +faststart');

// 2. Fail-closed invariants: 10-bit Main 10 and 5400x2700 remain null
const failClosedCases = [
  { name: '10-bit Main 10 4320x2160 moov_first', facts: makeHevcFacts({ width: 4320, height: 2160, bitDepth: 10, profile: 'Main 10', level: 180, moovLocation: 'moov_first' }) },
  { name: '10-bit Main 10 4096x2048 moov_first', facts: makeHevcFacts({ width: 4096, height: 2048, bitDepth: 10, profile: 'Main 10', level: 153, moovLocation: 'moov_first' }) },
  { name: '8-bit Main 5400x2700 moov_first', facts: makeHevcFacts({ width: 5400, height: 2700, bitDepth: 8, profile: 'Main', level: 180, moovLocation: 'moov_first' }) },
  { name: '8-bit Main 5400x2700 mdat_first', facts: makeHevcFacts({ width: 5400, height: 2700, bitDepth: 8, profile: 'Main', level: 180, moovLocation: 'mdat_first' }) }
];
for (const tc of failClosedCases) {
  assert.equal(findRepairCandidate(tc.facts, '.mp4'), null, `${tc.name} must remain fail-closed (null)`);
}
console.log('  [PASS] 2. 10-bit Main 10 and 5400x2700 remain fail-closed (null)');

// 3. Real synthetic FFmpeg + NormalizationEngine tests inside isolated temp dir
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vreconder-faststart-'));
try {
  const journalPath = path.join(tmpDir, 'journal.json');
  const engine = new NormalizationEngine({
    journalPath,
    executionEnabled: true,
    allowedRoots: [tmpDir]
  });
  const initRes = await engine.initialize();
  assert.equal(initRes.ok, true, `Engine init failed: ${JSON.stringify(initRes)}`);

  // 3a. NEW_ENVELOPE_C (4096x2048 60/1 Main L153 8-bit moov_first)
  const envCPath = path.join(tmpDir, 'new_envelope_c.mp4');
  createSyntheticHevcMp4(envCPath, { fps: '60', faststart: true, withChapters: false, tmpDir });

  const envCBefore = await probeMediaFacts(envCPath);
  assert.equal(envCBefore.video.codecTag, 'hev1', 'NEW_ENVELOPE_C fixture must start as hev1');
  assert.equal(envCBefore.moovLocation, 'moov_first', 'NEW_ENVELOPE_C fixture must start as moov_first');
  const envCRule = findRepairCandidate(envCBefore, '.mp4');
  assert.ok(envCRule, `NEW_ENVELOPE_C fixture must match a repair rule, probed: ${JSON.stringify(envCBefore.video)}`);
  assert.equal(envCRule.matchedBucket.bucketId, 'NEW_ENVELOPE_C_4096x2048_60_1_MAIN_L153_MOOV_FIRST');

  const envCResult = await engine.processCandidate(envCPath);
  assert.equal(envCResult.ok, true, `NEW_ENVELOPE_C normalization failed: ${JSON.stringify(envCResult)}`);
  assert.equal(envCResult.state, 'DONE');

  const envCAfter = await probeMediaFacts(envCPath);
  const envCMoov = await inspectMoovPlacement(envCPath);
  assert.equal(envCAfter.video.codecTag, 'hvc1', 'NEW_ENVELOPE_C output must be hvc1');
  assert.equal(envCMoov, 'moov_first', 'NEW_ENVELOPE_C output must preserve moov_first');
  console.log('  [PASS] 3. NEW_ENVELOPE_C (moov_first) outputs hvc1 + moov_first and reaches DONE');

  // 3b. BUCKET_A2 (4096x2048 60000/1001 Main L153 8-bit) synthetic fixture with moov_first
  const a2Path = path.join(tmpDir, 'bucket_a2_chapters.mp4');
  createSyntheticHevcMp4(a2Path, { fps: '60000/1001', faststart: true, withChapters: true, tmpDir });

  const a2Before = await probeMediaFacts(a2Path);
  assert.equal(a2Before.video.codecTag, 'hev1', 'BUCKET_A2 fixture must start as hev1');
  assert.equal(a2Before.moovLocation, 'moov_first', 'BUCKET_A2 fixture must start as moov_first');
  const a2Rule = findRepairCandidate(a2Before, '.mp4');
  assert.ok(a2Rule, `BUCKET_A2 fixture must match a repair rule, probed: ${JSON.stringify({ video: a2Before.video, chapterCount: a2Before.chapterCount, otherStreams: a2Before.otherStreams })}`);
  assert.equal(a2Rule.matchedBucket.bucketId, 'BUCKET_A2_4K_60FPS_WAKUI');

  const a2Result = await engine.processCandidate(a2Path);
  assert.equal(a2Result.ok, true, `BUCKET_A2 normalization failed: ${JSON.stringify(a2Result)}`);
  assert.equal(a2Result.state, 'DONE');

  const a2After = await probeMediaFacts(a2Path);
  const a2Moov = await inspectMoovPlacement(a2Path);
  assert.equal(a2After.video.codecTag, 'hvc1', 'BUCKET_A2 output must be hvc1');
  assert.equal(a2Moov, 'moov_first', 'BUCKET_A2 output must be moov_first (not downgraded to mdat_first)');
  console.log(`  [PASS] 4. BUCKET_A2 (${a2Rule.ruleId}) outputs hvc1 + moov_first (not downgraded) and reaches DONE`);

  // 3c. BUCKET_A2 without chapters (ordinary rule) starting as moov_first -> remains moov_first
  const a2OrdPath = path.join(tmpDir, 'bucket_a2_ordinary.mp4');
  createSyntheticHevcMp4(a2OrdPath, { fps: '60000/1001', faststart: true, withChapters: false, tmpDir });

  const a2OrdBefore = await probeMediaFacts(a2OrdPath);
  const a2OrdRule = findRepairCandidate(a2OrdBefore, '.mp4');
  assert.ok(a2OrdRule && a2OrdRule.ruleId === 'hevc-mp4-hev1-to-hvc1-streamcopy-v1', 'BUCKET_A2 ordinary fixture must match ordinary rule');

  const a2OrdResult = await engine.processCandidate(a2OrdPath);
  assert.equal(a2OrdResult.ok, true, `BUCKET_A2 ordinary normalization failed: ${JSON.stringify(a2OrdResult)}`);
  assert.equal(a2OrdResult.state, 'DONE');

  const a2OrdAfter = await probeMediaFacts(a2OrdPath);
  const a2OrdMoov = await inspectMoovPlacement(a2OrdPath);
  assert.equal(a2OrdAfter.video.codecTag, 'hvc1', 'BUCKET_A2 ordinary output must be hvc1');
  assert.equal(a2OrdMoov, 'moov_first', 'BUCKET_A2 ordinary output must be moov_first');
  console.log('  [PASS] 5. BUCKET_A2 (ordinary rule) outputs hvc1 + moov_first and reaches DONE');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log('All 5/5 repair-rules faststart regression tests passed.');
