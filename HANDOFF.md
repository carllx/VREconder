# VREconder Session Handoff Document

> **Last Updated**: 2026-12-26 (Phase 1 Worktree Convergence Complete)  
> **Primary Target Repository Path**: `E:\PROJECTS\VREconder` (User-designated long-term primary workspace)  
> **Active Development Branch**: `feat/issue-34-render-usability-v0.1`

---

## 1. Current Repository, Branch, Worktree & Service State [VERIFIED]

| Item | Current Value | Status |
| :--- | :--- | :--- |
| **Primary Workspace** | `E:\PROJECTS\VREconder` | Branch: `feat/issue-36-catalog-snapshot-provider-v0.1` @ `bcedafa` (`modified=0`, `untracked=120`; **DO NOT `git clean` or force-switch**) |
| **Active Feature Worktree** | `E:\PROJECTS\VREconder-wt-render` | Branch: `feat/issue-34-render-usability-v0.1` @ `983f580f6c6b238ab6ad065bae960c1e9b83f0c8` (matches `origin`) |
| **Removed Old Worktrees (Phase 1)** | 7 worktrees (`wt-29`, `wt-34-3`, `wt-34-4`, `wt-34-4-persist`, `wt-int-34`, `wt-pilot`, `wt-real-media`) | Cleanly removed via `git worktree remove` (no `--force`); untracked/ignored runtime artifacts backed up externally before removal; all local/remote branches preserved |
| **Running Service A (Original)** | Ports `8080` / `8443` (`PID 20332`) | Running `prototype/lan_secure_origin/server.mjs` from `E:\PROJECTS\VREconder` (untouched) |
| **Running Service B (Isolated Render Viewer)** | Ports `18080` / `18443` (`PID 4296`) | Running isolated Render viewer (`start-p0-render-viewer.mjs` importing from `wt-render`) |
| **Running Service C (Recovery Player, 11 items)** | Ports `18081` / `18444` (`PID 244`) | Running normal VR Web Player + PC Controller with 11 admitted items (9 lossless `hvc1` copies + 2 verified library originals) awaiting user iPhone acceptance |

---

## 2. Completed Work vs. Pending / Blocked Items

### Completed [VERIFIED]
1. **iPhone Batch-Probe & First Lossless Recovery**:
   - Fixed `/video` `batchProbe=1` gating (`batch-probe-client.js`, `batch-probe-runner.mjs`, `preflight-router.mjs`, `server.mjs`).
   - Verified 1st recovered 8-bit `hvc1` copy (`hev1` -> `hvc1`, `-c copy -tag:v hvc1 -movflags +faststart`, `+8` bytes): `MEDIA_ERR_4` before -> `PASS_VIDEO` (`4096×2048`, `rVFC: 1`) on iPhone `iOS 18.7` Safari `604.1`.
   - Verified **8/8** representative lossless `hvc1` evaluation copies (**4 × 10-bit `Main 10` HEVC** + **4 × 8-bit `Main` HEVC**, resolutions `3024×1512` to `5400×2700`) all passed Level 1 `PASS_VIDEO` (`HTTP 206`, `rVFC: 1`) on iPhone `iOS 18.7` Safari `604.1`.
2. **Issue #22 Knowledge Base, Discovery & Gate Unification**:
   - Created SSOT `docs/media-compatibility-kb.md`, `.agent/skills/media-compatibility-gate/SKILL.md`, and `test-issue22-rule-consistency.mjs` (`7/7` pass).
   - Updated `AGENTS.md` (mandatory media KB + worktree lifecycle rules), `CONTEXT.md`, `.cursor/rules/video-processing.mdc`, `docs/ARCHITECTURE.md`, and `docs/research/vr-web-player-experiments.md`.
   - Verified cold-start agent discovery via an independent `research` agent with zero prior context.
   - Unified Node `classification.mjs` onto `evaluateMediaFacts` (`intake-preflight.mjs`), added `requireMoovFirst` to `verifier.mjs`, wired `verifyNormalizedOutput` into `generate_canonical_repairs.mjs`, and added `PROMOTED_PHYSICAL_REPAIR_BUCKETS` (5 verified 8-bit buckets) in `repair-rules.mjs` while keeping 10-bit & `NEEDS_BUCKET_CERTIFICATION` fail-closed.
   - Created Python `src/utils/media_gate.py` (`pre_encode_check`, `post_output_gate`, `inspect_moov_placement`), wired into Python encoders/splitter/DASH merger (`tests/test_media_gate.py` `8/8` pass) without altering encoding quality presets.
3. **313-File Batch Safety Enhancements**:
   - Added optional `keepBackup` / `backupDir` (`backup_manifest.json` + journal metadata) to `NormalizationEngine` and `BatchNormalizationRunner` (`test-normalization-backup-retention.mjs` `28/28` pass).
4. **Regression Suites Passed**:
   - `test-normalization-preflight.mjs`: `71/71`, `test-intake-preflight.mjs`: `71/71`, `test-normalization-safety-round5.mjs`: `39/39`, `test-normalization-safety-round6.mjs`: `90/90`, `test-batch-probe-manifest.mjs`: `7/7`, `test-preflight-registry-bridge.mjs`: pass, `test-server-pilot-integration.mjs`: `2/2`.

### Pending & Real Blockers [VERIFIED]
1. **Level 2/3 iPhone Real-Device Acceptance (User Action Pending)**:
   - Desktop headless Chrome CDP on `18444` verified 11-item queue loading, sound button toggle, controller `next` episode switch (`generation` isolation), and metadata/seek (`currentTime=10`), **but** Windows headless Chrome cannot hardware-decode these HEVC streams (`err: 4` on `play()`).
   - **Must be verified on user's iPhone (`18444`)**: sustained playback (>15s), audible unmuted audio, seek-while-playing, episode switching, and Bluetooth controller (SHINECON) responsiveness.
