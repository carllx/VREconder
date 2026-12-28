# VREconder 项目进度与需求索引

2026-12-28 · 功能基线 [d1d7f31](https://github.com/carllx/VREconder/commit/d1d7f315e7cd2f146b986ff28a40960d5673ef09) · 活动分支 `feat/issue-34-render-usability-v0.1`。接手先核对远端、实际运行版本和最新用户反馈。以下为脱敏定位索引，授权以用户明确决定为准。

## 当前目标和下一步

让 iPhone Safari 用户在头显内持续观看、拖动、听到声音、用手柄切片，坏片也能跳过。以新增可实际观看的独立影片数衡量恢复效果。

### 最新已核实状态（2026-12-28，正式 8080/8443 全库实测对账）

- **Render 619 部全库实时 `/api/playback-admission` 最终对账**：
  - **`READY_DIRECT`（正式准入）**：**`618 / 619`（`99.84%`）**（`Hydrated 466 PASS_VIDEO records, invalidated: 0`；较 `561` 新增 **`+57`**）。
  - **唯一未准入**：**`1 / 619`**（`NEEDS_DEVICE_PROBE`）：`r58_53`（`origFp=fbe343554f86740c` → `newFp=1c332e0f6e42e4a7`，`bin_data_ch`，`ch=13`），iPhone 实测 `L1_PASS + L2_FAIL`（`2.37s` 处发生真实解码错误 `MEDIA_ERR_3: Media failed to decode`），已 fail-closed 拦截并保留完整备份。
- **剩余 58 部（`117.30 GiB`）正式恢复与真机验证**：
  - 全部 **`58 / 58`** 完成无损重封装（`0` 失败、`0` 隔离，`tx_journal`=`CLEANED_UP`）：`5` 部 8-bit `hev1` L180 + `2` 部无音轨（未加静音轨）+ `51` 部 `bin_data` 章节影片（统一 **Variant B**：保留原章节包括 `ch=231`，无多余 `gpmd` 轨，写入真实 `durationDeltaSec`、`chapterCountBefore/After`、`metadataAndChaptersVerified`）。
  - iPhone 一次扫码 `[8,8,8,8,8,8,8,2]` 全部完成上报并归档证据（临时 `18082/18445` 已停服）：**`58 / 58 L1_PASS`**、**`57 / 58 L2_PASS + seekRecovered=true`**、**`1 / 58 L2_FAIL`（`MEDIA_ERR_3`）**。
  - 生产注册表先完成 SHA-256 备份，仅追加 **`57`** 条 `L2_PASS`（`789 → 846` 行），正式服务已重载。
- **清理与备份门禁状态（严格未降低安全标准）**：
  - 已清理 `G:\_vreconder_iso58_eval\` 共 **`13`** 份隔离实验副本，释放 **`14.36 GiB`**；`G:\_vreconder_remux_eval_tmp` 与 `G:\_vreconder_rolling_tmp` 均为 `0` 文件 / `0.00 GiB`。
  - **备份保留（未执行未过门禁的删除）**：
    - `rolling_wave_rem58`：**`58`** 份（`117.30 GiB`）。其中 `56` 份（`114.02 GiB`）`L2_PASS + READY_DIRECT` 且 `deltaBytes >= 0`，因尚无正式 VR 播放器实际加载证据（`player_load_evidence.jsonl` 尚未产生），严格 fail-closed 保留；`1` 份 `silent_1`（`0.37 GiB`，`dB=-1`）受大小门禁保留；`1` 份 `r58_53`（`2.91 GiB`，`MEDIA_ERR_3`）保留。
    - `rolling_wave_10bit_1`：**`19`** 份（`14` 份大小异常例外 + `5` 份缺正式播放器加载证据及旧 manifest 无损字段）。
  - **磁盘余量**：`E:` **`173.04 GiB`** 可用、`G:` **`168.43 GiB`** 可用。

### 下一步

1. 排查唯一未准入项 **`r58_53`**（`fbe343554f86740c` / `1c332e0f6e42e4a7`，`2.37s` 处 `MEDIA_ERR_3`）的编码流损坏点（决定是否需要隔离重编码或保持排除）。
2. 通过正式 VR 播放器（`https://192.168.110.19:8443/`）自动触发 `player_load_evidence.jsonl` 采集后，使用 `scripts/run-rolling-backup-release.mjs` 复跑门禁并释放符合条件的 `rolling_wave_rem58` 备份（最多 `56` 份 / `114.02 GiB`）。
3. 回到 [#34](https://github.com/carllx/VREconder/issues/34) 产品体验收尾（取消点赞、收藏按有效播放次数升序、不喜欢排除自动推荐但可手动播放、默认全库均衡及跨指纹历史保护）。

### 历史节点摘要（已归档详情见下文）

- 早期 `238` → `10` 部 `10-bit hvc1` 原片接入 + `pilot6` `6` 部 + `Batch 1` `49` 部（`1` 优先 + `48` 8-bit） → `303`。
- Wave 1 `233` 部（`L1/L2` 通过） → `536 / 619`（`86.6%`）；历史已清理 Wave 1 `221` 份 + `pilot6` `6` 份 + `eval` `8` 份，共约 `314.06 GiB`。
- Wave 2 `24 / 25` 正式接入 → **`560 / 619`（`90.47%`）**。
- 仓库其余未跟踪实验/报告文件与历史服务进程（`18080/18443`、`18081/18444`）本轮未触碰。

## 需求入口

| 关注点 | GitHub 记录与边界 |
|---|---|
| 全局路线 | [#1](https://github.com/carllx/VREconder/issues/1) 总图，记录优先级变化 |
| 头显内浏览 | [#16](https://github.com/carllx/VREconder/issues/16) 主设计，演员头像、作品封面、无图占位、选择与返回；[#8](https://github.com/carllx/VREconder/issues/8) [#9](https://github.com/carllx/VREconder/issues/9) [#15](https://github.com/carllx/VREconder/issues/15) 手柄与无手柄交互；[#31](https://github.com/carllx/VREconder/issues/31) 佩戴体验 |
| 观看与推荐 | [#34](https://github.com/carllx/VREconder/issues/34) 访谈与目标、[#35](https://github.com/carllx/VREconder/issues/35) 队列。新鲜感优先，默认均衡，支持久未看、低频、常看、收藏筛选。收藏默认有效次数升序；取消点赞；不喜欢排除自动播放，可手动找回且保留收藏。未知与零次分开，播放中顺序冻结 |
| 演员与作品 | [#33](https://github.com/carllx/VREconder/issues/33) 元数据来源。头像绑定演员、封面绑定作品。当前、拍摄、发行年龄分别计算，缺日期留未知 |
| 目录和身份 | [#19](https://github.com/carllx/VREconder/issues/19) [#36](https://github.com/carllx/VREconder/issues/36) 发现范围；[#18](https://github.com/carllx/VREconder/issues/18) [#30](https://github.com/carllx/VREconder/issues/30) 文件、作品、位置、映射分别管理；[#29](https://github.com/carllx/VREconder/issues/29) 权限与证据 |
| 兼容与复用 | [#22](https://github.com/carllx/VREconder/issues/22) 未来输出；已关闭的 [#21](https://github.com/carllx/VREconder/issues/21) [#26](https://github.com/carllx/VREconder/issues/26) [#23](https://github.com/carllx/VREconder/issues/23) 供修复、探测、失败切集追溯。新经验同步到知识库、规则与回归测试 |

## 历史快照（以下内容已归档）

下文的 VERIFIED、PID、端口、分支、步骤仅描述旧会话。不得直接照旧 PID 停服、移除工作树或按旧计划执行写入。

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
