# VREconder Media Compatibility & Output Gate Knowledge Base (Issue #21 / #22)

> **Single Source of Truth (SSOT)** for Safari iOS VR media compatibility, pre-encode/pre-op checks, post-output verification gates, and historical lessons learned.
> Any agent working on video playback, FFmpeg encoding, lossless trim/concat, remuxing, or batch normalization **MUST** consult this document before proposing commands or editing media pipelines.

---

## 1. Core Compatibility Rules & Failure Catalog

| Symptom / Error | Root Cause | Verified Solution | Failed / Forbidden Approaches |
| :--- | :--- | :--- | :--- |
| **`MEDIA_ERR_SRC_NOT_SUPPORTED` (Code 4)** on HEVC `.mp4` in iOS Safari | Video stream uses `hev1` sample-entry tag (parameter sets in-band) instead of `hvc1` (parameter sets in `moov`/`stsd`). | Lossless container remux: `ffmpeg -y -i <in> -c copy -tag:v hvc1 -movflags +faststart <out>`. | Re-encoding when stream-copy is valid; assuming `HEVC` codec alone guarantees Safari playback; trusting `canplay` without pixel/frame checks. |
| **Audio-only fallback** (`videoWidth=0`, `videoHeight=0`, `rVFC=0`) on chaptered HEVC `.mp4` | Legacy `data` stream (`bin_data` / `text` QuickTime chapter track) causes Safari to fail video track initialization while reporting audio readiness. | Strip `data` streams while preserving chapter metadata where certified (`BUCKET_A2_4K_60FPS_WAKUI`): `-map 0:v -map 0:a -map_chapters 0 -c copy -tag:v hvc1` (note: verify output has no `bin_data` stream if target strips it, or test on-device). | Blind `-map 0` on chaptered assets with `bin_data`; treating `readyState >= 1` or `canplay` without `videoWidth > 0 && videoHeight > 0 && rVFC >= 1` as playable. |
| **`PROBE_TIMEOUT` (25s)** on `hvc1` `.mp4` | `moov` atom at end of file (`mdat_first`) or slow-start network/container layout stalls Safari metadata fetch. | Ensure `-movflags +faststart` (`moov_first`) during remux/encode; use >= 25s device probe timeout for slow-start verification. | Declaring `hvc1` files permanently unplayable on short (< 15s) probe timeouts without inspecting `moovLocation`. |
| **10-bit `Main 10` HEVC rejected by `NormalizationEngine`** | Rule authority split: `compatibility-certifications.mjs` classifies 10-bit `Main 10` as `NORMALIZATION_CANDIDATE_CERTIFIED`, but `repair-rules.mjs` (`matchExactCertifiedBucket`) hard-requires `bitDepth === 8 && profile === 'Main'`. | Keep unpromoted rules fail-closed in `repair-rules.mjs` until physical-device evidence is recorded; promote only envelopes with verified `PASS_VIDEO` device proof. | Blindly relaxing `repair-rules.mjs` without device verification, or silently running batch normalization on uncertified buckets. |
| **H.264 fatal container corruption** (`GRP-INCOMPAT-015`) | Corrupt elementary/container packets even under `avc1` tag. | Fail closed as `UNSUPPORTED_UNKNOWN_FIX` / `DEVICE_PROBE_FAILED`; do not remux-promote. | Assuming all `h264`/`avc1` files are `READY_DIRECT` without topology/container/demux verification. |
| **Derivative file rejected (`EXPERIMENT_DERIVATIVE`)** | Filename matches `DERIVATIVE_PATTERNS` in `classification.mjs` (`_HVC1.mp4$`, `_HVC1_TEST`, `_faststart`, `.partial`, `.vreconder-old`, `.tmp`). | Use clean production naming or explicit `batchProbe=1` active-session gating for isolated probe targets only. | Naming user-facing playback variants with `_hvc1.mp4` or `_faststart.mp4` suffixes. |

---

## 2. Verified Matrix vs. Unknown Scope

