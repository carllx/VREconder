# VREconder 项目进度与需求索引

2026-12-26 · 功能基线 [3aa535f](https://github.com/carllx/VREconder/commit/3aa535f62c53ae0c20d3ed575b90ba681ac4cee9) · 活动分支 `feat/issue-34-render-usability-v0.1`。接手先核对远端、实际运行版本和最新用户反馈。以下为定位线索，授权以用户明确决定为准。

## 当前目标和下一步

让 iPhone Safari 用户在头显内持续观看、拖动、听到声音、用手柄切片，坏片也能跳过。以新增可正常观看的原片数衡量恢复效果。以下本机数字和测试均来自 IDE 报告。

1. **先做真机验证**。Render 619 部已盘点，238 部获准入，另有 48 部 8-bit 候选、265 部 10-bit 待测、10 部历史证据不足、5 部规格未认证、53 部复杂媒体。
   - **16/16 真实 iPhone `iOS 18.7` Safari 探测 16 项完成，10 项 L2 通过，6 项 L1 失败、L2 跳过（`18445` 隔离探测，前 7 项 + 后 9 项无遗漏合并）**：
     - **`10 / 10` 历史证据不足的 `10-bit Main 10` `hvc1` 文件**：全部 **`L1_PASS + L2_PASS`**（HTTP `206`、持续播放 `5.04–5.10s`、`rVFC` 持续增量 `+151..+278` 帧、中段 `seekRecovered: true`、`postSeekRvfcDelta` `+1..+5` 帧，覆盖 **`8192×4096` 8K**、`4320×2160`、`3840×1920`、`3413×1920`、`3200×1600`、`3024×1512`、`2880×1440`）。
     - **`6 / 6` 个 `10-bit Main 10` `hev1` 规格组代表（覆盖全库 `265` 部 10-bit 候选）**：全部 HTTP `206` + **`L1_FAIL` / `DECODE_ERROR` / `MEDIA_ERR_4`**。标签是优先验证的线索。两组文件不同，不能证明唯一原因、硬件解码路径或全部 265 部的结果。下一步仅用这 6 部的独立副本做同片对照，复用现有原片结果。
     - **边界声明**：本结果仅完成客观 L1+L2 证据采集；**主观听感/头显佩戴舒适度**仍需用户确认；**不得未经明确授权直接扩大 `repair-rules.mjs` 或启动 265 部 10-bit 批量改写**。
   - **免配对隔离测试入口已就绪（[#29](https://github.com/carllx/VREconder/issues/29)）**：`server.mjs` 新增默认关闭的 `allowPairingFreeProbe` 选项（仅在 HTTPS 且 `batchProbe=1` 且命中当前活跃探测样本时免 Cookie 放行 `/video`；`/api/videos`、`/api/media-root`、`/api/profiles/*` 等管理与数据接口仍严格 `401`；`test-pairing-free-probe-scope.mjs` **4/4 PASS**）。固定直达地址：`https://192.168.110.19:18445/compat-preflight?mode=batch`，保留 `WAITING_FOR_CLIENT`、点击开始、`claim` 后计时与断线恢复。
   - **6 部 `10-bit hev1` 同片对照 `hvc1` 副本真机实测全部完成（`6 / 6` 通过，不重编码、不改原片）**：
     - **`6 / 6` 从原片 `MEDIA_ERR_4` 转为 `HTTP 206 + L1_PASS + L2_PASS`**：
       - `#1` (`2880×1440@60`, `8eb4b1461d764b9a`, `10s + 1` 重试单项复测): `sust=5.043s`, `rVFC +251`, `seek=true`, `postSeek +3`（原瞬时 `HTTP_RANGE_ERR` 为旧 `5s` 单次预检超时，非解码失败）
       - `#2` (`3024×1512`, `fab4cd3fd8ee20e4`): `sust=5.067s`, `rVFC +269`, `seek=true`, `postSeek +4`
       - `#3` (`4096×2048`, `d1359ac920d51b56`): `sust=5.023s`, `rVFC +266`, `seek=true`, `postSeek +1`
       - `#4` (`4320×2160@30`, `fa4b18272622cafb`): `sust=5.015s`, `rVFC +149`, `seek=true`, `postSeek +2`
       - `#5` (`4320×2160@60`, `7716eeaffda1e4ac`): `sust=5.094s`, `rVFC +265`, `seek=true`, `postSeek +1`
       - `#6` (`4320×2160@59.94`, `46ed4d98d2cfc99e`): `sust=5.011s`, `rVFC +253`, `seek=true`, `postSeek +4`
   - **已执行授权接入与首批 6 部真实原片无损重封装试点（共新增 `+16` 部 `READY_DIRECT` 原片）**：
     - **10 部 `10-bit hvc1` 原片正式接入**：生产 `media_health_registry.jsonl` 与 `device_probe_cache.json` 已先做 SHA-256 备份，接入后 **`0/10 → 10/10 READY_DIRECT`**。
     - **6 部授权试点无损重封装（`pilot6`，合计 `8.30 GiB`，不重编码、单文件串行、全量跨盘 SHA-256 备份保留于 `E:`）**：全部 **`6/6` `delta=+8B`、音视频包数严格一致、`moov_first` + `hvc1`、`0` 历史命中丢失、`6/6 READY_DIRECT`**，总耗时 **`452.7s`（`7m33s`，约 `54.5 s/GiB`）**。
     - **规则边界**：`repair-rules.mjs` 的只读 `CANDIDATE_10BIT_VERIFIED_ENVELOPES` 已补齐第 6 个规格组（`2880×1440@60` L150），**仍严格保持 fail-closed**（`test-issue22-rule-consistency.mjs` **7/7 PASS**），未扩大至其余 **259** 部。
     - **全量成本提示**：按实测 `54.5 s/GiB` 估算，剩余 259 部（约 `390 GiB`）串行恢复约需 **~5.9 小时**；且当前 `E:` 余量 **`323.42 GiB`**，**不足以**一次性保存全部未裁剪跨盘原片备份（需额外盘或分批策略）。
     - **Phase 2 主目录正式归位已完成（唯一长期工作目录 `E:\PROJECTS\VREconder`）**：
       - 停服前已完成真实隔离 HTTPS 冒烟验证、`rolling-backup-gate.mjs` 保留文件真实指纹校验加固（**`10/10 PASS`**）、以及 `115+2→116` 注册表去重核实（`adef502534dc224d`、`f48f64097fc01b40` 中 1 条与既有 `fingerprintId` 合并，`102` imported、`0` invalidated）。
       - 已优雅停止旧 `8080/8443`、`18080/18443`、`18081/18444`；全量运行数据与证书备份至 `E:\PROJECTS\VREconder_backups\phase2_pre_switch_20261226\`（27 文件 / `4.83 MiB`）。
       - `wt-render` 已 `git switch --detach` 保留为回滚树（未删除）；主目录 `E:\PROJECTS\VREconder` 已非强制切换至 `feat/issue-34-render-usability-v0.1`。
       - 已合并两份停写 `ledger.journal.ndjson`（**`873/873` 唯一事件**）及 `18444` 仅 **2 条**真实非测试注册记录（排除 `9` 份测试副本），复用可信 Root CA/TLS 证书至 `prototype/lan_secure_origin/certs/`。
       - 统一正式服务已通过 `scripts/start-unified-render.mjs` 在 `8080/8443` 启动（默认 `G:\Media\VR\Render`）：实测 **TLS 通过、`/api/videos` `200`（`619` 部）、`/api/profiles` `200`、新增 `16/16` 全部 `HTTP 206`**。
       - **滚动恢复事务安全闭环完成（已通过独立 Verifier `PASS`，暂未恢复真实写入）**：新增 [rolling-tx-safety.mjs](prototype/lan_secure_origin/src/normalization/rolling-tx-safety.mjs)（`217` 行）与加固后的 [run-rolling-recovery.mjs](prototype/lan_secure_origin/scripts/run-rolling-recovery.mjs)（`345` 行）：持久化 `tx_journal.json`（先写盘再改内存 `tx.phase`、`NEW_MOVED` 即持久化 `newFp`、独立 `registryAppended` 守卫）、备份禁止覆盖（SHA-256 一致复用、不同即中止）、注册表追加与 manifest 幂等恢复（`findLast` + `origPath` 指纹核验）、`fsyncSync` 原子写盘、磁盘预检与播放让位（`test-rolling-recovery-safety.mjs` **`7/7 PASS`**，含真实 `6×15=90/90` 多进程并发追加测试）。
       - **Batch 1 当前现场**：已完成 **`2` 部**（`5127977c776f2558` → `535b40c8e1322312`、`a4ba1057b6dac386` → `9088f4e996f3b0fd`），`#3`（`9b7e0c7df4fb642d`）保留完整备份（`2.08 GiB`）与临时输出，待复审恢复时自动 SHA-256 复用；剩余 **`47` 部 / `74.81 GiB`**（`0` 残留交换文件、`0` 损坏记录）。
2. **并行补齐实际接入**。增量入库和内容身份模块已做隔离测试，受控服务尚未默认接入。验证真实 Controller 选目录、下载完成、下次刷新、重启、改名移动后历史与偏好连续性。未变文件复用缓存。重封装仍判新资产，先定显式关联和回滚，重编码与剪辑不自动继承。续播位置待验证。
3. **主目录归位与恢复**。维护窗口另行授权。先核对启动依赖、证书、备份与恢复；停写后做一致性备份。优先在临时树干净且已保存时 detach 释放分支，保留回滚树至主目录复验成功。先提报 3–5 部匹配样本、跨盘备份空间及还原证据。真实替换、清理副本、删除工作树和合并各自按授权进行。不得整批放行。
4. **设计由 Browser Lead 牵头**。复用 [访谈决策与设计记录](docs/design/iphone-playlist-and-auto-classification.md)，先对照下表；确认后将决定、验收条件与证据回填对应 Issue。原型、权重、图片来源未定。生产 Stash 接入仍待证据。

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
