import assert from 'node:assert/strict';
import {
  CERTIFIED_REPAIR_EVIDENCE_ENVELOPES,
  findCertifiedRepairEnvelope
} from './src/preflight/compatibility-certifications.mjs';
import { evaluateMediaFacts, IntakeClassification } from './src/preflight/intake-preflight.mjs';
import {
  PROMOTED_PHYSICAL_REPAIR_BUCKETS,
  CANDIDATE_10BIT_VERIFIED_ENVELOPES,
  findRepairCandidate
} from './src/normalization/repair-rules.mjs';
import { isDerivativeFile, classifyMedia, MediaClass } from './src/normalization/classification.mjs';
import { verifyNormalizedOutput } from './src/normalization/verifier.mjs';

function makeHevcFacts({ width = 4096, height = 2048, bitDepth = 8, profile = 'Main', level = 153, rFps = '60/1', avgFps = '60/1', tag = 'hev1', moovLocation = 'moov_first' } = {}) {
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
      durationSec: 10.0
    },
    audio: { codec: 'aac', codecTag: 'mp4a', channels: 2, sampleRate: 44100 },
    audioStreams: [{ codec: 'aac', channels: 2, sampleRate: 44100 }]
  };
}

const INTAKE_TO_MEDIA_CLASS_EXPECTED = {
  [IntakeClassification.READY_DIRECT]: MediaClass.READY_DIRECT,
  [IntakeClassification.NORMALIZATION_CANDIDATE_CERTIFIED]: MediaClass.EXACT_CERTIFIED_NORMALIZATION_CANDIDATE,
  [IntakeClassification.NEEDS_BUCKET_CERTIFICATION]: MediaClass.NEEDS_BUCKET_CERTIFICATION,
  [IntakeClassification.NEEDS_DEVICE_PROBE]: MediaClass.NEEDS_DEVICE_PROBE,
  [IntakeClassification.UNSUPPORTED_UNKNOWN_FIX]: MediaClass.UNSUPPORTED_UNKNOWN_FIX,
  [IntakeClassification.UNREADABLE_MEDIA]: MediaClass.INVALID_MEDIA,
  [IntakeClassification.EXPERIMENT_DERIVATIVE]: MediaClass.EXPERIMENT_DERIVATIVE
};

console.log('Running Issue #22 rule-source consistency & output-gate contract tests...');

// 1. Every promoted 8-bit bucket in repair-rules.mjs must exist in compatibility-certifications.mjs (SSOT)
assert.ok(PROMOTED_PHYSICAL_REPAIR_BUCKETS.length > 0, 'PROMOTED_PHYSICAL_REPAIR_BUCKETS must not be empty');
for (const bucket of PROMOTED_PHYSICAL_REPAIR_BUCKETS) {
  assert.ok(typeof bucket.bucketId === 'string' && bucket.bucketId.length > 0, 'Promoted bucket must define non-empty bucketId');
  const inCert = CERTIFIED_REPAIR_EVIDENCE_ENVELOPES.some((e) => typeof e.envelopeId === 'string' && e.envelopeId === bucket.bucketId);
  assert.equal(inCert, true, `Promoted bucket ${bucket.bucketId} must exist in CERTIFIED_REPAIR_EVIDENCE_ENVELOPES`);
}
console.log('  [PASS] 1. Promoted repair buckets share SSOT with compatibility-certifications.mjs');

// 2. Verified 8-bit hev1 (PROBE8B_4320x2160_60_1_MAIN_L180_MOOV_FIRST) passes both intake-preflight and repair-rules
const facts8 = makeHevcFacts({ width: 4320, height: 2160, bitDepth: 8, profile: 'Main', level: 180, moovLocation: 'moov_first' });
const eval8 = evaluateMediaFacts(facts8, 'X:/Sample/Render/valid_8bit.mp4');
assert.equal(eval8.classification, IntakeClassification.NORMALIZATION_CANDIDATE_CERTIFIED);
const repair8 = findRepairCandidate(facts8, '.mp4');
assert.ok(repair8 && repair8.ruleId === 'hevc-mp4-hev1-to-hvc1-streamcopy-v1', 'Verified 8-bit bucket must match repair rule');
console.log('  [PASS] 2. Verified 8-bit hev1 envelope aligns across intake-preflight and repair-rules');

// 3. Authorized 10-bit Main 10 HEVC (exact 6 A/B-verified moov_first envelopes) now matches repair-rules
const facts10 = makeHevcFacts({ width: 4320, height: 2160, bitDepth: 10, profile: 'Main 10', level: 180, moovLocation: 'moov_first' });
const env10 = findCertifiedRepairEnvelope(facts10, '.mp4');
assert.ok(env10, '10-bit Main 10 envelope exists in compatibility-certifications for classification');
assert.ok(findRepairCandidate(facts10, '.mp4'), 'Authorized 10-bit Main 10 moov_first envelope must match repair-rules');
console.log('  [PASS] 3. Authorized 10-bit Main 10 moov_first envelope matches repair-rules');

