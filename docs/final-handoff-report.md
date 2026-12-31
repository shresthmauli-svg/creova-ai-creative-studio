# CREOVA — Final Handoff Report (Features 1–5)

**Project:** `D:\assignment` — CREOVA (AI Creative Studio)  
**Git HEAD (baseline at documentation closeout):** `d5a6faa558a28be117eff82203d706c11aa9efa8` (branch `main`; no configured Git remotes)  
**Assignment brief status:** Requirements and later Fal model-access guidance supplied via **project owner prompt text** (exact screenshot files/titles/sections are **unavailable** in this context and are not fabricated).  
**Owner-provided revised deadline:** **December 31, 2026** (replaces original five-day wording; **unverified** against an independent authoritative notice).  
**Formal assignment compliance:** **PARTIAL / UNVERIFIED** — see §7 Requirement-to-Evidence Matrix (remote text-to-image model enforcement, external Git repository URL/accessibility, Stage 3 browser gaps, Live Mode beyond Test #12, screen-reader speech, and owner review-call readiness remain unverified).

> **Evidence notice:** This document consolidates the current implemented state of Features 1–5 and clearly separates current-source findings, test-declaration inventories, previously reported runtime results, reported browser observations, and unverified behavior. **No builds, tests, package scripts, or browser checks were rerun during this documentation closeout.**

---

## 1. Product Overview

CREOVA is an image-first conversational AI creative studio built with React 19, Vite 6, TypeScript 5, Tailwind CSS 4, Express 5, and `@fal-ai/client@1.11.0-alpha.4` (`retry: { maxRetries: 0 }`). Users submit prompts to generate images, answer interactive clarification or approval requests, switch/restore bounded thread metadata across reloads, request Mock Mode edits of existing generated images, recover safely from ambiguous submissions, and view images in responsive cards with expiry metadata, loading/failure states, and accessible inline editing controls.

**Deferred / out of scope:** Enlarged image preview/lightbox, per-card Edit draft isolation, additional lineage badges (`sourceArtifactId`/`sourceFileIndex`), backend download proxy, Live Mode image editing, user uploads, video/image-to-video, audio/3D generation, cloud asset management, durable server-side storage, and authentication.

---

## 2. Feature Summary (Features 1–5)

| Feature | Status | Implemented Behavior | Key Limitations |
|---|---|---|---|
| **Feature 1 — Agent Questions and Approvals** | Frozen; accepted with explicit limitations (`docs/phase-2-report.md`) | Interactive clarification questions & approval decisions via `POST /api/responses/:id/answer`, Layer A validation (`server/validation.ts`), `AnswerStateStore` (`server/answerStore.ts`) idempotency/cross-input locks/deferred protections, `GET /api/responses/:id` reconciliation, and `src/components/PendingInputCard.tsx`. | Live `responses.answer()` behavior unverified; single-process in-memory store. |
| **Feature 2 — Active-Thread Persistence and Reconnect** | Frozen; Phase 3 mid-stream recovery added | Versioned `localStorage` metadata (`src/lib/threadStorage.ts`, schema v1 — no prompts, payloads, snapshots, URLs, or credentials), honest prompt-not-saved placeholder, bounded `ThreadSwitcher.tsx`, mode-safe hydration & stream reconnect, `markStreamsClosedForThreadSwitch()` / `closeStreamsForThreadSwitch()` recovery on `selectThread()` and `startNewThread()`, and cross-tab sequence high-water arbitration. | Prompt text and media snapshots are not saved on device; requires server hydration after reload. |
| **Feature 3 — Image Editing in Mock Mode** | Frozen; Phase 3 edit-recovery hardening added | Single-image instruction-based editing via `POST /api/edits`, `GET /api/edits/:editId`, and `GET /api/edits/:editId/stream` (`server/editService.ts`, `server/routes/edits.ts`, `src/lib/editClientState.ts`). Preserves original `artifact.files` `fileIndex`, enforces fixed `openai/gpt-image-2/edit` ID and HTTPS/Mock-SVG URL safety (`src/lib/mediaUrl.ts`), supports bounded **Check edit status** lookup with nested snapshot/identity validation when `editId` is known, and blocks silent resubmission pre-POST for unavailable (`404`/`410`) and no-ID uncertain (`editId === null`) edits. | **Live Mode editing disabled**; unresolved edit keys are RAM-only (lost on refresh); in-memory `EditJobStore` (lost on restart; 24h terminal retention); initial `504 edit_uncertain` omits `editId`. |
| **Feature 4 — Better Progress and Error Recovery** | Frozen; Mock lifecycle/recovery complete | Payload- & mode-bound `ChatIdempotencyStore` (`server/idempotency.ts`, 500-slot shared pool, 10-min terminal retention, 5-min early-terminal buffer, in-flight coalescing, Mock eviction protection & tombstone conversion), `serverInstanceId` restart warning (`server/env.ts`), RAM-only `src/lib/chatClientState.ts`, `ChatRecoveryBanner.tsx` (**Check status**, strict fresh-health **Check retry safety** → **Retry same request**, two-step override), validated `progressCompleted`/`progressTotal`, post-stop `OperationSummary.errorMessage`, and `role="alert"`/`role="status"` banners. | RAM-only unresolved chat keys; single-process in-memory store; process-wide Mock listener retention; omitted-key requests unsafe to retry; Live provider behavior unverified. |
| **Feature 5 — Image Cards** | Frozen; accepted with explicit limitations | Responsive single-image (`max-w-lg grid-cols-1`) and multi-image (`max-w-3xl grid-cols-1 sm:grid-cols-2`) layout (`src/components/MediaCard.tsx`, `src/components/TurnItem.tsx`), wrapping footer, `Image X of Y` label when multiple images exist, distinguishable `alt` and suggested `download` filenames preserving original `fileIndex`, safe `classifyUrlExpiry()` (`Expires` / `Expired` / `Expiry unavailable` / omitted), race-safe `MediaCardImageBody` (`key={file.url}`, `key={currentAttempt}`, `applyImageLoadEvent()`), expired failures hiding reload, unknown failures offering **Try loading again** using unchanged URL, and accessible Edit-form associations (`htmlFor`/`id`, `aria-expanded`, `aria-controls`, `aria-invalid`, `aria-describedby`, `role="alert"`). | Multi-image/portrait/landscape/expiry/broken-URL browser scenarios unverified; preview lightbox, per-card Edit draft isolation, and extra lineage badges deferred; browser cache & device clock caveats apply. |
| **Phase 3 — Recovery & Accessibility Polish** | Implemented; Stage 3 limitations accepted; Stage 4 complete | `executeCheckEditStatus()` bounded lookup (`EDIT_STATUS_TIMEOUT_MS`), nested artifact/file/error/status-phase-terminal validation, key-scoped edit cleanup guards, pre-POST fail-closed guards for `unavailable` and no-ID uncertain edits, `markStreamsClosedForThreadSwitch()` recovery, `Composer` `aria-label="Image prompt"` / `role="alert"` / footer text, `ThreadSwitcher` `hydrationPausedReason` live regions, and single persistent polite `sr-only` live region (`src/lib/statusAnnouncements.ts`, `src/App.tsx`) for active-thread **Running**, **Waiting for input**, and **Completed** transitions. | Runtime screen-reader speech announcements unverified without assistive technology; browser checks noted in §4–§5 remain unverified. |

---

## 3. Architecture Summary

- **Frontend (`src/`):**
  - `src/hooks/useAgentChat.ts` — central orchestration for chat (`POST /api/chat`), answer (`POST /api/responses/:id/answer`), edit (`POST /api/edits`), hydration, SSE streams, thread-switch stream recovery (`closeStreamsForThreadSwitch`), and recovery (`executeChatSubmission`, `executeVerifyChatRetrySafety`, `executeRetryUnresolvedChat`, `executeCheckUnresolvedChatStatus`, `executeEditSubmission`, `executeCheckEditStatus`).
  - `src/lib/threadStorage.ts` — versioned `localStorage` metadata persistence (schema v1), hydration planning, `markStreamsClosedForThreadSwitch()`, mode safety, and cross-tab merge/arbitration.
  - `src/lib/chatClientState.ts` & `src/lib/editClientState.ts` — module-scoped RAM-only unresolved operation registries (zero Web Storage usage), with token-scoped status-check guards and key-scoped mutation helpers in `editClientState.ts`.
  - `src/lib/statusAnnouncements.ts` — pure active-thread announcement tracker (`advanceTurnStatusAnnouncements`, `classifyAnnounceableTurnState`, `formatTurnStatusAnnouncement`) wired to a single persistent polite `sr-only` live region in `src/App.tsx`.
  - `src/lib/mediaUrl.ts` — `getEligibleImageFiles()` (original `fileIndex` preserved before filtering) and `isSafeDisplayImageUrl()` (HTTPS or validated Mock SVG only).
  - `src/components/MediaCard.tsx`, `src/components/TurnItem.tsx`, `src/components/ChatRecoveryBanner.tsx`, `src/components/PendingInputCard.tsx`, `src/components/ThreadSwitcher.tsx`, `src/components/Composer.tsx`, `src/components/Header.tsx`, `src/components/StatusPill.tsx`.
- **Backend (`server/`):**
  - Routes (`server/index.ts`, `server/routes/chat.ts`, `server/routes/edits.ts`):
    - `GET /api/health`
    - `POST /api/chat`
    - `POST /api/responses/:id/answer`
    - `GET /api/responses/:id`
    - `GET /api/responses/:id/stream`
    - `POST /api/edits`
    - `GET /api/edits/:editId`
    - `GET /api/edits/:editId/stream`
  - `server/env.ts` (boot UUID `serverInstanceId`, `MOCK_AGENT` / `FAL_KEY` handling), `server/agentClient.ts` (`@fal-ai/client@1.11.0-alpha.4`, `retry: { maxRetries: 0 }`), `server/idempotency.ts` (`ChatIdempotencyStore` + legacy `AcceptedIdempotencyStore`), `server/answerStore.ts`, `server/editService.ts`, `server/mockAgent.ts` (fixtures, terminal/eviction listeners & lock checkers), `server/snapshot.ts` (normalized snapshots + validated progress pair), `server/errors.ts`, `server/validation.ts`.

---

## 4. Verification Record

### Current-Source Test Inventory (verified statically; NOT rerun in this task)
- `scripts/verify-frontend.mts`: **`91`** `test(...)`/`testAsync(...)` declarations + **`1`** inline manual `passed += 1` (`F2: bounded hydration queue...`) = **`92` total frontend tests** (including `F5 [74]`–`[77]`, `F3P [78]`–`[90]`, and `S4 [91]`–`[92]`).
- `scripts/verify-feature1.mjs`: **`28`** `await test(...)` + **`5`** `await testF3(...)` + **`7`** `await testF4(...)` + **`2`** `await testF3P(...)` = **`42` total backend tests**.
- `scripts/verify.mjs`: **`7`** verification groups (`[1/7]`–`[7/7]`), including `scripts/security-scan.mjs` storage confinement and bundle credential scan.

### Previously Reported Isolated Run Results (Mock Mode, `FAL_KEY` unset, nonexistent `DOTENV_CONFIG_PATH`)
- **Stage 4 report (`CREOVA Phase 3 — Stage 4 Focused Accessibility Polish`):**
  - `npm.cmd run typecheck` — **reported PASS** (`EXIT=0`).
  - `.\node_modules\.bin\tsx.cmd scripts/verify-frontend.mts` — **reported PASS** (`ALL 92 FRONTEND TESTS PASSED`, `EXIT=0`).
  - `npm.cmd run verify` — **reported PASS** (`[1/7]`–`[7/7]`, `ALL REPRODUCIBLE ZERO-CREDIT CHECKS PASSED`, `EXIT=0`).
- **Earlier Phase 3 Targeted Recovery Remediation report *(NOT Stage 4)*:**
  - `npm.cmd run build:server` — **reported PASS** (`EXIT=0`).
  - `node scripts/verify-feature1.mjs` — **reported PASS** (`ALL 42 BACKEND TESTS PASSED (28 Feature 1 + 5 Feature 3 + 7 Feature 4 + 2 Phase 3)`, `EXIT=0`).

### Reported Browser Observations (isolated Mock Mode)
- **Feature 5 (`http://127.0.0.1:4195`, stopped after check):**
  - Desktop (~1280×800): single Mock SVG card rendered (`510.4 × 460px`), `alt` included original `(file 0)`, `loading="lazy"`, `referrerPolicy="no-referrer"`, `Loading` badge cleared after load, `Save` link carried `download="creova-…-0"`, `target="_blank"`, `rel="noreferrer"` (not clicked), `Edit` enabled (`aria-expanded="false"`).
  - Inline Edit flow: `aria-expanded="true"`, `aria-controls` matched `<form id>`, `<label htmlFor>` matched `<input id>`, empty submit showed `role="alert"` error with `aria-invalid="true"` & matching `aria-describedby`, pressing `Enter` created and completed the edited Mock fixture card.
  - Mobile (~375×812): no visible horizontal overflow (`html`/`body`/`header`/`main` bounding boxes `375.2px`), footer (`Output`, `Mock fixture`, `Edit`, `Save`) remained visible and clickable.
- **Phase 3 Stage 3 & Recovery Recheck (`http://127.0.0.1:4173`, stopped after check):**
  - Clarification, approval/rejection, image generation, single/chained Mock edits (`POST /api/edits`, zero `POST /api/chat` for edits), thread persistence/reload (`Prompt text wasn’t saved on this device.`), and responsive layout (`1280×800`, `390×844`, `0` overflow) passed with `0` console errors.
  - Both `selectThread()` and `startNewThread()` mid-stream thread switches resumed SSE (`200`) on return and completed with `0` duplicate `POST /api/chat`.
  - Built-in `[edit-ambiguous]` (`504 edit_uncertain`, no `editId`) displayed the amber `role="status"` notice with zero **Check edit status** button and blocked a second identical click before `POST` (`1` total `POST /api/edits`); `[edit-fail]` completed cleanly as a `Failed` edit turn with zero auto-resubmit while keeping the `[edit-ambiguous]` notice intact.
  - Keyboard Tab order, visible focus outlines, and `<textarea aria-label="Image prompt">` were observed.

### Unverified Behavior
- SVG download completion (agent browser blocked `image/svg+xml` download with `DOWNLOAD_BLOCKED`).
- Mixed-file artifact selection (no built-in Mock Mode fixture with non-image + image files).
- Expired-image URL presentation (no built-in Mock Mode expired `urlExpiresAt` fixture).
- Offline/reconnect recovery (browser sandbox lacks offline/network-throttling controls).
- Edit status responses including `404` and `410`, and lost-POST edit recovery in a browser (covered by source & previously reported automated tests only).
- Live Mode workflows for Features 1–5 beyond the historical Phase 1 backend/API smoke test (Test #12).
- Runtime screen-reader announcements (Stage 4 live region added; assistive-technology speech output not tested).

---

## 5. Known Limitations (Accepted Prototype Limitations)

1. Unresolved chat and edit operation state is held in RAM only (`chatClientState.ts`, `editClientState.ts`) and is lost on page refresh; refresh recovery is unsupported.
2. Server idempotency and job state (`ChatIdempotencyStore`, `AnswerStateStore`, `EditJobStore`, Mock sessions) are single-process in-memory and clear on restart; `serverInstanceId` is warning-only.
3. Keyless (`idempotencyKey` omitted) `POST /api/chat` requests remain unsafe to retry after an ambiguous outcome.
4. Unobserved Live `accepted_active` chat records stay protected indefinitely and may cause `503 capacity_exceeded` when the 500-slot pool fills.
5. `createChatRouter()` registers process-wide Mock listeners and lock checkers without unregistering them on disposal (acceptable for single-router server; noted for repeated router creation/disposal).
6. Live Mode image editing (`POST /api/edits`) is disabled.
7. Live `fal.ai` provider behavior beyond historical Phase 1 Test #12 remains unverified.
8. Manual browser verification remains incomplete for SVG download completion, mixed-file artifact selection, expired-image URL presentation, offline/reconnect recovery, edit status responses including 404 and 410, and lost-POST edit recovery. These checks remain unverified.
9. Browser HTTP caching may affect **Try loading again** attempts; React remounting does not guarantee a fresh network request.
10. Client device clock accuracy affects `Expires`/`Expired` metadata indications (informational only; does not alter Save/Edit eligibility or discard already-loaded images).
11. Enlarged previews, per-card Edit draft isolation, additional lineage badges, authentication, uploads, video, and cloud asset management remain deferred.
12. No authentication is implemented; prototype rate limits and body/prompt caps are not sufficient for public exposure of a live `FAL_KEY`.

---

## 6. Backup Evidence

Feature 5 backups under `D:\CREOVA-backups` (manifest headers inspected read-only during review; individual non-git manifest entries beyond header were not re-hashed):

- **Pre-Feature 5:** `D:\CREOVA-backups\CREOVA-pre-feature5-20261229T105400Z`
  - `NON_GIT_VERIFIED_FILES=10186`, `NON_GIT_VERIFIED_BYTES=163151698`
  - `GIT_UNVERIFIED_RECORDS=66`, `GIT_UNVERIFIED_BYTES=130882`
  - `SKIPPED_SECRET=2`, `SKIPPED_REPARSE=0`, `SKIPPED_UNREADABLE=0`, `MISMATCHES=0`, `MISSING=0`, `EXTRA=0`
- **Post-Feature 5:** `D:\CREOVA-backups\CREOVA-post-feature5-20261229T105934Z`
  - `NON_GIT_VERIFIED_FILES=10186`, `NON_GIT_VERIFIED_BYTES=163178444`
  - `GIT_UNVERIFIED_RECORDS=66`, `GIT_UNVERIFIED_BYTES=130882`
  - `SKIPPED_SECRET=2`, `SKIPPED_REPARSE=0`, `SKIPPED_UNREADABLE=0`, `MISMATCHES=0`, `MISSING=0`, `EXTRA=0`
- **Pre-docs-closeout backup:** `D:\CREOVA-backups\CREOVA-pre-docs-closeout-20261229T113434Z` (verified: `NON_GIT_VERIFIED_FILES=10186`, `NON_GIT_VERIFIED_BYTES=163178444`, `GIT_UNVERIFIED_RECORDS=66`, `GIT_UNVERIFIED_BYTES=130882`, `SKIPPED_SECRET=2`, `SKIPPED_REPARSE=0`, `SKIPPED_UNREADABLE=0`, `MISMATCHES=0`, `MISSING=0`, `EXTRA=0`).
- **Stage 4 Accessibility Polish backups:**
  - Pre-edit: `D:\CREOVA-backups\CREOVA-pre-stage4-a11y-20261230T104954Z` (`INCLUDED_NON_GIT=71`, `EXCLUDED_SECRET=2`, `GIT_COPIED=66`, `MISMATCHES=0`, `MISSING=0`, `EXTRA=0`, `UNREADABLE=0`, `BACKUP_VERIFIED=True`).
  - Post-edit: `D:\CREOVA-backups\CREOVA-post-stage4-a11y-20261230T105105Z` (`INCLUDED_NON_GIT=72`, `EXCLUDED_SECRET=2`, `GIT_COPIED=66`, `MISMATCHES=0`, `MISSING=0`, `EXTRA=0`, `UNREADABLE=0`, `BACKUP_VERIFIED=True`).

**Explicit `.git` caveat:** Across all backups, `.git/*` files were copied opaquely without inspecting, printing, parsing, or hashing; backups are **not** content-verified across `.git`, and no claim is made that `.git` is free of sensitive historical data or configuration.

---

## 7. Assignment Handoff & Historical References

### Setup & Future Verification
See [README.md](../README.md) for install, `.env` configuration (`MOCK_AGENT=true` for zero-credit usage), dev/prod startup, and isolated Mock Mode verification command ordering:
1. `npm.cmd run typecheck`
2. `npm.cmd run build:server`
3. `.\node_modules\.bin\tsx.cmd scripts/verify-frontend.mts`
4. `node scripts/verify-feature1.mjs`
5. `npm.cmd run verify`

Run each command in a fresh child process with `MOCK_AGENT=true`, `FAL_KEY` unset, `DOTENV_CONFIG_OVERRIDE` unset, and `DOTENV_CONFIG_PATH` set to a verified nonexistent temporary path. Do not run Live Mode without an authorized key and spend cap.

### Assignment Compliance — Requirement-to-Evidence Matrix

*Source note:* Original assignment screenshots are **unavailable** in this context; rows below cite the requirement categories supplied in the project owner's prompt text. Exact screenshot titles, sections, and wording are marked **Unavailable (prompt text used)** and are not fabricated.

**Evidence labels:** `Verified from current source` · `Supported by existing test assertions` · `Previously reported as passing` · `Reported browser observation` · `Unverified or unavailable`.

| Requirement Category | Screenshot Ref | Status | Evidence & File Citations | Missing Evidence / Remaining Action |
|---|---|---|---|---|
| **Working conversational AI creative app using JS/TS & fal Agent SDK** | Unavailable (prompt text used) | **MET** *(Mock verified; Live partial)* | **Verified from current source:** React 19, Vite 6, TypeScript 5, Express 5, `@fal-ai/client@1.11.0-alpha.4` pinned (`package.json:22-30`; `server/agentClient.ts:1-29`; `server/routes/chat.ts:587-596`). **Previously reported as passing:** Historical Phase 1 Live backend smoke test Test #12 (`docs/phase-1-report.md:4-5, 24`). | Live Mode UI/end-to-end flows for Features 1–5 beyond Test #12 remain **Unverified or unavailable**. |
| **Useful, prioritized user journey with end-to-end behavior & graceful failures** | Unavailable (prompt text used) | **PARTIAL** | **Verified from current source:** Features 1–5 + Phase 3 recovery/a11y (`src/hooks/useAgentChat.ts`, `src/components/PendingInputCard.tsx`, `MediaCard.tsx`, `TurnItem.tsx`, `ChatRecoveryBanner.tsx`, `ThreadSwitcher.tsx`). **Supported by existing test assertions:** `92` FE + `42` BE declarations + `7` verify groups. **Previously reported as passing:** Stage 4 (`typecheck`, `92` FE, `verify`) and earlier Phase 3 remediation (`build:server`, `42` BE). **Reported browser observation:** Mock Mode journeys & mid-stream switch recovery (§4). | **Unverified or unavailable:** Stage 3 browser gaps listed in §5 bullet 8, runtime screen-reader announcements, and Live Mode editing (disabled). |
| **Clear Version 1 (image-only) and Version 2 choices, trade-offs & lessons** | Unavailable (prompt text used) | **MET** | **Verified from current source:** Clearly labeled **Version 1 (Implemented — Image-only)** and **Version 2** with short user benefits near the top of both [README.md](../README.md) and [docs/assignment-writeup.md](assignment-writeup.md). | Owner should review drafted trade-offs and lessons before submission. |
| **README setup, environment variable names & run instructions** | Unavailable (prompt text used) | **MET** | **Verified from current source:** Install, `FAL_KEY` / `MOCK_AGENT` / `PORT`, Mock/Live startup, build/typecheck/verify commands in [README.md](../README.md). | None for documentation; local `.env` contents are intentionally never read. |
| **Required one-page write-up** (user problem, V1 selection/reasons, V2 items, lessons) | Unavailable (prompt text used) | **MET** *(pending owner review)* | **Verified from current source:** Created [docs/assignment-writeup.md](assignment-writeup.md) (~1 rendered page) with V1/V2 near top, user problem, prioritization, deferrals, trade-offs, and evidence-backed lessons. | Owner review and confirmation of wording before submission. |
| **Ability to explain all code (incl. AI-generated) during review call** | Unavailable (prompt text used) | **UNVERIFIED** | **Unverified or unavailable:** Cannot be verified from repository files. Checklist provided below for owner prep. | Owner must review code and prepare to walk through architecture live. |
| **Git repository deliverable** (demo video & live link optional) | Unavailable (prompt text used) | **PARTIAL** | **Verified from current source:** Local Git repo exists (`IS_INSIDE_WORK_TREE=true`, branch `main`, HEAD `d5a6faa558a28be117eff82203d706c11aa9efa8`). | **Unverified or unavailable:** Zero configured Git remotes locally; no published/accessible repository URL verified; working tree contains uncommitted changes (`43` sanitized entries). Demo video and live link are optional and unverified. |
| **Image-only V1 (no video models)** | Unavailable (prompt text used) | **MET** | **Verified from current source:** No video generation endpoints, UI controls, or video model IDs exist in V1 (`shared/types.ts:26` is a snapshot union type only). | None. |
| **Image editing model restriction** (`google/nano-banana-2.1/edit`, `openai/gpt-image-2/edit`) | Unavailable (prompt text used) | **MET** *(Mock only; Live disabled)* | **Verified from current source:** `EDIT_MODEL_ID = "openai/gpt-image-2/edit"` (`shared/types.ts:97`), enforced at `server/editService.ts:723` and `server/routes/edits.ts:267, 380`. Live editing disabled (`server/env.ts:30`, `liveEditEnabled: false`). | Live editing remains disabled; no Live edit call performed. |
| **Text-to-image model restriction** (`fal-ai/flux/schnell`, `fal-ai/flux/dev`, `google/nano-banana-2.1`, `openai/gpt-image-2`) | Unavailable (prompt text used) | **UNVERIFIED** | **Verified from current source:** `server/routes/chat.ts:587-596` calls `agent.responses.create()` without passing an explicit model allowlist; `src/components/Header.tsx:47` (`Model: Auto`) is static text. **Previously reported as passing:** Historical Phase 1 Test #12 observed `google/nano-banana-2.1` on one run (`docs/phase-1-report.md:5, 24`). | **Unverified or unavailable:** Remote Agent model selection cannot be verified locally. Needs non-secret fal dashboard/policy confirmation or authorized run logs confirming only the four permitted models are allowed. |
| **No API key exposure / no live calls during closeout** | Unavailable (prompt text used) | **MET** | **Verified from current source:** `.env` never read or printed; zero live `fal.ai` calls made during documentation closeout. Previously reported `verify` includes `scripts/security-scan.mjs`. | Keep `.env` untracked and never expose a live `FAL_KEY` publicly. |

### Model Restriction Evidence Summary
- **Permitted editing models:** `google/nano-banana-2.1/edit`, `openai/gpt-image-2/edit`. Current code fixes `EDIT_MODEL_ID = "openai/gpt-image-2/edit"` (`shared/types.ts:97`; `server/editService.ts:723`; `server/routes/edits.ts:267, 380`) with **Live Mode editing disabled** (`server/env.ts:30`).
- **Permitted text-to-image models:** `fal-ai/flux/schnell`, `fal-ai/flux/dev`, `google/nano-banana-2.1`, `openai/gpt-image-2`. `server/routes/chat.ts:587-596` does not specify a model override, and `Header.tsx:47` `Model: Auto` is purely informational. One historical smoke test observed `google/nano-banana-2.1`, which does not prove remote restriction across all prompts. Status: **UNVERIFIED** pending non-secret remote config evidence.
- **Video models:** Not used in Version 1.

### Submission Readiness & Review-Call Checklist
- **Local Git repository:** Present (`main`, HEAD `d5a6faa558a28be117eff82203d706c11aa9efa8`). **Configured remote names:** *(none)*. **External URL accessibility:** **UNVERIFIED** (no public, non-secret URL provided; raw remote URLs never printed).
- **Required deliverables:** (1) Published/accessible Git repository (owner must commit/push and verify access externally), (2) README (ready), (3) One-page write-up `docs/assignment-writeup.md` (drafted for owner review).
- **Optional deliverables:** Demo video (**not verified**), live deployed link (**not verified**).
- **Owner-provided revised deadline:** **December 31, 2026** (**unverified** against an independent authoritative notice). External submission has **not** been sent.
- **Review-call explanation checklist (owner readiness UNVERIFIED):**
  1. `server/agentClient.ts` & `server/env.ts` — SDK pin (`1.11.0-alpha.4`), `retry: { maxRetries: 0 }`, explicit `MOCK_AGENT`, `serverInstanceId`, `liveEditEnabled: false`.
  2. `server/routes/chat.ts` & `server/idempotency.ts` — `202` → SSE flow, payload-/mode-bound idempotency, 500-slot pool, tombstones, Mock eviction hooks.
  3. `server/answerStore.ts` & `server/validation.ts` — clarification/approval validation, locks, deferred cross-input protection.
  4. `server/editService.ts` & `server/routes/edits.ts` — fixed `openai/gpt-image-2/edit`, original `fileIndex` check, expiry check, Mock-only edit lifecycle.
  5. `src/lib/threadStorage.ts`, `src/lib/chatClientState.ts`, `src/lib/editClientState.ts` — metadata-only `localStorage`, high-water sequence arbitration, RAM-only recovery gates.
  6. `src/hooks/useAgentChat.ts` — orchestration, stream reconnect, `closeStreamsForThreadSwitch()`, `executeCheckEditStatus()`, fail-closed guards.
  7. `src/components/MediaCard.tsx`, `TurnItem.tsx`, `ChatRecoveryBanner.tsx`, `src/lib/statusAnnouncements.ts` — image card states, accessibility, and recovery UI.

### Preserved Historical & Current Documents
- [One-Page Assignment Write-Up](assignment-writeup.md)
- [Phase 1 Report](phase-1-report.md)
- [Phase 2 Report](phase-2-report.md)
- [Technical Audit](technical-audit.md)
- [Feature 2 Architecture Inspection](feature-2-architecture-inspection.md)
- [Feature 3 Architecture Inspection](feature-3-architecture-inspection.md)
- Feature 2 historical summaries: `creova-feature-2-closeout-evidence.md`, `feature-2-doc-only-closeout-cleanup-summary.md`, `feature-2-metadata-cooldown-closeout-conclusion.md`, `feature-2-targeted-closeout-conclusion.md`, `feature-2-targeted-fixes-summary.md`
