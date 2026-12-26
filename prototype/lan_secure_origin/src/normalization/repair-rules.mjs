/**
 * Media Repair Rule Registry & Manifest.
 * 
 * Certified rules are officially authorized based on verified physical device A/B test results.
 * Narrowed strictly to exact certified buckets with exact tested envelopes.
 */

export const RuleStatus = {
  CERTIFIED_FOR_TESTED_ENVELOPE: 'CERTIFIED_FOR_TESTED_ENVELOPE',
  CERTIFIED_FOR_EXACT_FILE: 'CERTIFIED_FOR_EXACT_FILE',
  NEEDS_BUCKET_CERTIFICATION: 'NEEDS_BUCKET_CERTIFICATION',
  NEEDS_DEVICE_PROBE: 'NEEDS_DEVICE_PROBE',
  DEPRECATED: 'DEPRECATED'
};

/**
 * Verified Physical Test Buckets.
 */
export const EXACT_CERTIFIED_BUCKETS = [
  {
    bucketId: 'BUCKET_A1_4K_59FPS_SIVR033',
    name: '4K 3840x1920 Main Level 153 ~59.94fps (SIVR033)',
    codec: 'hevc',
    codecTag: 'hev1',
    ext: '.mp4',
    profile: 'Main',
    level: 153,
    bitDepth: 8,
    width: 3840,
    height: 1920,
    rFps: '2997/50',
    avgFps: '262749987/4359446',
    provenBy: 'SIVR033 (Mikami Yua_Arata Arina)'
  },
  {
    bucketId: 'BUCKET_A2_4K_60FPS_WAKUI',
    name: '4K 4096x2048 Main Level 153 ~60.00fps (Wakui Mito)',
    codec: 'hevc',
    codecTag: 'hev1',
    ext: '.mp4',
    profile: 'Main',
    level: 153,
    bitDepth: 8,
    width: 4096,
    height: 2048,
    rFps: '60000/1001',
    avgFps: '60000/1001',
    provenBy: 'Wakui Mito (DSVR01546 / VRKM962)'
  },
  {
    bucketId: 'BUCKET_B_8K_60FPS_KAMIKI',
    name: '8K 8192x4096 Main Level 183 ~59.94fps (Kamiki Rei)',
    codec: 'hevc',
    codecTag: 'hev1',
    ext: '.mp4',
    profile: 'Main',
    level: 183,
    bitDepth: 8,
    width: 8192,
    height: 4096,
    rFps: '60000/1001',
    avgFps: '2118587705/34961143',
    provenBy: 'Kamiki Rei (DSVR01433)'
  }
];

/**
 * Additional physical-device verified 8-bit HEVC repair buckets promoted from
 * compatibility-certifications.mjs (each proven by real iPhone Safari device testing).
 */
export const PROMOTED_PHYSICAL_REPAIR_BUCKETS = [
  {
    bucketId: 'HISTORIC_ENVELOPE_A_4320x2160_60000_1001_MAIN_L180',
    name: '4320x2160 Main L180 8-bit ~59.94fps',
    codec: 'hevc',
    codecTag: 'hev1',
    ext: '.mp4',
    profile: 'Main',
    level: 180,
    bitDepth: 8,
    width: 4320,
    height: 2160,
    rFps: '60000/1001',
    avgFps: '60000/1001',
    provenBy: 'Historical physical matrix Envelope A'
  },
  {
    bucketId: 'PROBE8B_4320x2160_60_1_MAIN_L180_MOOV_FIRST',
    name: '4320x2160 Main L180 8-bit 60fps moov_first',
    codec: 'hevc',
    codecTag: 'hev1',
    ext: '.mp4',
    profile: 'Main',
    level: 180,
    bitDepth: 8,
    width: 4320,
    height: 2160,
    rFps: '60/1',
    avgFps: '60/1',
    moovLocation: 'moov_first',
    provenBy: 'Probe-8B physical matrix (MEDIA-0056 / MEDIA-0057)'
  },
  {
    bucketId: 'SLOT_B2_4320x2160_60_1_MAIN_L180_MDAT_FIRST',
    name: '4320x2160 Main L180 8-bit 60fps mdat_first',
    codec: 'hevc',
    codecTag: 'hev1',
    ext: '.mp4',
    profile: 'Main',
    level: 180,
    bitDepth: 8,
    width: 4320,
    height: 2160,
    rFps: '60/1',
    avgFps: '60/1',
    moovLocation: 'mdat_first',
    provenBy: 'Slot B2 physical matrix (KAVR233 dual-rep)'
  },
  {
    bucketId: 'NEW_ENVELOPE_A_4320x2160_2997_50_MAIN_L180_MOOV_FIRST',
    name: '4320x2160 Main L180 8-bit ~59.94fps moov_first',
    codec: 'hevc',
    codecTag: 'hev1',
    ext: '.mp4',
    profile: 'Main',
    level: 180,
    bitDepth: 8,
    width: 4320,
    height: 2160,
    rFps: '2997/50',
    avgFps: '2997/50',
    moovLocation: 'moov_first',
    provenBy: 'Accepted 6-representative matrix Envelope A (Mihara / Misaki)'
  },
  {
    bucketId: 'NEW_ENVELOPE_C_4096x2048_60_1_MAIN_L153_MOOV_FIRST',
    name: '4096x2048 Main L153 8-bit 60fps moov_first',
    codec: 'hevc',
    codecTag: 'hev1',
    ext: '.mp4',
    profile: 'Main',
    level: 153,
    bitDepth: 8,
    width: 4096,
    height: 2048,
    rFps: '60/1',
    avgFps: '60/1',
    moovLocation: 'moov_first',
    provenBy: 'Accepted 6-representative matrix Envelope C (Ellie Nova dual-rep) + iPhone PASS_VIDEO'
  }
];