// 3b. All 6 authorized 10-bit envelopes match; uncertified 10-bit (e.g. mdat_first / 5400x2700) stay fail-closed
assert.equal(CANDIDATE_10BIT_VERIFIED_ENVELOPES.length, 6);
for (const env of CANDIDATE_10BIT_VERIFIED_ENVELOPES) {
  const f10 = makeHevcFacts({ width: env.width, height: env.height, bitDepth: 10, profile: env.profile, level: env.level, rFps: env.rFps, avgFps: env.avgFps, moovLocation: env.moovLocation });
  assert.ok(findRepairCandidate(f10, '.mp4'), `Authorized 10-bit envelope ${env.bucketId} must match`);
}
const f10Uncert = makeHevcFacts({ width: 5400, height: 2700, bitDepth: 10, profile: 'Main 10', level: 180, moovLocation: 'moov_first' });
assert.equal(findRepairCandidate(f10Uncert, '.mp4'), null, 'Uncertified 10-bit 5400x2700 must remain fail-closed');
const f10Mdat = makeHevcFacts({ width: 4320, height: 2160, bitDepth: 10, profile: 'Main 10', level: 180, moovLocation: 'mdat_first' });
assert.equal(findRepairCandidate(f10Mdat, '.mp4'), null, 'Uncertified 10-bit mdat_first must remain fail-closed');
console.log('  [PASS] 3b. All 6 authorized 10-bit envelopes match; uncertified 10-bit stays strictly fail-closed');

// 4. Uncertified 5400x2700 8-bit stays NEEDS_BUCKET_CERTIFICATION & fail-closed in repair-rules
const facts5400 = makeHevcFacts({ width: 5400, height: 2700, bitDepth: 8, profile: 'Main', level: 180 });
const eval5400 = evaluateMediaFacts(facts5400, 'X:/Sample/Render/5400.mp4');
assert.equal(eval5400.classification, IntakeClassification.NEEDS_BUCKET_CERTIFICATION);
assert.equal(findRepairCandidate(facts5400, '.mp4'), null);
console.log('  [PASS] 4. Uncertified 5400x2700 stays NEEDS_BUCKET_CERTIFICATION & fail-closed');

// 5. Output invariant: clean production hvc1 + moov_first is READY_DIRECT; _hvc1 suffix triggers EXPERIMENT_DERIVATIVE
const factsOut = makeHevcFacts({ tag: 'hvc1', moovLocation: 'moov_first' });
assert.equal(evaluateMediaFacts(factsOut, 'X:/Sample/Render/Recovered.mp4').classification, IntakeClassification.READY_DIRECT);
assert.equal(isDerivativeFile('sample_hvc1.mp4'), true);
assert.equal(evaluateMediaFacts(factsOut, 'sample_hvc1.mp4').classification, IntakeClassification.EXPERIMENT_DERIVATIVE);
console.log('  [PASS] 5. Post-output READY_DIRECT & EXPERIMENT_DERIVATIVE naming invariant verified');

// 6. classifyMedia delegates to evaluateMediaFacts consistently across AV1, H.264, 8-bit hvc1, 8-bit hev1, 10-bit Main 10, and EXPERIMENT_DERIVATIVE
const av1Facts = {
  containerFormat: 'mov,mp4,m4a,3gp,3g2,mj2',
  streamCount: 2,
  videoCount: 1,
  audioCount: 1,
  subtitleCount: 0,
  otherStreams: [],
  chapterCount: 0,
  chapters: [],
  moovLocation: 'mdat_first',
  video: { codec: 'av1', codecTag: 'av01', profile: 'Main', level: 16, bitDepth: 8, pixFmt: 'yuv420p', width: 4320, height: 2160, rFps: '60/1', avgFps: '60/1', durationSec: 10.0 },
  audioStreams: [{ codec: 'aac', channels: 2, sampleRate: 44100 }]
};
const h264Facts = {
  containerFormat: 'mov,mp4,m4a,3gp,3g2,mj2',
  streamCount: 2,
  videoCount: 1,
  audioCount: 1,
  subtitleCount: 0,
  otherStreams: [],
  chapterCount: 0,
  chapters: [],
  moovLocation: 'moov_first',
  video: { codec: 'h264', codecTag: 'avc1', profile: 'High', level: 41, bitDepth: 8, pixFmt: 'yuv420p', width: 1920, height: 1080, rFps: '30/1', avgFps: '30/1', durationSec: 10.0 },
  audioStreams: [{ codec: 'aac', channels: 2, sampleRate: 44100 }]
};
const h264MismatchedTag = {
  ...h264Facts,
  video: { ...h264Facts.video, codec: 'hevc', codecTag: 'avc1' }
};
const uncertified10BitFacts = makeHevcFacts({ width: 5120, height: 2560, bitDepth: 10, profile: 'Main 10', level: 180, rFps: '60/1', avgFps: '60/1' });

