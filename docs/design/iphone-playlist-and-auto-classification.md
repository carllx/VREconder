# Design Task: iPhone Playlist & Viewing-Behavior Auto-Classification

> **Status**: Open design task (next phase) — **NOT approved for implementation**.
> **Scope boundary**: No UI implementation is performed in this round, and **no design choices in Section 3 are frozen**.

---

## 1. Purpose & Non-Goals

Define the product and UX architecture for browsing, grouping, and automatically classifying VR media on **iPhone Safari** based on viewing behavior, while preserving compatibility safety and existing library/queue semantics.

**Non-goals for this round:**
- No changes to the current VR Web Player UI or controller pilot panel.
- No automatic reclassification of media compatibility buckets or `repair-rules.mjs` promotions.
- No silent migration or overwriting of existing watch-history, preference, or probe-registry schemas.

---

## 2. Inherited Decisions & Existing Contracts

Any future design **must** inherit the following already-implemented foundations rather than duplicating or bypassing them:

| Area | Existing Contract / Decision | Primary Reference |
| :--- | :--- | :--- |
| **Preferences** | Explicit user signals for **favorites** (`isFavorite`) and **disliked** items, with conflict tracking when records disagree. | `prototype/lan_secure_origin/src/controls/controller-pilot-panel.js` |
| **Watch History Ledger** | Three-state status: **`UNKNOWN`**, **`CONFIRMED_ZERO`**, and **`PLAYED`**, alongside `totalWatchSeconds` and confirmed effective play count. Never collapse `UNKNOWN` into `CONFIRMED_ZERO`. | `src/catalog/catalog-snapshot-provider.mjs`, `src/queue/playback-queue-policy.mjs` |
| **Balanced Recommendation** | Disjoint bucket ordering (e.g., `C_CONFIRMED_ZERO` separated from played/unknown items); favorites ordered primarily by confirmed effective play count ascending. | `src/queue/playback-queue-policy.mjs` |
| **Frozen Queue** | Active playback sessions operate on an immutable in-session queue snapshot (`frozenQueue`) so background scans or live updates never reshuffle `Prev`/`Next` mid-session. | `src/media/pilot-queue-client.js` |
| **Identity Separation** | **Device/file identity** (`fingerprintId`: canonical path + `size` + `mtimeMs`) is strictly separate from **`logicalMediaKey`**. `logicalMediaKey` stays `null` (`UNRESOLVED`) unless explicitly resolved and verified; never infer it from filename alone. | `src/catalog/catalog-snapshot-provider.mjs`, `src/catalog/stash-graphql-mapper.mjs` |
| **Compatibility Levels 1–4** | Strictly separate verification levels — **Level 1**: First-Frame Decode (`PASS_VIDEO`), **Level 2**: Sustained Playback, **Level 3**: Full VR Experience, **Level 4**: Authorized Batch Normalization. Never conflate a Level 1 pass with Level 2/3 acceptance or Level 4 rewrite permission. | [docs/media-compatibility-kb.md](../media-compatibility-kb.md) |
| **Transactional Normalization** | Single authoritative physical copy per Logical Media via crash-safe journaled in-place replace; original file retained until post-output checks pass. | [ADR-0001](../adr/0001-transactional-media-normalization.md) |

---

## 3. Open Design Questions (Not Yet Frozen)

### 3.1 Playlist Groupings
- Which top-level views belong on iPhone Safari (e.g., *Favorites*, *Balanced Queue*, *Never Played (`CONFIRMED_ZERO`)*, *Unverified History (`UNKNOWN`)*, *Recently Played*, *Needs Probe / Blocked*)?
- How should **dynamic smart playlists** interact with **user-curated playlists** (if any)?
- Should `disliked` items be strictly hidden from recommendation queues, placed in a separate collapsed bucket, or surfaced only via explicit filter?
- How should items with `IDENTITY_STATUS.UNRESOLVED` (`logicalMediaKey === null`) appear when merged views cannot guarantee deduplication?
- When should a refreshed playlist snapshot replace the active `frozenQueue` (explicit user tap vs. end-of-queue vs. new session)?

