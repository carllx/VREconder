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

> **Verification Level Distinction (Mandatory — Never Conflate Levels)**:
> - **Level 1 — First-Frame Decode (`PASS_VIDEO` / 首帧成功)**: HTTP `206` + `loadedmetadata` + `videoWidth > 0` + `videoHeight > 0` + `requestVideoFrameCallback` (`rVFC >= 1`) or `currentTime > 0.2`. Proves Safari hardware decoder initialization, **NOT** sustained playback or full VR usability.
> - **Level 2 — Sustained Playback (持续播放成功)**: Continuous playback (>15s / past watch threshold), audible unmuted audio (`AUDIO_STATE`), seek/pause/resume recovery, and stall-free buffering on real iPhone.
> - **Level 3 — Full VR Experience (完整体验通过)**: Stereo WebGL rendering + lens/viewer profile + episode switching + Bluetooth controller (Gamepad/Keyboard/MediaSession) + watch-history persistence + error recovery.
> - **Level 4 — Authorized Batch Normalization (允许批量改写)**: Explicit user authorization + promoted bucket in `repair-rules.mjs` + verified backup/rollback/disk capacity plan. **Never** equate Level 1 first-frame pass with Level 2/3 acceptance or Level 4 batch rewrite permission.
> - **Stream Preservation Invariant**: Never silently drop chapters, audio tracks, or other data streams (e.g. `-an` fallback or blind `-map 0:v` stripping). Any topology change (such as chapter-aware `BUCKET_A2`) must be explicitly verified for packet/MD5/chapter semantic equivalence.

| Category / Envelope | Device & OS Tested | Verification Level | Current Status |
| :--- | :--- | :--- | :--- |
| Standard 8-bit `hvc1` (`Main`, `yuv420p`, `4096×2048` / `4320×2160`, AAC, `moov_first`) | iPhone `iOS 18.7` Safari `604.1` | Level 1 + Level 2/3 | **Verified Playable (`READY_DIRECT`)**; 5 physical-evidenced `hev1 -> hvc1` repair buckets promoted to `PROMOTED_PHYSICAL_REPAIR_BUCKETS` in `repair-rules.mjs`. |
| Lossless `hev1 -> hvc1` (`-c copy -tag:v hvc1 -movflags +faststart`) on 8-bit `Main` (`4096×2048`, `4320×2160`, `5400×2700`) | iPhone `iOS 18.7` Safari `604.1` | Level 1 (`4/4 PASS_VIDEO` in batch eval; `1` sample verified in normal player Admission + Range 206) | **Level 1 Verified (`PASS_VIDEO`)**; `5400×2700` & unpromoted buckets remain gated in `repair-rules.mjs` pending formal bucket promotion. |
| Lossless `hev1 -> hvc1` (`-c copy -tag:v hvc1 -movflags +faststart`) on **10-bit `Main 10`** (`2880×1440`, `3024×1512`, `4096×2048`, `4320×2160`) | iPhone `iOS 18.7` Safari `604.1` | Level 1 + Level 2 (`6/6` same-file A/B control + `6/6` authorized serial pilot swap: `delta=+8B`, exact packet match, `moov_first`, SHA-256 cross-drive backup, `6/6 READY_DIRECT`, `452.7s / 8.30 GiB`) | **6/6 Pilot Recovered & Admitted**; 6 envelopes recorded read-only in `CANDIDATE_10BIT_VERIFIED_ENVELOPES` (**NOT promoted** into `CERTIFIED_REPAIR_RULES`; remaining 259 stay fail-closed pending user authorization & backup capacity). |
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