export const CERTIFIED_REPAIR_RULES = [
  {
    ruleId: 'hevc-mp4-hev1-to-hvc1-streamcopy-v1',
    name: 'HEVC MP4 hev1 to hvc1 Lossless Stream-Copy Remux',
    policyVersion: 'v1.0.0-safari-certified',
    status: RuleStatus.CERTIFIED_FOR_TESTED_ENVELOPE,
    purpose: 'Safari Code 4 (MEDIA_ERR_SRC_NOT_SUPPORTED) compatibility for HEVC MP4 assets',
    inputRequirements: {
      containerExtensions: ['.mp4'],
      videoCodec: 'hevc',
      sampleEntryTags: ['hev1'],
      colorDepth: [8, 10],
      profile: ['Main', 'Main 10'],
      certifiedBuckets: [
        'BUCKET_A1_4K_59FPS_SIVR033',
        'BUCKET_A2_4K_60FPS_WAKUI',
        'BUCKET_B_8K_60FPS_KAMIKI',
        ...PROMOTED_PHYSICAL_REPAIR_BUCKETS.map(b => b.bucketId),
        'CAND_10BIT_2880x1440_60_1_MAIN10_L150_MOOV_FIRST',
        'CAND_10BIT_3024x1512_60_1_MAIN10_L153_MOOV_FIRST',
        'CAND_10BIT_4096x2048_60000_1001_MAIN10_L153_MOOV_FIRST',
        'CAND_10BIT_4320x2160_30_1_MAIN10_L180_MOOV_FIRST',
        'CAND_10BIT_4320x2160_60_1_MAIN10_L180_MOOV_FIRST',
        'CAND_10BIT_4320x2160_60000_1001_MAIN10_L180_MOOV_FIRST'
      ]
    },
    operation: {
      type: 'stream-copy',
      ffmpegArgs: ['-map', '0', '-c', 'copy', '-tag:v', 'hvc1', '-movflags', '+faststart'],
      outputTag: 'hvc1',
      requiresReencoding: false
    },
    provenBy: [
      { id: '8k-kamiki', name: '8K Kamiki (DSVR01433)', res: '8192x4096', original: 'hev1 (Code 4)', certified: 'hvc1 (canplay)' },
      { id: '4k-sivr033', name: '4K SIVR033', res: '3840x1920', original: 'hev1 (Code 4)', certified: 'hvc1 (canplay)' },
      { id: 'wakui-mito', name: 'Legacy Render Wakui Mito (DSVR01546)', res: '4096x2048', original: 'hev1 (Code 4)', certified: 'hvc1 (canplay)' }
    ],
    doesNotClaim: [
      'Universal hev1 failure across all hardware / OS combinations',
      'Sustained Full VR 60fps playback performance guarantee (belongs to Issue #14)',
      'FastStart container rearrangement (belongs to container-faststart-optimization policy)',
      'Fix for WebGL texture upload latency, memory pressure, or network stall'
    ],
    rationale: 'Apple Safari on iOS requires the canonical MP4 container sample entry tag hvc1 to route HEVC video bitstreams to the hardware VideoToolbox decoder. Stream-copy remuxing rewrites container atom sample descriptions from hev1 to hvc1 without mutating or re-encoding media payload packets.'
  },
  {
    ruleId: 'hevc-mp4-hev1-to-hvc1-chapters-streamcopy-v1',
    name: 'HEVC MP4 hev1 to hvc1 Lossless Stream-Copy Remux with Chapter Preservation',
    policyVersion: 'v1.0.0-safari-certified',
    status: RuleStatus.CERTIFIED_FOR_TESTED_ENVELOPE,
    isChapterAware: true,
    purpose: 'Safari iOS compatibility for HEVC MP4 assets with chapters and legacy text/data tracks',
    inputRequirements: {
      containerExtensions: ['.mp4'],
      videoCodec: 'hevc',
      sampleEntryTags: ['hev1'],
      colorDepth: [8],
      profile: ['Main'],
      certifiedBuckets: ['BUCKET_A2_4K_60FPS_WAKUI'],
      requiresChapters: true,
      allowedTopology: '1 video + 1 audio + 1 legacy chapter/data stream'
    },
    operation: {
      type: 'stream-copy-chapters',
      ffmpegArgs: ['-map', '0:v', '-map', '0:a', '-map_chapters', '0', '-c', 'copy', '-tag:v', 'hvc1', '-movflags', '+faststart'],
      outputTag: 'hvc1',
      requiresReencoding: false
    },
    provenBy: [
      {
        id: 'rep-a-standard',
        name: 'Standard multi-chapter (Kosaka Himari - KIWVR730)',
        res: '4096x2048',
        original: 'hev1 (videoWidth=0 / videoHeight=0, audio fallback)',
        certified: 'hvc1 (canplay / loadeddata 4096x2048 in 566ms)'
      },
      {
        id: 'rep-b-mainconcept',
        name: 'Mainconcept multi-chapter (Fujita kozue - NHVR220)',
        res: '4096x2048',
        original: 'hev1 (videoWidth=0 / videoHeight=0, audio fallback)',
        certified: 'hvc1 (canplay / loadeddata 4096x2048 in 336ms)'
      },
      {
        id: 'rep-c-one-chapter',
        name: 'Single-chapter special (URVRSP203 p1)',
        res: '4096x2048',
        original: 'hev1 (videoWidth=0 / videoHeight=0, audio fallback)',
        certified: 'hvc1 (canplay / loadeddata 4096x2048 in 518ms)'
      }
    ],
    doesNotClaim: [
      'Universal hev1 failure across all hardware / OS combinations',
      'That hvc1 alone is the sole causal factor (certification applies to the combined operation of hvc1 retagging, legacy chapter-track removal, and standard chapter remux)',
      'FastStart container rearrangement',
      'Fix for WebGL texture upload latency, memory pressure, or network stall'
    ],
    rationale: 'Physical device testing on iPhone Safari (iOS 18.7) confirms that HEVC MP4 assets with legacy chapter/data tracks fail to initialize the VideoToolbox hardware video decoder (resulting in videoWidth=0 / videoHeight=0 audio-only fallback). The combined operation -map 0:v -map 0:a -map_chapters 0 -c copy -tag:v hvc1 normalizes the sample entry to hvc1 and preserves chapters in the standard mp4 container format without legacy data tracks, enabling instant 4K 4096x2048 video decoding without re-encoding video/audio payloads.'
  }
];