> **Verification Level Distinction (Mandatory)**:
> - **Level 1 — First-Frame Decode (`PASS_VIDEO` via Batch-Probe)**: HTTP `206` + `loadedmetadata` + `videoWidth > 0` + `videoHeight > 0` + `requestVideoFrameCallback` (`rVFC >= 1`) or `currentTime > 0.2`. Proves Safari hardware decoder initialization, **NOT** full playback stability.
> - **Level 2 — Sustained Playback**: Continuous playback past watch threshold, audio unmuted (`AUDIO_STATE`), seek/pause/resume stability, and stall-free buffering.
> - **Level 3 — Full VR Experience**: Stereo WebGL rendering + lens/viewer profile + Bluetooth controller (Gamepad/Keyboard/MediaSession) + watch-history persistence.

| Category / Envelope | Device & OS Tested | Verification Level | Current Status |
| :--- | :--- | :--- | :--- |
| Standard 8-bit `hvc1` (`Main`, `yuv420p`, `4096×2048` / `4320×2160`, AAC, `moov_first`) | iPhone `iOS 18.7` Safari `604.1` | Level 1 + Level 2/3 | **Verified Playable (`READY_DIRECT`)**; 5 physical-evidenced `hev1 -> hvc1` repair buckets promoted to `PROMOTED_PHYSICAL_REPAIR_BUCKETS` in `repair-rules.mjs`. |
| Lossless `hev1 -> hvc1` (`-c copy -tag:v hvc1 -movflags +faststart`) on 8-bit `Main` (`4096×2048`, `4320×2160`, `5400×2700`) | iPhone `iOS 18.7` Safari `604.1` | Level 1 (`4/4 PASS_VIDEO` in batch eval; `1` sample verified in normal player Admission + Range 206) | **Level 1 Verified (`PASS_VIDEO`)**; `5400×2700` & unpromoted buckets remain gated in `repair-rules.mjs` pending formal bucket promotion. |
| Lossless `hev1 -> hvc1` (`-c copy -tag:v hvc1 -movflags +faststart`) on **10-bit `Main 10`** (`3024×1512`, `4096×2048`, `4320×2160`) | iPhone `iOS 18.7` Safari `604.1` | Level 1 (`4/4 PASS_VIDEO`, HTTP `206`, `rVFC: 1`) | **Level 1 Verified (`PASS_VIDEO`)**; **NOT yet promoted** into `repair-rules.mjs` (remains fail-closed for destructive batch until sustained-playback & authorization review). |
| `NEEDS_DEVICE_PROBE` (`hvc1` non-standard topology/container) | iPhone `iOS 18.7` Safari `604.1` | Level 1 + Normal Player Range `206` | Admitted **per-file** via `media_health_registry.jsonl` -> `DeviceProbeCache` (`hydrateAdmissionFromRegistry`). |
| AV1 `av01` (`4320×2160` Main L16 8-bit 60fps) | Historical `#21` physical cert | Level 1 | Certified in `compatibility-certifications.mjs` (`CERTIFIED_DIRECT_PLAY_ENVELOPES`), **missing** in `classification.mjs`. |
| `NON_STANDARD_TOPOLOGY` with `bin_data` + chapters (unremediated) | iPhone `iOS 18.7` Safari `604.1` | Level 1 (`2/2 PROBE_TIMEOUT` 25s) | **Blocked / Unverified** for bulk remux; requires chapter-aware isolation & device proof. |
| Resolutions `> 5400×2700` (e.g. `8K 7680×3840`), Dolby Vision, HDR10+ HLG, WebM/MKV containers | Not in current Render `hev1` sample set | **UNKNOWN** | Fail-closed (`NEEDS_DEVICE_PROBE` / `UNSUPPORTED_UNKNOWN_FIX`). |

---

## 3. Why Historical Issues Required Re-Investigation (Audit Summary)

