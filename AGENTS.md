## Agent skills

### Media Compatibility & Output Gate (MANDATORY for video/FFmpeg/playback tasks)

Before modifying or running any video encoding, lossless trim/concat, remuxing, Safari VR playback, admission, or batch normalization logic, read:

- **`docs/media-compatibility-kb.md`** — Unified SSOT for Safari iOS HEVC (`hvc1` vs `hev1`), `faststart` (`moov_first`), `bin_data`/chapters, 8-bit vs 10-bit verification status, and pre-encode / post-output gates.
- **`docs/adr/0001-transactional-media-normalization.md`** — Crash-safe in-place normalization state machine and rollback invariants.
- **`.agent/skills/media-compatibility-gate/SKILL.md`** — Operational checklist for media diagnosis, admission, and output verification.

### Issue tracker

GitHub issues. See `docs/agents/issue-tracker.md`.

### Triage labels

The default 5 canonical roles (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context (`CONTEXT.md` + `docs/adr/`). See `docs/agents/domain.md`.

## Code structure guardrails

Hand-written source/code files must not exceed **600 physical lines**, including throwaway prototypes. Refactor by responsibility before crossing the limit, and do not add behavior to an already-oversized source file until a safe modular seam is created. See `docs/agents/code-structure.md`.