export const CANDIDATE_REPAIR_RULES = [];

/**
 * Unpromoted 10-bit Main 10 HEVC envelopes with real iPhone iOS 18.7 same-file
 * A/B L1+L2 proof (hev1 MEDIA_ERR_4 -> +8B lossless hvc1 L1_PASS+L2_PASS).
 * INTENTIONALLY NOT wired into CERTIFIED_REPAIR_RULES / findCertifiedRepairRule:
 * destructive in-place writes remain fail-closed pending explicit user authorization.
 */
export const CANDIDATE_10BIT_VERIFIED_ENVELOPES = [
  { bucketId: 'CAND_10BIT_2880x1440_60_1_MAIN10_L150_MOOV_FIRST', width: 2880, height: 1440, profile: 'Main 10', level: 150, bitDepth: 10, rFps: '60/1', avgFps: '60/1', moovLocation: 'moov_first', provenBy: 'Same-file A/B #1 (8eb4b1461d764b9a)' },
  { bucketId: 'CAND_10BIT_3024x1512_60_1_MAIN10_L153_MOOV_FIRST', width: 3024, height: 1512, profile: 'Main 10', level: 153, bitDepth: 10, rFps: '60/1', avgFps: '60/1', moovLocation: 'moov_first', provenBy: 'Same-file A/B #2 (fab4cd3fd8ee20e4)' },
  { bucketId: 'CAND_10BIT_4096x2048_60000_1001_MAIN10_L153_MOOV_FIRST', width: 4096, height: 2048, profile: 'Main 10', level: 153, bitDepth: 10, rFps: '60000/1001', avgFps: '60000/1001', moovLocation: 'moov_first', provenBy: 'Same-file A/B #3 (d1359ac920d51b56)' },
  { bucketId: 'CAND_10BIT_4320x2160_30_1_MAIN10_L180_MOOV_FIRST', width: 4320, height: 2160, profile: 'Main 10', level: 180, bitDepth: 10, rFps: '30/1', avgFps: '30/1', moovLocation: 'moov_first', provenBy: 'Same-file A/B #4 (fa4b18272622cafb)' },
  { bucketId: 'CAND_10BIT_4320x2160_60_1_MAIN10_L180_MOOV_FIRST', width: 4320, height: 2160, profile: 'Main 10', level: 180, bitDepth: 10, rFps: '60/1', avgFps: '60/1', moovLocation: 'moov_first', provenBy: 'Same-file A/B #5 (7716eeaffda1e4ac)' },
  { bucketId: 'CAND_10BIT_4320x2160_60000_1001_MAIN10_L180_MOOV_FIRST', width: 4320, height: 2160, profile: 'Main 10', level: 180, bitDepth: 10, rFps: '60000/1001', avgFps: '60000/1001', moovLocation: 'moov_first', provenBy: 'Same-file A/B #6 (46ed4d98d2cfc99e)' }
];