1. **Missing Agent Discovery Path**: `AGENTS.md` had no link to media compatibility docs; `.cursor/rules/video-processing.mdc` documented only the legacy Python `libx265` (`main10`) pipeline without Safari `hvc1`/`faststart`/`bin_data` gates; `docs/research/vr-web-player-experiments.md` left `EXP-003` marked `NEXT / 待测试补充`.
2. **Dual Policy Engines**: `intake-preflight.mjs` + `compatibility-certifications.mjs` (used by `/api/playback-admission` and health scanner) diverged from `classification.mjs` + `repair-rules.mjs` (used by `NormalizationEngine` and `batch-runner.mjs`).
3. **Output Pipelines Without Gates**: Python encoders, splitters, DASH mergers, and `generate_canonical_repairs.mjs` previously checked only `exists() && st_size > 0` or stream MD5 without enforcing `-tag:v hvc1`, `-movflags +faststart`, or `verifyNormalizedOutput`.

---

## 4. Media Output Entrypoints & Unified Gate Standard

All media-producing paths MUST target a single rule source (`compatibility-certifications.mjs` + `intake-preflight.mjs`) and enforce Pre-Encode/Pre-Op + Post-Output gates:

| Pipeline / Entrypoint | Location | Current Gap | Required Unified Gate |
| :--- | :--- | :--- | :--- |
| **Normalization Engine** | `prototype/lan_secure_origin/src/normalization/normalization-engine.mjs` | Uses `repair-rules.mjs` (missing AV1 & unpromoted envelopes); `verifier.mjs` does not check `moov_first`; `.vreconder-old` deleted immediately on `DONE` (no `keepBackup`). | Align `repair-rules.mjs` with `compatibility-certifications.mjs` (promoted verified buckets only); add `requireMoovFirst` to `verifier.mjs`. |
| **Derivative Generator** | `prototype/lan_secure_origin/generate_canonical_repairs.mjs` | Checks stream MD5 only; skips `verifyNormalizedOutput`. | Reuse `verifyNormalizedOutput` (`verifier.mjs`) + `moov_first` check. |
| **Python Encoders** | `src/encoders/hevc_encoder.py`, `advanced_hevc_encoder.py`, `src/main.py` | Omit `-tag:v hvc1` (and final concat omits `+faststart`); post-check only `st_size > 0`. | Pre-encode `ffprobe` fact check; post-output check for `hvc1`, `moov_first`, `yuv420p`/`p010le`, non-zero A/V streams. *(Do not alter production encoding presets without separate review.)* |
| **Splitter & DASH Mergers** | `src/processors/video_splitter.py`, `src/combiners/dash_merger.py`, `scripts/*/merge_dash.*` | Omit `-tag:v hvc1` and `+faststart` on final concat; no `ffprobe` post-check. | Run unified post-output `ffprobe` check (`codec_tag_string == hvc1` for HEVC, `moov_first`, intact A/V). |

---

## 5. Evidence, Commits, and Regression Tests

- **ADRs & Context**: [CONTEXT.md](../CONTEXT.md), [ADR-0001](adr/0001-transactional-media-normalization.md) (`3bd2b69`).
- **Key Commits**: `3bd2b69` (NormalizationEngine + ADR-0001), `36bc787` (chapter-aware `BUCKET_A2`), `4458c74` (`compatibility-certifications.mjs` + `intake-preflight.mjs`), `8d59fb5` (`ExactFileAuthorizer`), `ffbf589` (`videoWidth > 0 && rVFC` gate), `3e1ff2a` (`batch-probe-runner.mjs` + `DeviceProbeCache` bridge).
- **Regression Suites (`prototype/lan_secure_origin/`)**:
  - `test-intake-preflight.mjs` (71/71)
  - `test-normalization-preflight.mjs` (71/71)
  - `test-normalization-safety-round5.mjs` (39/39) & `round6.mjs` (90/90)
  - `test-preflight-registry-bridge.mjs` & `test-batch-probe-manifest.mjs` (7/7)
  - `test-issue22-rule-consistency.mjs` (Issue #22 rule-source & output-gate contract)