| Pipeline / Entrypoint | Location | Actual Current Implementation | Remaining Gaps / Watchouts |
| :--- | :--- | :--- | :--- |
| **Normalization Engine & Batch Runner** | `prototype/lan_secure_origin/src/normalization/normalization-engine.mjs`, `batch-runner.mjs`, `verifier.mjs`, `journal.mjs`, `repair-rules.mjs`, `inventory-scanner.mjs` | Unified `classification.mjs` onto `evaluateMediaFacts`; promoted 5 verified 8-bit buckets in `repair-rules.mjs` (10-bit & uncertified buckets stay fail-closed); both rules in `repair-rules.mjs` pass `-movflags +faststart`; `verifier.mjs` enforces `requireMoovFirst`; optional `keepBackup` + `backupDir` (`backup_manifest.json`) survives crash recovery in `journal.mjs`; `evaluateBackupDirSafety` enforces cross-drive / same-drive free-space & write-access prechecks before mutation. | `normalization-engine.mjs` only enforces `moov_first` when the matched bucket declares `moovLocation: 'moov_first'` (though `ffmpegArgs` now always emits `-movflags +faststart`). |
| **Derivative Generator** | `prototype/lan_secure_origin/generate_canonical_repairs.mjs` | Runs `-c copy -tag:v hvc1 -movflags +faststart`, refuses overwriting pre-existing targets or matching source path, invokes `verifyNormalizedOutput(..., { requireMoovFirst: true })`, and only unlinks freshly created failed derivatives. | Legacy Issue #21 probe tool; outputs `_REPAIR_PROBE_HVC1.mp4` outside active media roots only. |
| **Python Encoders & Main Pipeline** | `src/encoders/hevc_encoder.py`, `advanced_hevc_encoder.py`, `src/main.py`, `src/utils/media_gate.py` | Enforces `pre_encode_check` + `-tag:v hvc1` + `-movflags +faststart` + `post_output_gate(..., remove_on_failure=True, source_paths=..., existed_before=...)` which safely deletes only freshly created rejected outputs (never source or pre-existing files), without altering production encoding presets. | `src/main.py` concat does not inject `-tag:v hvc1` if pre-encoded segments were `hev1` (caught and removed by `post_output_gate`). |
| **Python Splitter & DASH Merger** | `src/processors/video_splitter.py`, `src/combiners/dash_merger.py` | Enforces `pre_encode_check`, `-movflags +faststart`, and `post_output_gate(..., remove_on_failure=True, source_paths=..., existed_before=...)` on segment & merged outputs; `dash_merger.py` retry unlinks guarded by `can_unlink_failed`. | `skip_encode=True` split mode passes `require_hvc1=False` (preserves source tag); `merge_segments` & `dash_merger` concat `-c copy` do not retag `hev1 -> hvc1` (rejected and deleted by `post_output_gate`). |
| **Standalone Shell / PS1 DASH Scripts** | `scripts/windows/merge_dash.ps1`, `batch_merge_dash.ps1`, `scripts/macos/merge_dash.sh`, `batch_merge_dash.sh` | Legacy standalone scripts. | **UNPROTECTED GAP**: No `-tag:v hvc1`, no `-movflags +faststart`, no `ffprobe` post-output gate, and contain a `"Video Only"` (`-an`) fallback that can silently drop audio tracks. Avoid for production VR media; prefer `src/combiners/dash_merger.py`. |

---

## 5. Evidence, Commits, and Regression Tests