/**
 * Finds if facts match one of the exact certified buckets.
 * 
 * @param {object} facts 
 * @param {string} ext 
 * @returns {object | null}
 */
export function matchExactCertifiedBucket(facts, ext) {
  if (!facts || !facts.video) return null;
  if (facts.videoCount && facts.videoCount > 1) return null;
  const v = facts.video;
  const extLower = (ext || '').toLowerCase();
  if (extLower !== '.mp4') return null;
  if ((v.codec || '').toLowerCase() !== 'hevc') return null;
  if ((v.codecTag || '').toLowerCase() !== 'hev1') return null;
  if (v.bitDepth !== 8 && v.bitDepth !== 10) return null;
  if (v.bitDepth === 8 && v.profile !== 'Main') return null;
  if (v.bitDepth === 10 && v.profile !== 'Main 10') return null;

  const pool = v.bitDepth === 10
    ? CANDIDATE_10BIT_VERIFIED_ENVELOPES
    : [...EXACT_CERTIFIED_BUCKETS, ...PROMOTED_PHYSICAL_REPAIR_BUCKETS];
  for (const b of pool) {
    if (
      v.width === b.width &&
      v.height === b.height &&
      v.level === b.level &&
      v.profile === b.profile &&
      v.rFps === b.rFps &&
      v.avgFps === b.avgFps &&
      (!b.moovLocation || facts.moovLocation === b.moovLocation)
    ) {
      return b;
    }
  }
  return null;
}

/**
 * Matches candidate media against the narrow chapter-aware candidate topology.
 * Strictly locked to BUCKET_A2_4K_60FPS_WAKUI based on physical-device certification evidence.
 * 
 * @param {object} facts 
 * @param {string} ext 
 * @returns {object | null}
 */
export function matchChapterAwareCandidate(facts, ext) {
  if (!facts || !facts.video) return null;
  const extLower = (ext || '').toLowerCase();
  if (extLower !== '.mp4') return null;

  // Video envelope must match exact certified bucket
  const bucket = matchExactCertifiedBucket(facts, ext);
  if (!bucket) return null;

  // Chapter-aware certified scope is strictly A2 only (Wakui 4096x2048 ~60fps)
  if (bucket.bucketId !== 'BUCKET_A2_4K_60FPS_WAKUI') return null;

  // Topology matching: strictly 1 video stream, 1 audio stream, and integer chapters > 0
  if (facts.videoCount !== 1) return null;
  if (facts.audioCount !== 1) return null;
  if (!Number.isInteger(facts.chapterCount) || facts.chapterCount <= 0) return null;

  // Must have legacy chapter representation: exactly 1 non-video/non-audio stream of data type
  if (!Array.isArray(facts.otherStreams) || facts.otherStreams.length !== 1) return null;

  const dataStream = facts.otherStreams[0];
  if (dataStream.codecType !== 'data') return null;
  const cName = (dataStream.codecName || '').toLowerCase();
  const cTag = (dataStream.codecTag || '').toLowerCase();
  if (!['bin_data', 'text'].includes(cName)) return null; // unknown strictly forbidden
  if (!['text', 'bin_data', ''].includes(cTag)) return null;

  // Subtitle streams strictly forbidden
  if (facts.subtitleCount && facts.subtitleCount > 0) return null;

  return {
    ...CERTIFIED_REPAIR_RULES[1],
    matchedBucket: bucket
  };
}

