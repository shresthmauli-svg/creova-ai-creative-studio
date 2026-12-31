# CREOVA — AI Creative Studio

A conversational AI creative workspace built with React, Vite, TypeScript, Tailwind CSS, Express, and the official **fal Agent SDK** (`@fal-ai/client@1.11.0-alpha.4`).

> **Current status:** **Version 1 (image-only) is implemented** (Tier 1 + Features 1–5 + Phase 3 recovery and accessibility polish) with explicit prototype limitations (see [Final Handoff Report](docs/final-handoff-report.md) and [One-Page Assignment Write-Up](docs/assignment-writeup.md)). Historical Phase 1 Live smoke test (Test #12, backend/API only) **passed** on `2026-12-24T09:06:15.722Z` (`POST /api/chat` → `202` → SSE `completed` → `HEAD 200` on PNG artifact, observing `google/nano-banana-2.1`; see [Phase 1 Report](docs/phase-1-report.md)). Whether a local `FAL_KEY` is currently configured is **not verified** here (`.env` is never read). Features 1–5 are verified in **Mock Mode**; **Live Mode image editing is disabled**, remote text-to-image model allowlist enforcement is **unverified** locally, and Live provider behavior beyond historical Phase 1 Test #12 remains **unverified**. **No builds, tests, or browser checks were rerun during documentation closeout.**

---

## Product Scope

### Version 1 (Implemented — Image-only)
Video generation is **not** required or implemented for Version 1.
- **Tier 1 Baseline:** Conversational image-first workspace opening directly into the studio (no marketing landing page), static `Model: Auto` label (`src/components/Header.tsx`), composer-populating prompt chips (never auto-submit), server-side fal Agent SDK integration (`@fal-ai/client@1.11.0-alpha.4`, `retry: { maxRetries: 0 }`), `POST /api/chat` (`202 Accepted`) → SSE streaming, multi-turn state keyed by `responseId`, explicit `MOCK_AGENT=true` mode (never silent fallback), missing-key HTTP `503`, body/prompt caps, and rate limiting.
- **Feature 1 — Agent Questions and Approvals:** Interactive `waiting_for_input` clarification questions and approval decisions via `POST /api/responses/:id/answer`, payload validation, `AnswerStateStore` idempotency/cross-input lock/deferred-protection handling, reconciliation via `GET /api/responses/:id`, and `PendingInputCard.tsx`. *(Accepted with explicit limitations; see [Phase 2 Report](docs/phase-2-report.md).)*
- **Feature 2 — Active-Thread Persistence and Reconnect:** Versioned `localStorage` metadata persistence (`src/lib/threadStorage.ts`, schema v1, no prompts/answer payloads/URLs/snapshots/credentials persisted), honest prompt-not-saved placeholder, bounded multi-thread switcher (`ThreadSwitcher.tsx`), mode-safe hydration & stream reconnect, mid-stream `selectThread()`/`startNewThread()` recovery (`markStreamsClosedForThreadSwitch`), cross-tab sequence high-water arbitration, and storage warnings.
- **Feature 3 — Image Editing in Mock Mode:** Instruction-based single-image editing of an existing conversation image via `POST /api/edits`, `GET /api/edits/:editId`, and `GET /api/edits/:editId/stream` (`server/editService.ts`, `server/routes/edits.ts`, `src/lib/editClientState.ts`). Preserves original `artifact.files` `fileIndex` across non-image filtering, enforces fixed `openai/gpt-image-2/edit` model ID and HTTPS/Mock-SVG URL safety (`src/lib/mediaUrl.ts`), provides bounded **Check edit status** lookup with nested snapshot and identity validation when an `editId` is known, blocks silent resubmission before `POST` for unavailable (`404`/`410`) and no-ID uncertain (`editId === null`) edits during the active page session, and keeps **Live Mode editing disabled**.
- **Feature 4 — Better Progress and Error Recovery:** Payload- and mode-bound `ChatIdempotencyStore` (`server/idempotency.ts`, shared 500-slot pool, 10-min terminal retention, 5-min early-terminal buffer, in-flight coalescing, Mock eviction protection & terminal tombstone conversion), per-boot `serverInstanceId` restart warning (`GET /api/health` and `POST /api/chat` `202`), RAM-only client recovery registry (`src/lib/chatClientState.ts`), `ChatRecoveryBanner.tsx` (status lookup for known IDs, strict fresh-health gate before offering **Retry same request**, explicit two-step override with new key), validated `progressCompleted`/`progressTotal` display, post-stop operation error rendering, and `role="alert"`/`role="status"` banners.
- **Feature 5 — Image Cards:** Responsive single-image (`max-w-lg grid-cols-1`) and multi-image (`max-w-3xl grid-cols-1 sm:grid-cols-2`) card layout (`MediaCard.tsx`, `TurnItem.tsx`), wrapping footer, `Image X of Y` label when multiple images exist, distinguishable `alt` text and suggested `download` filenames preserving original `fileIndex`, validated `urlExpiresAt` display (`Expires` / `Expired` / `Expiry unavailable`, never `Invalid Date`), per-card loading & race-safe failure/URL-change state machine, best-effort **Try loading again** using the unchanged URL (hidden when metadata indicates expiry), and linked Edit-form accessibility (`htmlFor`/`id`, `aria-expanded`, `aria-controls`, `aria-invalid`, `aria-describedby`, `role="alert"`). *(Accepted with explicit limitations; see [Final Handoff Report](docs/final-handoff-report.md).)*
- **Phase 3 Recovery & Accessibility Polish:** Explicit `aria-label="Image prompt"` on the composer `<textarea>`, `role="alert"` on composer submit errors, `role="status" aria-live="polite"` on thread-hydration pause notices, updated footer text (`CREOVA · Image studio prototype`), and a single persistent polite `sr-only` live region (`src/lib/statusAnnouncements.ts`, mounted in `src/App.tsx`) announcing active-thread transitions into **Running**, **Waiting for input**, and **Completed** (screen-reader speech output remains unverified).

### Version 2 — Prioritized Future Work (Not Implemented)
1. **Full durable conversation history (list, reopen, start new threads):** Lets users organize multiple creative projects and return to earlier ideas with prompts and outputs intact *(Version 1 stores bounded metadata only without saved prompts or media snapshots)*.
2. **Advanced asset management (persistent cloud storage + gallery):** Saves generated images outside expiring CDN URLs so users do not lose finished creative assets.
3. **User login and authentication:** Enables private workspaces, per-user rate/spend limits, and safe multi-user public deployment.
4. **Video uploads:** Unlocks video editing, restyling, and extension workflows for users starting from existing footage.
5. **URL attachments:** Lets users paste a product page or reference link directly instead of manually downloading and re-uploading source images.
6. **Saved reusable creative skills:** Helps repeat creators maintain consistent brand style, camera language, and campaign guidelines across generations.
7. **OpenUI approval forms:** Replaces plain-text confirmation prompts with rich visual step editors and parameter pickers for faster review.
8. **Advanced model selection for image and video:** Gives power users manual control over quality, speed, and cost trade-offs when Auto routing is not enough.
9. **Audio generation:** Adds voiceovers, music, and sound effects so users can produce complete multimedia scenes in one workspace.
10. **3D generation:** Expands the studio to product mockups and interactive 3D scenes for specialized design workflows.

*Additional deferred V1 polish / out-of-scope items (not implemented):* Live Mode image editing, user image uploads, video generation/image-to-video, enlarged image preview/lightbox, per-card Edit draft isolation, additional lineage badges (`sourceArtifactId`/`sourceFileIndex`), backend download proxy, and durable server-side persistence.

---

## Architecture Overview

```text
React + Vite + TypeScript (port 5173, proxies /api -> 3001 in dev)
  ├── src/hooks/useAgentChat.ts      -> chat, answer, edit, hydration, SSE, thread-switch & recovery orchestration
  ├── src/lib/threadStorage.ts       -> versioned localStorage metadata (schema v1, no prompts/URLs) & resume planning
  ├── src/lib/chatClientState.ts     -> RAM-only unresolved chat registry + strict fresh-health retry gate
  ├── src/lib/editClientState.ts     -> RAM-only unresolved edit idempotency key & check-guard registry
  ├── src/lib/statusAnnouncements.ts -> active-thread polite live-region state machine (Running/Waiting/Completed)
  ├── src/lib/mediaUrl.ts            -> HTTPS/Mock-SVG URL safety + original fileIndex image extraction
  ├── src/components/MediaCard.tsx   -> responsive cards, expiry status, race-safe load/reload state
  ├── src/components/TurnItem.tsx    -> turn rendering, progress bars, inline Edit form & a11y
  ├── src/components/ChatRecoveryBanner.tsx -> Check status, Check retry safety, Retry & override UI
  ├── src/components/PendingInputCard.tsx   -> clarification questions & approval controls
  └── src/components/ThreadSwitcher.tsx     -> thread selector, new thread & clear-local confirmation

Express + TypeScript (port 3001; serves dist/ in production)
  ├── GET  /api/health                -> { ok: true, mode, falKeyConfigured, serverInstanceId, ... }
  ├── POST /api/chat                  -> 202 { responseId, conversationId, mode, deduplicated, replayed?, serverInstanceId }
  ├── POST /api/responses/:id/answer  -> interactive clarification/approval submission
  ├── GET  /api/responses/:id         -> authoritative response snapshot (Cache-Control: no-store)
  ├── GET  /api/responses/:id/stream  -> SSE full-snapshot streaming (snapshot / done / error_event)
  ├── POST /api/edits                 -> Mock-only image editing (Live Mode disabled)
  ├── GET  /api/edits/:editId         -> edit job snapshot retrieval
  ├── GET  /api/edits/:editId/stream  -> edit job SSE streaming
  ├── server/agentClient.ts           -> createFalClient({ credentials, retry: { maxRetries: 0 } }).agent
  ├── server/idempotency.ts           -> ChatIdempotencyStore (v1 hash, 500-slot pool, tombstones) + legacy store
  ├── server/answerStore.ts           -> AnswerStateStore (locks, tombstones, deferred cross-input protection)
  ├── server/editService.ts           -> edit validation, EditJobStore & source expiry/index verification
  └── server/mockAgent.ts             -> Mock fixtures, lifecycle listeners & eviction protection
```

**Important SDK pin:** `@fal-ai/client` is pinned to **`1.11.0-alpha.4`**. At audit/implementation time, the npm `alpha` tag (`1.11.0-alpha.6`) did **not** include `src/agent/` or `FalClient.agent`.

---

## Tech Stack
- **Frontend:** React 19, Vite 6, TypeScript 5, Tailwind CSS 4, `lucide-react`
- **Backend:** Node.js (`>=22.22.0` recommended by Agent SDK docs; tested on `v24.15.0`), Express 5, `express-rate-limit`, `dotenv`
- **AI SDK:** `@fal-ai/client@1.11.0-alpha.4` (`createFalClient().agent`)

---

## Setup & Local Development

### 1. Install dependencies
```bash
npm install
```
*(On Windows PowerShell, if script execution policy blocks `npm`, use `npm.cmd`.)*

### 2. Configure environment
Copy `.env.example` to `.env`:
```bash
cp .env.example .env
```

Environment variables (server-side only — **never commit `.env`**):

| Variable | Default | Description |
|---|---|---|
| `FAL_KEY` | *(empty)* | fal API key with the **`AGENT`** permission preset. Required for live mode. |
| `MOCK_AGENT` | `false` | Set to `true` to enable explicit mock mode (2 static fixtures, zero fal credits). |
| `PORT` | `3001` | Express server port. |

### 3. Run in Mock Mode (no credits required)
Set `MOCK_AGENT=true` in `.env` (or pass inline), then run:
```bash
npm run dev
```
Open `http://localhost:5173`. Mock responses are clearly labeled **`Mock fixture`** and never claim to be real fal output. Including `"ambiguous"` or `"clarify"` in a prompt triggers the `waiting_for_input` fixture.

### 4. Run in Live Mode
1. Create a fal API key with the **`AGENT`** permission preset in your fal dashboard.
2. Put it in `.env` as `FAL_KEY=your_key_here` with `MOCK_AGENT=false`.
3. Run:
   ```bash
   npm run dev
   ```
If `FAL_KEY` is missing in live mode, the server stays up, `/api/health` reports `falKeyConfigured: false`, and `POST /api/chat` returns HTTP `503`. It never silently falls back to mock mode. **Live Mode image editing (`POST /api/edits`) is currently disabled**, and only the historical Phase 1 backend/API smoke test (Test #12) has been verified live against `fal.ai`.

### 5. Build, Type-Check, Verify & Production Start
```bash
npm run typecheck   # checks frontend (tsconfig.json) and backend (tsconfig.server.json)
npm run build       # builds dist/ and dist-server/
npm run verify      # runs 7-group zero-credit checks (rebuilds dist/ & dist-server/)
npm start           # serves API + static dist/ from Express on PORT
```

**Isolated zero-credit verification sequence (future verification instructions — run in order):**
Run each command in a fresh child process with `MOCK_AGENT=true`, `FAL_KEY` unset, `DOTENV_CONFIG_OVERRIDE` unset, and `DOTENV_CONFIG_PATH` pointing to a verified nonexistent temporary path (leaving your parent shell environment unchanged and making zero live `fal.ai` calls):

1. `npm.cmd run typecheck` — frontend + backend TypeScript checks.
2. `npm.cmd run build:server` — compiles `dist-server/` *(required before step 4)*.
3. `.\node_modules\.bin\tsx.cmd scripts/verify-frontend.mts` — frontend helper, state-machine, and SSR suite (`91` `test`/`testAsync` declarations + `1` inline manual test = `92` tests in the current script).
4. `node scripts/verify-feature1.mjs` — combined backend suite (`28` Feature 1 + `5` Feature 3 + `7` Feature 4 + `2` Phase 3 = `42` tests in the current script).
5. `npm.cmd run verify` — 7-group suite (`[1/7]`–`[7/7]`, including storage confinement and bundle security scan).

*Reported prior run results (not rerun during documentation closeout):* `typecheck`, `92` frontend tests, and `verify` (`[1/7]`–`[7/7]`) were reported passing (`EXIT=0`) in the **Stage 4** report; `build:server` and `42` backend tests were reported passing (`EXIT=0`) in the earlier **Phase 3 Targeted Recovery Remediation** report (not Stage 4). See [Final Handoff Report](docs/final-handoff-report.md) for evidence boundaries and caveats.

---

## Known Limitations
- **RAM-only unresolved client operations:** Unresolved chat (`src/lib/chatClientState.ts`) and edit (`src/lib/editClientState.ts`) keys/metadata are lost on page refresh; refresh recovery is unsupported.
- **Single-process in-memory server state:** `ChatIdempotencyStore`, `AnswerStateStore`, `EditJobStore`, and Mock sessions clear on server restart. `serverInstanceId` is warning-only, not durable recovery.
- **Keyless chat requests:** Omitted-key `POST /api/chat` requests remain unsafe to retry after an ambiguous outcome (the server generates a UUID the caller never receives).
- **Unobserved Live active records:** Live `accepted_active` entries stay protected indefinitely and can cause `503 capacity_exceeded` if the 500-slot pool fills.
- **Mock listener lifecycle:** `createChatRouter()` registers process-wide Mock listeners/lock checkers without unregistering them on disposal (acceptable for single-router server; noted for repeated router creation/disposal).
- **Live Mode boundaries:** Live image editing is disabled; remote enforcement of the permitted text-to-image model allowlist cannot be verified locally; Live provider behavior beyond the historical Phase 1 Test #12 backend smoke test remains unverified.
- **Incomplete manual browser verification:** SVG download completion, mixed-file artifact selection, expired-image URL presentation, offline/reconnect recovery, edit status responses including `404` and `410`, and lost-POST edit recovery remain unverified in a browser. Runtime screen-reader announcements also remain unverified. Browser HTTP caching may affect reload attempts, and device clock accuracy affects `Expired`/`Expires` indications.
- **Deferred items:** Enlarged image preview/lightbox, per-card Edit draft isolation, additional lineage badges, authentication, uploads, video, and cloud asset management.
- **No authentication:** Rate limiting, body caps (`256kb`), and prompt length limits (`2000 chars`) are prototype safeguards only. Do not expose a live `FAL_KEY` publicly without access control and spend caps.

---

## Documentation
- [One-Page Assignment Write-Up](docs/assignment-writeup.md)
- [Final Handoff Report](docs/final-handoff-report.md)
- [Phase 1 Implementation & Verification Report (historical)](docs/phase-1-report.md)
- [Phase 2 Report — Feature 1 & Feature 2 History (historical)](docs/phase-2-report.md)
- [Technical Audit (historical)](docs/technical-audit.md)
- [Feature 2 Architecture Inspection (historical)](docs/feature-2-architecture-inspection.md)
- [Feature 3 Architecture Inspection (historical)](docs/feature-3-architecture-inspection.md)
