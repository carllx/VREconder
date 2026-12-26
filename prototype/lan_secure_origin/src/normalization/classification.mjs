import path from 'node:path';
import { evaluateMediaFacts, IntakeClassification } from '../preflight/intake-preflight.mjs';

export const MediaClass = {
  READY_DIRECT: 'READY_DIRECT',
  EXACT_CERTIFIED_NORMALIZATION_CANDIDATE: 'EXACT_CERTIFIED_NORMALIZATION_CANDIDATE',
  NEEDS_BUCKET_CERTIFICATION: 'NEEDS_BUCKET_CERTIFICATION',
  NEEDS_DEVICE_PROBE: 'NEEDS_DEVICE_PROBE',
  UNSUPPORTED_UNKNOWN_FIX: 'UNSUPPORTED_UNKNOWN_FIX',
  INVALID_MEDIA: 'INVALID_MEDIA',
  EXPERIMENT_DERIVATIVE: 'EXPERIMENT_DERIVATIVE'
};

function mapIntakeToMediaClass(intakeClassification) {
  switch (intakeClassification) {
    case IntakeClassification.READY_DIRECT:
      return MediaClass.READY_DIRECT;
    case IntakeClassification.NORMALIZATION_CANDIDATE_CERTIFIED:
      return MediaClass.EXACT_CERTIFIED_NORMALIZATION_CANDIDATE;
    case IntakeClassification.NEEDS_BUCKET_CERTIFICATION:
      return MediaClass.NEEDS_BUCKET_CERTIFICATION;
    case IntakeClassification.NEEDS_DEVICE_PROBE:
      return MediaClass.NEEDS_DEVICE_PROBE;
    case IntakeClassification.UNSUPPORTED_UNKNOWN_FIX:
      return MediaClass.UNSUPPORTED_UNKNOWN_FIX;
    case IntakeClassification.UNREADABLE_MEDIA:
      return MediaClass.INVALID_MEDIA;
    case IntakeClassification.EXPERIMENT_DERIVATIVE:
      return MediaClass.EXPERIMENT_DERIVATIVE;
    default:
      return MediaClass.UNSUPPORTED_UNKNOWN_FIX;
  }
}

const DERIVATIVE_PATTERNS = [
  /_HVC1_TEST/i,
  /_faststart/i,
  /_HVC1\.mp4$/i,
  /_HVC1_test\.mp4$/i,
  /\.partial$/i,
  /\.vreconder\.partial$/i,
  /\.vreconder-old$/i,
  /\.tmp$/i,
  /\.temp$/i
];

/**
 * Checks if a filename or path matches known experimental derivative patterns.
 * 
 * @param {string} filePath 
 * @returns {boolean}
 */
export function isDerivativeFile(filePath) {
  const baseName = path.basename(filePath);
  return DERIVATIVE_PATTERNS.some(p => p.test(baseName));
}

/**
 * Classifies a media file given its probed facts into exact certification categories.
 * Thin adapter delegating policy evaluation to evaluateMediaFacts (SSOT in intake-preflight.mjs).
 * 
 * @param {string} filePath 
 * @param {object | null} facts 
 * @returns {{ classification: string, reason: string, repairCandidate: string | null, matchedBucket?: string }}
 */
export function classifyMedia(filePath, facts) {
  const decision = evaluateMediaFacts(facts, filePath);
  const classification = mapIntakeToMediaClass(decision.classification);
  const isCandidate = classification === MediaClass.EXACT_CERTIFIED_NORMALIZATION_CANDIDATE;

  const result = {
    classification,
    reason: decision.reason,
    repairCandidate: isCandidate ? (decision.matchedPolicy || null) : null
  };

  if (isCandidate && decision.matchedEnvelopeId) {
    result.matchedBucket = decision.matchedEnvelopeId;
  }

  return result;
}