2. **10-bit HEVC & `5400×2700` Bulk Normalization Authorization**:
   - 265 of the 313 `NORMALIZATION_CANDIDATE_CERTIFIED` files are 10-bit `Main 10`. They passed Level 1 `PASS_VIDEO` on iOS 18.7, but remain intentionally **blocked** in `repair-rules.mjs` pending Level 2 sustained-playback acceptance and explicit user authorization.
3. **Desktop `test-pilot-browser-e2e.mjs` Cold-Start Slowness**:
   - Same-environment comparison against baseline `3e1ff2a` proved `verifyVideoMetadata` 15s timeout (`lastState.src=""`) is pre-existing (not a regression from audio/controller/batch-probe changes).

---

## 3. Key Technical Decisions, Lessons Learned & Entrypoints

- **Mandatory Entrypoints**: Read `AGENTS.md`, `CONTEXT.md`, `docs/media-compatibility-kb.md`, `docs/adr/0001-transactional-media-normalization.md`, and `.agent/skills/media-compatibility-gate/SKILL.md` before touching any code.
- **Core Lessons**:
  1. Never trust `canplay` or `readyState >= 1` alone: `bin_data`/`text` chapter tracks cause `videoWidth=0` audio-only fallback; require `videoWidth > 0 && videoHeight > 0 && (rVFC >= 1 || currentTime > 0.2)`.
  2. Never name user-facing media with `_hvc1.mp4`, `_HVC1_TEST`, or `_faststart` (triggers `EXPERIMENT_DERIVATIVE` rejection).
  3. Keep `compatibility-certifications.mjs` + `intake-preflight.mjs` as SSOT; never promote unverified buckets into `repair-rules.mjs`.
  4. Always verify `LOCAL_SHA === REMOTE_SHA` and `<= 600` physical lines per hand-written source file.

---

## 4. 313-File Normalization Progress & Verification Boundaries

- **Closed Library Accounting (619 MP4s in target Render library)** `[VERIFIED]`:
  - Static playable (`A`): `154` | Historical `PASS_VIDEO` bridged (`B`): `83` | Newly verified on-device (`C`): `1` original (+ `9` isolated lossless `hvc1` copies verified Level 1) | Confirmed device fail/timeout (`D`): `5` | Unverified (`E`): `376`.
- **313-File Batch Estimate** `[VERIFIED sizes / ESTIMATED duration]`:
  - Total live size: `507,854,732,800` bytes (`472.98 GiB`); largest file `5.51 GiB` (`6.62 GiB` peak temp space at `1.2x`). Target drive free space (`168.43 GiB`) requires **sequential in-place atomic swap** via `NormalizationEngine` (side-by-side copy is infeasible).
  - Pure stream-copy I/O estimate: `~2.0 hr` at `70.85 MB/s` (`~2.8 hr` at `50 MB/s`) `[ESTIMATED]`.
  - **Verification overhead** `[VERIFIED in synthetic test]`: `NormalizationEngine` runs `verifyNormalizedOutput` twice (pre-swap + post-swap, ~7 sequential reads per pass including `ffprobe`, demux check, `count_packets`, per-stream MD5), so real wall-clock batch runtime will be substantially longer than pure remux I/O.
  - **Strict Verification Boundary**: Level 1 first-frame decode (`PASS_VIDEO`) is proven for all 8 representative `hev1 -> hvc1` copies; Level 2 sustained playback and Level 3 full VR headset experience remain `[PENDING VERIFICATION]` on real iPhone.

---

## 5. Phase 2 Primary Workspace Convergence & Data Protection Plan

1. **Wait for user confirmation** that iPhone acceptance on `18444` is complete and services may be briefly stopped.
2. **Back up runtime state in `E:\PROJECTS\VREconder` FIRST** (before touching git): copy `prototype/lan_secure_origin/certs/`, `media_health_*.json*`, `normalization_journal.json`, `prototype_viewer_profile.json`, `prototype_video_profiles.json`, and `runtime_incidents.*.jsonl` to an external backup directory.
3. **Stop active services cleanly**: stop `PID 4296` (`18080/18443`), `PID 244` (`18081/18444`), and `PID 20332` (`8080/8443`).
4. **Remove `E:\PROJECTS\VREconder-wt-render`** cleanly via `git worktree remove` (after verifying `git status` is clean).
5. **Switch primary workspace `E:\PROJECTS\VREconder`**:
   - Run `git fetch origin` and non-forced `git switch feat/issue-34-render-usability-v0.1` (**NEVER** `git clean` or `git checkout -f`).
   - Verify all 120 untracked files, certs, caches, and watch history are intact (restore from Step 2 backup if anything was displaced).
   - Restart production/controlled server from `E:\PROJECTS\VREconder` and verify health.

---

## 6. Shortest Next Execution Path

1. Collect user's iPhone Level 2/3 acceptance results (sustained playback, audio, seek, episode switch, Bluetooth controller) from `18444`.
2. Execute Phase 2 convergence into `E:\PROJECTS\VREconder` (Section 5).
3. Clean up temporary evaluation directory on target drive (`~15.22 GiB` lossless copies) once approved.
4. Only after explicit user authorization: promote verified 10-bit / `5400×2700` envelopes into `repair-rules.mjs` and run bounded/full `BatchNormalizationRunner` with `keepBackup` policy confirmed.