### 3.2 Auto-Classification Triggers (Viewing Behavior)
- What thresholds distinguish an accidental open/probe from **`PLAYED`** (e.g., minimum sustained playback seconds, watch ratio, or non-probe session flag) so automated compatibility probes never pollute watch history?
- What signals (if any) justify **soft** auto-tagging (e.g., *Frequently Revisited*, *Long-Session Candidate*, *Quick Skip*) versus requiring **explicit user confirmation**?
- Invariant to preserve: should viewing behavior **never** auto-set `disliked`, **never** delete/hide media irreversibly, and **never** alter compatibility admission status?
- How should cooldown/hysteresis and undo work when a user changes their mind or replays a segment?
- What data stays strictly local on the LAN host vs. per-device session state?

### 3.3 Watch-History & Probe Rebind After In-Place Normalization
- In-place normalization (e.g., `hev1 -> hvc1` + `+faststart`) changes physical `size` and `mtimeMs`, producing a new `fingerprintId` even though it is the same Logical Media.
- **History / preferences rebind**: How should `PLAYED` / `CONFIRMED_ZERO` / `UNKNOWN`, `totalWatchSeconds`, favorites, and disliked survive normalization when `logicalMediaKey` is `UNRESOLVED`?
  - Candidate options to evaluate: (a) journal-backed lineage edge (`oldFingerprintId -> newFingerprintId`), (b) requiring resolved `logicalMediaKey` before rebind, (c) explicit reconciliation report for ambiguous cases.
- **Compatibility evidence rebind**: After physical bytes change, old `DeviceProbeCache` (`fingerprintId`-keyed) entries should **not** blindly carry forward without explicit post-normalization verification policy (avoid claiming Level 2/3 acceptance on a newly rewritten container).
- How are rollback/recovery cases handled if a normalization run stops in `CLEANUP_PENDING` or `RECOVERY_REQUIRED`?

### 3.4 iPhone UX: One-Tap Batch Probe & Subjective Audio/Comfort Confirmation
- **User-gesture start**: Safari requires a user gesture to avoid `AUTOPLAY_POLICY_BLOCKED`. What is the cleanest one-tap entry flow to launch a sequential batch probe (e.g., priority queue of historical evidence-incomplete + 10-bit `Main 10` representatives) with clear screen-awake / interruption guidance?
- **Resilience & legibility**: How should progress, checkpoint/resume, per-item failure category (`AUTOPLAY_POLICY_BLOCKED`, `TRANSPORT_ERROR`, `DECODE_ERROR`, `TIMEOUT`, `UNKNOWN`), and skip-on-failure status be presented on a portrait iPhone screen?
- **Subjective confirmation boundary**: Automated probes can record objective decode metrics (`videoWidth`, `videoHeight`, `rVFC`, `currentTime`, optional `sustainedPlaySec` / `seekRecovered`) but **must never fabricate subjective audio or VR comfort acceptance**.
  - Open question: should subjective confirmation (audible unmuted audio, stereo alignment, visual comfort, controller usability) live as a lightweight post-probe prompt per item, a deferred *Needs Level 2/3 Check* queue, or an in-headset/post-exit checklist?
- How do users distinguish *playable for quick preview (Level 1)* from *verified for full VR viewing (Level 2/3)* without jargon overload?

---

## 4. Suggested Next-Phase Deliverable

Before writing UI or backend migration code, resolve Section 3 in a short follow-up review covering:
1. Chosen playlist taxonomy and `frozenQueue` refresh rules.
2. Exact behavior-signal thresholds (explicitly excluding `batchProbe=1` runs).
3. Authoritative rebind contract between `journal.mjs`, watch-history ledger, and `DeviceProbeCache`.
4. Minimal iPhone wireframe/flow for one-tap batch probe + human-confirmed Level 2/3 checklist.
