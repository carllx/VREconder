---
name: media-compatibility-gate
description: Mandatory pre-encode, remux, and Safari VR playback compatibility checklist for VREconder. Use whenever touching HEVC, AV1, FFmpeg, lossless cut/concat, batch conversion, NormalizationEngine, or playback admission.
---

# Media Compatibility Gate Skill

When working on any video processing, FFmpeg command, transcoding, stream-copy remuxing, splitting/merging, or Safari VR playback task in VREconder:

1. **Read the SSOT first**: Open `docs/media-compatibility-kb.md` and `docs/adr/0001-transactional-media-normalization.md`.
2. **Enforce Safari iOS HEVC invariants**:
   - HEVC MP4s MUST use `-tag:v hvc1` (never `hev1`, which fails with `MEDIA_ERR_SRC_NOT_SUPPORTED` Code 4) and `-movflags +faststart` (`moov_first`).
   - Never assume `canplay` or `readyState >= 1` means video playback works: legacy `bin_data`/`text` chapter tracks cause `videoWidth=0` audio-only fallback. Require `videoWidth > 0 && videoHeight > 0 && (rVFC >= 1 || currentTime > 0.2)`.
3. **Respect single rule source & fail-closed safety**:
   - Admission classification lives in `prototype/lan_secure_origin/src/preflight/compatibility-certifications.mjs` and `intake-preflight.mjs`.
   - Destructive in-place repair authorization lives in `prototype/lan_secure_origin/src/normalization/repair-rules.mjs` (`findRepairCandidate`). Never promote unverified buckets (e.g. unapproved 10-bit `Main 10` or `NEEDS_BUCKET_CERTIFICATION`) into `repair-rules.mjs` without device proof and explicit authorization.
   - Never name user-facing output files with `_HVC1.mp4`, `_HVC1_TEST`, or `_faststart` (they trigger `EXPERIMENT_DERIVATIVE` exclusion).
4. **Distinguish verification levels & `hvc1` vs `hev1`**: Never equate Level 1 first-frame decode (`PASS_VIDEO`) with Level 2 sustained playback/seek or Level 3 full VR headset experience. Passing `10-bit Main 10` **`hvc1`** samples (including `6/6` same-file A/B `hev1 -> hvc1` controls) does NOT auto-authorize bulk **`hev1`** rewriting in `repair-rules.mjs`.
5. **Remote batch-probe invariants**: Always keep `WAITING_FOR_CLIENT` before first user tap, arm per-sample timeouts only after `/claim` succeeds (single timer owner — `disableRunnerTimeout: true`), check `/claim` and `/report` HTTP + `{ ok: true }` before marking done (idempotent retry), wrap client probing in `try/finally`, use bounded retry (10s timeout + 1 retry) for Range pre-checks classifying network errors strictly as `TRANSPORT_ERROR` (never `DECODE_ERROR`), test non-loopback auth (never treat `HTTP 401` or pre-client timeouts as media failure), and run `test-batch-probe-wait-client.mjs` after changing probe orchestration.
6. **Pre-encode & Post-output gates**: Always run `ffprobe` pre-checks and post-output verification (`verifyNormalizedOutput` in `verifier.mjs` for Node, or `post_output_gate` with temp-publish in `src/utils/media_gate.py` for Python). Do not overwrite or delete Source Media outside `NormalizationEngine`'s transactional journaled flow.
7. **Rolling-backup retention gate**: Under tight disk space, use bounded rolling batches (`≤ 100 GiB`). Only release original `.mp4` backups via `rolling-backup-gate.mjs` after all 7 fail-closed gates pass (no re-encode, stream/packet/duration match, chapters/metadata intact, player loaded repaired file, iPhone L1+L2 sustained + seek pass, history/prefs intact, no open transaction/anomaly). Never delete configs, ledgers, certs, manifests, or audit logs.