const parityCases = [
  { name: 'AV1 4K60', file: 'X:/Sample/Render/av1.mp4', facts: av1Facts, expected: MediaClass.READY_DIRECT },
  { name: 'H.264 avc1', file: 'X:/Sample/Render/h264.mp4', facts: h264Facts, expected: MediaClass.READY_DIRECT },
  { name: 'H.264 non-mp4 container', file: 'X:/Sample/Render/h264.mkv', facts: h264Facts, expected: MediaClass.NEEDS_DEVICE_PROBE },
  { name: 'Contradictory hevc+avc1', file: 'X:/Sample/Render/bad.mp4', facts: h264MismatchedTag, expected: MediaClass.NEEDS_DEVICE_PROBE },
  { name: '8-bit hvc1', file: 'X:/Sample/Render/hvc1.mp4', facts: factsOut, expected: MediaClass.READY_DIRECT },
  { name: '8-bit hev1 certified', file: 'X:/Sample/Render/valid_8bit.mp4', facts: facts8, expected: MediaClass.EXACT_CERTIFIED_NORMALIZATION_CANDIDATE },
  { name: '10-bit Main 10 certified repair', file: 'X:/Sample/Render/valid_10bit.mp4', facts: facts10, expected: MediaClass.EXACT_CERTIFIED_NORMALIZATION_CANDIDATE },
  { name: '10-bit Main 10 uncertified', file: 'X:/Sample/Render/uncert_10bit.mp4', facts: uncertified10BitFacts, expected: MediaClass.NEEDS_DEVICE_PROBE },
  { name: 'EXPERIMENT_DERIVATIVE', file: 'X:/Sample/Render/sample_hvc1.mp4', facts: factsOut, expected: MediaClass.EXPERIMENT_DERIVATIVE }
];

for (const tc of parityCases) {
  const intakeRes = evaluateMediaFacts(tc.facts, tc.file);
  const classRes = classifyMedia(tc.file, tc.facts);
  assert.equal(INTAKE_TO_MEDIA_CLASS_EXPECTED[intakeRes.classification], classRes.classification, `${tc.name}: classifyMedia must match evaluateMediaFacts`);
  assert.equal(classRes.classification, tc.expected, `${tc.name}: expected ${tc.expected}, got ${classRes.classification}`);
}
console.log('  [PASS] 6. classifyMedia matches evaluateMediaFacts across AV1, H.264, 8-bit hvc1, 8-bit hev1, 10-bit Main 10, and EXPERIMENT_DERIVATIVE');

// 7. verifyNormalizedOutput fails closed on mdat_first when requireMoovFirst is true
const origMockFacts = makeHevcFacts({ tag: 'hev1', moovLocation: 'mdat_first' });
const outMdatMockFacts = makeHevcFacts({ tag: 'hvc1', moovLocation: 'mdat_first' });
const outMoovMockFacts = makeHevcFacts({ tag: 'hvc1', moovLocation: 'moov_first' });
const mockStreams = [
  { index: 0, codecType: 'video', codecName: 'hevc', packetCount: 600, duration: 10 },
  { index: 1, codecType: 'audio', codecName: 'aac', packetCount: 430, duration: 10 }
];

const failMoovOpt = await verifyNormalizedOutput('orig.mp4', 'out_mdat.mp4', { expectedOutputTag: 'hvc1' }, {
  requireMoovFirst: true,
  origFacts: origMockFacts,
  outFacts: outMdatMockFacts,
  demuxResult: { ok: true, error: null },
  origStreams: mockStreams,
  outStreams: mockStreams,
  inspectMoovPlacement: async () => 'mdat_first'
});
assert.equal(failMoovOpt.ok, false, 'requireMoovFirst: true must fail closed on mdat_first');
assert.match(failMoovOpt.reason, /moov_first/i);

const failMoovRule = await verifyNormalizedOutput('orig.mp4', 'out_mdat.mp4', { expectedOutputTag: 'hvc1', moovLocation: 'moov_first' }, {
  origFacts: origMockFacts,
  outFacts: outMdatMockFacts,
  demuxResult: { ok: true, error: null },
  origStreams: mockStreams,
  outStreams: mockStreams,
  inspectMoovPlacement: async () => 'mdat_first'
});
assert.equal(failMoovRule.ok, false, 'expectedRule.moovLocation=moov_first must fail closed on mdat_first');
assert.match(failMoovRule.reason, /moov_first/i);

const failMoovMissing = await verifyNormalizedOutput('orig.mp4', 'nonexistent_out.mp4', { expectedOutputTag: 'hvc1' }, {
  requireMoovFirst: true,
  origFacts: origMockFacts,
  outFacts: { ...outMoovMockFacts, moovLocation: undefined }
});
assert.equal(failMoovMissing.ok, false, 'requireMoovFirst: true must fail closed when moov placement is unknown');

console.log('  [PASS] 7. verifyNormalizedOutput fails closed on mdat_first when requireMoovFirst is true or rule specifies moov_first');

console.log('All 7/7 Issue #22 rule-consistency tests passed.');