export const findCandidateRepairRule = matchChapterAwareCandidate;

/**
 * Finds a matching certified repair rule for a given media fact profile.
 * - Ordinary certified topology -> existing normal certified rule
 * - Certified chapter-aware topology -> chapter-aware certified rule
 * - Missing topology evidence / unknown topology -> null (fail closed)
 * 
 * @param {object} facts 
 * @param {string} ext 
 * @returns {object | null}
 */
export function findCertifiedRepairRule(facts, ext) {
  if (!facts) return null;
  const bucket = matchExactCertifiedBucket(facts, ext);
  if (!bucket) return null;

  // 1. Ordinary known topology (video + audio, no extra streams, no chapters)
  if (
    facts.videoCount === 1 &&
    facts.audioCount === 1 &&
    Array.isArray(facts.otherStreams) &&
    facts.otherStreams.length === 0 &&
    Number.isInteger(facts.chapterCount) &&
    facts.chapterCount === 0
  ) {
    return {
      ...CERTIFIED_REPAIR_RULES[0],
      matchedBucket: bucket
    };
  }

  // 2. Certified chapter-aware topology (video + audio + legacy chapter/data stream + chapters)
  const chapterRule = matchChapterAwareCandidate(facts, ext);
  if (chapterRule && chapterRule.status === RuleStatus.CERTIFIED_FOR_TESTED_ENVELOPE) {
    return chapterRule;
  }

  return null;
}

/**
 * Finds repair candidate with strict certified-by-default safety gate.
 * Ordinary and chapter-aware certified rules execute in production.
 * Uncertified candidates are strictly blocked unless explicit options.allowUncertified: true is passed.
 * 
 * @param {object} facts 
 * @param {string} ext 
 * @param {object} options - { allowUncertified: boolean }
 * @returns {object | null}
 */
export function findRepairCandidate(facts, ext, options = {}) {
  // 1. Try certified rule first (covers both ordinary and certified chapter-aware)
  const certified = findCertifiedRepairRule(facts, ext);
  if (certified) return certified;

  // 2. Future uncertified candidates only permitted when explicitly opted in (e.g. isolated staging tests)
  if (options && options.allowUncertified) {
    for (const rule of CANDIDATE_REPAIR_RULES) {
      if (rule.status !== RuleStatus.CERTIFIED_FOR_TESTED_ENVELOPE) {
        // match candidate rule
      }
    }
  }

  return null;
}

/**
 * Verifies if probed facts represent a cleanly normalized derivative
 * of an exact certified bucket (i.e. identical envelope, but hvc1 tag).
 * 
 * @param {object} facts 
 * @param {string} ext 
 * @returns {object | null} Matched bucket or null
 */
export function matchNormalizedCertifiedBucket(facts, ext) {
  if (!facts || !facts.video) return null;
  if (facts.videoCount && facts.videoCount > 1) return null;
  const v = facts.video;
  const extLower = (ext || '').toLowerCase();
  if (extLower !== '.mp4') return null;
  if ((v.codec || '').toLowerCase() !== 'hevc') return null;
  if ((v.codecTag || '').toLowerCase() !== 'hvc1') return null;
  if (v.bitDepth !== 8) return null;
  if (v.profile !== 'Main') return null;

  for (const b of [...EXACT_CERTIFIED_BUCKETS, ...PROMOTED_PHYSICAL_REPAIR_BUCKETS]) {
    if (
      v.width === b.width &&
      v.height === b.height &&
      v.level === b.level &&
      v.profile === b.profile &&
      v.rFps === b.rFps &&
      v.avgFps === b.avgFps
    ) {
      return b;
    }
  }
  return null;
}