- **ADRs & Context**: [CONTEXT.md](../CONTEXT.md), [ADR-0001](adr/0001-transactional-media-normalization.md) (`3bd2b69`).
- **Key Commits**: `3bd2b69` (NormalizationEngine + ADR-0001), `36bc787` (chapter-aware `BUCKET_A2`), `4458c74` (`compatibility-certifications.mjs` + `intake-preflight.mjs`), `8d59fb5` (`ExactFileAuthorizer`), `ffbf589` (`videoWidth > 0 && rVFC` gate), `3e1ff2a` (`batch-probe-runner.mjs` + `DeviceProbeCache` bridge).
- **Regression Suites (`prototype/lan_secure_origin/`)**:
  - `test-intake-preflight.mjs` (71/71)
  - `test-normalization-preflight.mjs` (71/71)
  - `test-normalization-safety-round5.mjs` (39/39) & `round6.mjs` (90/90)
  - `test-preflight-registry-bridge.mjs` & `test-batch-probe-manifest.mjs` (14/14)
  - `test-batch-probe-wait-client.mjs` (5/5; `WAITING_FOR_CLIENT`, no double-timer, claim/report retry, item #8 exception recovery, disconnect/reconnect)
  - `test-issue22-rule-consistency.mjs` (7/7; Issue #22 rule-source & output-gate contract)
  - `test-repair-faststart.mjs` (5/5; faststart `-movflags +faststart` & fail-closed rule bounds)
  - `test-normalization-backup-retention.mjs` (73/73; `keepBackup` crash recovery & cross-drive `backupDir` prechecks)
  - `test-rolling-backup-gate.mjs` (9/9; real SHA-256/manifest/symlink/traversal/freshness/WAL-audit rolling backup gate)
  - `tests/test_media_gate.py` (20/20; safe temp-publish & `remove_on_failure` guards)

## 6. Batch-Probe Operations Lessons (`hvc1` vs `hev1` & Remote Reliability)

### Rolling-Backup Storage Policy (Updated 2026-12-26)
- Do **not** retain permanent dual full-library copies when disk space is tight. Operate in **bounded rolling batches** (e.g. `≤ 100 GiB` per batch): backup → lossless remux → verify → load in production player → verify on-device → release original backup.
- Deleting any original backup **MUST** pass `evaluateRollingBackupRelease` (`src/normalization/rolling-backup-gate.mjs`) — all 7 gates fail-closed: (1) no re-encoding, (2) streams/packets/duration match, (3) chapters & metadata intact, (4) production player loaded repaired file, (5) real iPhone L1 + L2 sustained playback & seek recovery verified, (6) history/favorites/VR prefs intact, (7) no open transaction or recovery anomaly.
- **Never** delete configs, ledgers (`ledger.journal.ndjson`), registries, caches, certs, or audit manifests/logs. Every backup release must append an immutable audit receipt (`deletionLogPath`).

- **Always distinguish `hvc1` vs `hev1`**: Verified `10-bit Main 10` **`hvc1`** files passed real iPhone `iOS 18.7` Safari `L1_PASS + L2_PASS` (`7/7`, including `8192×4096` 8K, `sustainedPlaySec 5.04–5.08s`, midpoint `seekRecovered: true`, `+1..+4` post-seek `rVFC` frames). This does **NOT** automatically authorize bulk `hev1 -> hvc1` rewriting or expand `repair-rules.mjs`.
- **Single timer owner (no double-timer)**: `batch-probe-runner.mjs` MUST run with `disableRunnerTimeout: true` when `multi-batch-probe-session.mjs` manages `startTimeoutOnClaim: true` (otherwise `buildBatchProbeManifest` clamps `timeoutMs` to `60s` and times out unclaimed tasks).
- **Client resilience invariants**: Check `/claim` HTTP + `{ ok: true }` before probing; add to `reportedIds` ONLY after `/report` confirms HTTP 2xx + `{ ok: true }` (keep pending payload for idempotent retry); wrap probe/claim/report in `try/finally { probing = false; }`; surface `HTTP 401` explicitly so users open `/pair` instead of misreading auth blocks as decode failures. `checkRangeStatus` uses a 10s per-attempt timeout with 1 automatic retry (`rangeAttempts`, `rangeError`) and always classifies transient Range errors as `TRANSPORT_ERROR` (never `DECODE_ERROR`).
- **Non-loopback smoke test & pairing-free scope**: Always test paired cookie auth (not just `127.0.0.1` loopback, which bypasses LAN auth). Never classify pre-client or `HTTP 401` timeouts as bad media. For home-LAN isolated probe sessions, `allowPairingFreeProbe: true` (default `false`) exempts **only** the currently active `batchProbe=1` target on HTTPS — all management, profile, catalog, and non-active `/video` routes remain `401` (`test-pairing-free-probe-scope.mjs` 4/4).
