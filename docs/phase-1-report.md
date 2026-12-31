# CREOVA — Phase 1 (Tier 1) Report

> **Status:** Phase 1 Tier 1 verification and closure pass **COMPLETE — ALL GATES PASSED** (zero-credit checks, both browser modes, credential audit, AND single live backend fal Agent SDK smoke test).
> **Live generation (Test #12):** **`PASS`** (`2026-12-24T09:06:15.722Z` — `POST /api/chat` returned `202` in `1194 ms`, SSE streamed to `completed`/`finished`, real `image/png` artifact verified via `HEAD 200`, `1,074,014` bytes). Earlier 403 attempts are preserved in §9 as historical proof of live error mapping.
> **Cost & scope confirmation:** **Exactly 1 live generation request succeeded (`retry: { maxRetries: 0 }`, zero retries/resubmissions). One paid image generation ran (`google/nano-banana-2.1`, ~1.02 MB PNG); exact USD charge was not queried. UI rendering of the live artifact was intentionally kept separate from this backend/API smoke test. Tier 2 has NOT started.**
> **Reminder:** Switch `MOCK_AGENT=true` in local `.env` immediately after verification to protect the limited-credit key. *(Current `MOCK_AGENT` value: **not verified** — reading `.env` is prohibited.)*

### Status Legend
- **Implemented & Verified:** Built and confirmed via `npm run verify` and/or real browser verification (`npm run dev`).
- **Implemented & Verified Live (Backend/API):** Live `create()`, `stream()`, artifact `HEAD 200`, and `403` error mapping confirmed via Test #12; live UI rendering of the generated PNG is tracked separately.
- **Deferred / Not Live-Tested:** Capabilities or edge cases not exercised live in Phase 1 (e.g., `responses.answer()`, `fal.storage.upload()`, idempotency replay TTL, `urlExpiresAt` default TTL).
- **Planned for Tier 2:** Explicitly deferred out of Phase 1 (not implemented).

---

## 1. Project & Phase 1 Scope

- **Implemented & Verified (Tier 1):**
  - Greenfield Git repository (`git init`) with `.gitignore` created before any credential setup.
  - Conversational studio UI opening directly into the workspace (no marketing landing page), static `Model: Auto` label, populate-only starter & follow-up chips, multi-turn `responseId`-keyed state, snapshot replacement, honest status pills, loading placeholder card, image card with expiry/error fallback, non-interactive `waiting_for_input` card, and zero dead Upload/Video/Animate controls.
  - Express + TypeScript backend with `/api/health`, `POST /api/chat` (`202 Accepted`), `GET /api/responses/:id/stream` (SSE), explicit `MOCK_AGENT=true` mode (2 static fixtures), missing-key HTTP `503` (never silent fallback), validation (`400`), rate limiting, and bounded single-process idempotency (`202` responses only).
  - Reproducible zero-credit verification script (`scripts/verify.mjs`, wired as `npm run verify`).
- **Implemented & Verified Live (backend/API — Test #12):**
  - Live `agent.responses.create()` (`202 Accepted` in `1194 ms`), `agent.responses.stream()` (full snapshot progression to `completed`/`finished` + `event: done`), automatic model routing (`google/nano-banana-2.1`), `v3b.fal.media` PNG artifact `HEAD 200` verification, and live `403` error mapping (`forbidden` & `access_denied_billing`).
  - *(Note: Browser UI rendering of the live artifact was intentionally kept separate from this backend-only smoke test; UI rendering was verified in Mode A mock mode.)*
- **Planned for Tier 2 (NOT started — 7-hr timebox; realistic effort 5.5–8.5 hrs; updated per hiring/HR email constraints):**
  1. Basic text-based agent questions & approvals (`responses.answer()`).
  2. Active-thread persistence (`localStorage` + reconnect).
  3. Image upload & image editing (`fal.storage.upload` / `input_image`, targeting allowlisted edit models only).
  4. Better progress & error recovery (`responses.cancel()`, richer operation labels).
  5. Polished image cards.
  - **Deferred to V2 under provided-key constraints (original audit history preserved):** Video generation (original Tier 2 #2) and image-to-video (original Tier 2 #6) — the hiring/HR team confirmed **video models are NOT included with this key**, and an **image-only Version 1 is accepted**.
  - **Credit conservation rule (hiring/HR email):** The provided key has **limited credits** — test conservatively with a few images first.

*(Budget reference from `docs/technical-audit.md`: Tier 1 max 5 hrs · Tier 2 timebox 7 hrs · coding cutoff 12 hrs · deliverables reserve 2 hrs · overall max 14 hrs.)*

---

## 2. Implemented Tier 1 Architecture

```text
d:\assignment/
├── docs/
│   ├── technical-audit.md        # Audit, reconciled budget, cut order & evidence tags
│   └── phase-1-report.md         # This report (no third report file created)
├── scripts/
│   └── verify.mjs                # Reproducible zero-credit verification suite
├── shared/
│   └── types.ts                  # Shared API & snapshot types
├── server/
│   ├── env.ts                    # dotenv/config loader, explicit MOCK_AGENT gate, health helper
│   ├── agentClient.ts            # createFalClient({ retry: { maxRetries: 0 } }).agent
│   ├── idempotency.ts            # Bounded single-process 202-only idempotency store
│   ├── errors.ts                 # Safe HTTP error normalizer (400/401/403/404/409/429/5xx)
│   ├── snapshot.ts               # AgentResponseView -> ResponseSnapshot mapper
│   ├── mockAgent.ts              # 2 static mock fixtures (image + waiting_for_input)
│   ├── routes/
│   │   └── chat.ts               # POST /api/chat, GET /api/responses/:id/stream, runSseStream
│   └── index.ts                  # Express app, /api/health, static dist/ serving
├── src/
│   ├── components/
│   │   ├── Header.tsx            # CREOVA branding, mode badge, static Model: Auto
│   │   ├── EmptyState.tsx        # Starter prompts (populate composer only)
│   │   ├── StatusPill.tsx        # Honest status/phase badges
│   │   ├── MediaCard.tsx         # Image card with download & error/expiry fallback
│   │   ├── TurnItem.tsx          # Turn renderer, operations, waiting_for_input card
│   │   └── Composer.tsx          # Follow-up chips + textarea + submit lock
│   ├── hooks/
│   │   └── useAgentChat.ts       # Multi-turn state, EventSource snapshot replacement
│   ├── lib/
│   │   └── types.ts              # ConversationTurn type
│   ├── App.tsx
│   ├── index.css
│   └── main.tsx
├── .env.example
├── .gitignore
├── index.html
├── package.json
├── package-lock.json
├── tsconfig.json
├── tsconfig.server.json
├── vite.config.ts
└── README.md
```

**README scope verification:** Top of `README.md` cleanly separates **Version 1 — Tier 1 (Implemented)**, **Version 1 — Tier 2 (Planned)** (7 items with upload vs `fal.input_artifact` dependency note), and **Version 2 — Prioritised Roadmap** (10 items with one-line user-value rationale each), and explicitly states that developers must supply their own server-side `FAL_KEY` and that no personal API keys are committed.

---

## 3. SDK & Configuration Decisions

### Exact Pin & Critical Alpha Discovery
- **Installed & pinned:** `"@fal-ai/client": "1.11.0-alpha.4"` (no `^` or `~`) in **both** `package.json` (line 23) and `package-lock.json` (root line 11 & resolved `node_modules/@fal-ai/client` version `1.11.0-alpha.4`).
- **Why pinned (historical defect fixed in closure pass):** The initial draft had a caret range `"^1.11.0-alpha.4"`. At audit time, npm's `alpha` dist-tag (`1.11.0-alpha.6`) did **not** contain `src/agent/` or export `FalClient.agent` (it shipped `happy-oyster` instead). Pinning `1.11.0-alpha.4` locks in the official Agent SDK surface.
- **Runtime:** `@fal-ai/client@1.11.0-alpha.4` declares `engines.node >= 18.0.0`; official Quickstart docs recommend Node `22.22+`. Project `package.json` sets `engines.node >= 22.22.0`. Local runtime: Node `v24.15.0`.

### Verified SDK APIs (from installed `1.11.0-alpha.4` `.d.ts` / `.js`)
- `createFalClient({ credentials, retry: { maxRetries: 0 } }).agent` (**Documented in `.d.ts`**).
- `agent.responses.create(input, options)` automatically sends `background: true` and `Idempotency-Key` header, returning `AgentResponseView` immediately (**Documented in `src/agent/client.js` & `transport.js`**).
- `agent.responses.stream(id, options)` fetches an initial snapshot, streams `GET /responses/:id?stream=true&starting_after=${cursor}`, yields **full `AgentResponseView` snapshots** via `reduceAgentEvent`, reconnects up to `maxReconnects` (default `3`) on transient HTTP statuses (`408, 410, 429, 500, 502, 503, 504`), and stops on `isAgentStopped(current)` (**Documented in `src/agent/client.js`**).
- `AbortSignal` aborts **local observation only**, never remote execution (**Documented in `src/agent/types.d.ts` & `stream.d.ts`**).
- `fal.on_ambiguity` and `reviewBeforeGenerating` are optional and **not** forced in Tier 1 (**Documented in `src/agent/types.d.ts`**).
- `AgentArtifact.files[]` exposes optional `url_expires_at?: string | null` (**Documented in `src/agent/types.d.ts`**).
- `AgentStatus`: `"queued" | "in_progress" | "completed" | "incomplete" | "failed" | "cancelled"`. `fal.phase`: `"queued" | "running" | "waiting_for_input" | "cancelling" | "finished"`.
- Present in SDK (unused in Tier 1): `responses.retrieve`, `.wait`, `.cancel`, `.answer`, `conversations.*`, `plans.*`, `artifacts.retrieve`, `fal.input_artifact`.

### Still Unverified (Live SDK Behavior)
- Server-side `Idempotency-Key` replay guarantee and exact TTL on the Agent API (**Unverified**).
- Whether `403 TOP_UP` vs. `"Account is locked"` is the universal Agent API credit-exhaustion response (**Partially observed:** Attempt 5 returned HTTP `403` `"Account is locked"`; universal behavior across accounts/tiers remains **Unverified**).
- Whether `fal.storage.upload()` is authorized under the provided key / `AGENT`-only scope (**Unverified** — Tier 2 image upload/edit).
- Default CDN URL expiry duration when `url_expires_at` is `null` / omitted (**Unverified** — Test #12 returned `urlExpiresAt: null`).
- *(Resolved live: backend/API `create()` and `stream()` against `https://fal.ai/api/agent-v2/sdk` passed Test #12 — see §9. Live UI rendering of the generated PNG remains separate from that backend test.)*

### Provided-Key Model Allowlist & Credit Constraints (Hiring/HR Team Email)
- **Strict 6-model allowlist (use ONLY these six verbatim identifiers; no invented suffixes):**
  - Text-to-image: `fal-ai/flux/schnell`, `fal-ai/flux/dev`, `google/nano-banana-2.1`, `openai/gpt-image-2`
  - Image editing: `google/nano-banana-2.1/edit`, `openai/gpt-image-2/edit`
- **Video models are NOT included** with this key; an **image-only Version 1 is accepted**.
- **Limited credits:** Test conservatively with a few images first.

### Environment & Script Portability
- **`.env` loading (`server/env.ts`):** Uses `import "dotenv/config"` (single mechanism, zero duplicate loaders). Does not overwrite already-set `process.env` variables.
- **Portable scripts (`package.json`):** Contains zero Windows-only executables (`npm.cmd`, `.exe`). Local PowerShell `.ps1` execution policy blocks bare `npm`/`pnpm` in this shell (`npm.cmd`/`pnpm.cmd` work).

---

## 4. Request & SSE Lifecycle

1. **Submit (`POST /api/chat`):** Frontend submit lock (`submittingRef` + disabled button) generates a UUID `idempotencyKey` and sends `{ prompt, conversationId?, idempotencyKey }`.
2. **Idempotency (`server/idempotency.ts`):** `AcceptedIdempotencyStore` uses a single-process bounded `Map` (`TTL = 10 min`, `MAX_ENTRIES = 500`, expired pruning + oldest eviction). Deduplicates concurrent in-flight calls and **caches accepted `202` `{ responseId, conversationId }` responses only**. Errors (`400/401/403/429/5xx`) are never cached. *(Single-process only — does not survive restarts or multiple replicas.)*
3. **Accept (`202 Accepted`):** Returns `{ responseId, conversationId, mode, deduplicated }` without blocking on generation. Missing `FAL_KEY` in live mode returns HTTP `503` (`missing_api_key`) — never silently falls back to mock mode.
4. **Stream (`GET /api/responses/:id/stream` via `runSseStream()`):**
   - Bails out before starting the SDK stream if `res.destroyed || res.writableEnded`.
   - Sets headers: `Content-Type: text/event-stream; charset=utf-8`, `Cache-Control: no-cache, no-transform`, `Connection: keep-alive`, `X-Accel-Buffering: no`, and calls `res.flushHeaders()`.
   - Tracks `closedByServer`; every SSE write and 15s heartbeat (`: keepalive`) is guarded by `!closedByServer && !res.writableEnded && !res.destroyed`.
   - Attaches `res.once("close", onClose)` (replacing earlier `req.on("close")` from the initial draft) and calls `abortController.abort()` **only** when `!closedByServer && !res.writableEnded`.
   - Uses a one-shot idempotent `cleanup()` in `finally` that clears the heartbeat interval (no `.unref()`) and calls `res.off("close", onClose)`.
   - Never calls `agent.responses.cancel()` on client disconnect.
   - Emits `event: snapshot` (full replacement), `event: done` on terminal/`waiting_for_input`, or `event: error_event` (`SseStreamError` preserves exact `missing_api_key` / `not_found` codes).
5. **Client (`src/hooks/useAgentChat.ts`):** Stores `turns[]` keyed by `responseId` (Turn 2 never overwrites Turn 1), **replaces** each turn's `snapshot` (never appends `outputText`), closes `EventSource` on terminal/`waiting_for_input`/`done`/error, and renders the exact Tier 1 notice on `waiting_for_input`: `"Follow-up replies arrive in Tier 2 — try a more specific prompt"`.

---

## 5. Security & Git Hygiene

- **Security & cost safeguards:** Server-only `FAL_KEY`, `retry: { maxRetries: 0 }` on `createFalClient()`, frontend submit lock + UUID `idempotencyKey`, populate-only prompt/follow-up chips, explicit `MOCK_AGENT=true` only, rate limit (`30 req / 10 min / IP` on `POST /api/chat`), `256kb` JSON cap, `2000` char prompt cap, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `x-powered-by` disabled, safe error mapping without stack traces.
- **Confidential provided-key rule (hiring/HR email):** Single-user, confidential key — must remain exclusively server-side as `FAL_KEY`, never shared, committed to the repository, or placed in browser code (including on any hosted deployment).
- **No auth in Tier 1:** If deployed publicly with a live `FAL_KEY`, use a low prepaid balance / spend limit in fal Billing.
- **Git hygiene checks (directly verified read-only — no `.env` or `.env.example` contents read):**
  - `git log -1 --oneline`: `d5a6faa Complete Phase 1 Tier 1 baseline`
  - `git status --short`: ` M docs/phase-1-report.md`
  - `.env` checks:
    - Exists on disk (`Test-Path .env`): **`True`**
    - Ignored (`git check-ignore -v .env dist dist-server`):
      - `.gitignore:9:.env	.env`
      - `.gitignore:5:dist/	dist`
      - `.gitignore:6:dist-server/	dist-server`
    - Tracked (`git ls-files -- .env`): *(empty — untracked)*
  - `.env.example` checks (reported as three separate facts):
    - (a) Exists on disk (`Test-Path .env.example`): **`True`**
    - (b) Tracked vs. untracked (`git ls-files -- .env.example`): **`.env.example` (tracked)**
    - (c) Uncommitted changes: `git status --short -- .env.example` *(empty)* · `git diff --stat -- .env.example` *(empty)* · `envExampleUnstagedExit=0` · `envExampleStagedExit=0` (both `0` = no diff)

---

## 6. Automated Verification Results (`npm run verify`)

Command executed: `npm run verify` (`node scripts/verify.mjs` — exit code `0`, 13s, ephemeral ports, zero fal credits):

| Section | Check | Result | Notes |
|---|---|---|---|
| `[1/6]` | `typecheck:web`, `typecheck:server`, `build:web`, `build:server` | **PASS** | `dist/assets/index-BYqF6VTr.js` (247.54 kB), `index-QtD-LjZj.css` (25.70 kB). |
| `[2/6]` | Exact `@fal-ai/client@1.11.0-alpha.4` pin & portable scripts | **PASS** | Verified in `package.json`, `package-lock.json` root & resolved entry; no `npm.cmd`/`.exe` in scripts. |
| `[3/6]` | Isolated `.env` loading via `dotenv/config` | **PASS** | Temp dir created & deleted: loaded `FAL_KEY` when absent, preserved explicit `process.env.FAL_KEY`. |
| `[4/6]` | Missing-key startup, `/api/health`, `503`, `400` validation | **PASS** | Server stays running, logs warning, returns `503 missing_api_key`, `empty=400`, `>2000=400`, `badJson=400`. |
| `[4/6]` | Mock `202`, idempotency dedupe, SSE headers/snapshots/`waiting_for_input`/`done`, static `dist/` | **PASS** | Duplicate `idempotencyKey` returned same `responseId` (`deduplicated: true`); SSE headers exact. |
| `[5/6]` | `AcceptedIdempotencyStore` unit checks | **PASS** | Error non-caching (`errCalls=2`), concurrent dedupe (`concCalls=1`), max-entry eviction (`maxEntries=2`), TTL expiry (`80ms`). |
| `[6/6]` | Instrumented SSE Scenario 1 — Normal completion | **PASS** | Multi-tick stream (`2 x 45ms`, heartbeat `30ms`), `event: done`, `closedByServer=true`, `clientAborted=false`, `streamSignal.aborted === false` after normal `close` & cleanup, `heartbeatCleared=1`, `cleanupCalls=1`, `abortHookCalls=0`, listener count restored. |
| `[6/6]` | Instrumented SSE Scenario 2 — Premature client disconnect | **PASS** | Aborted after snapshot 1: `clientAborted=true`, `closedByServer=false`, `streamSignal.aborted === true`, `abortHookCalls=1`, `heartbeatCleared=1`, `cleanupCalls=1`, listener count restored. |

> **Transparency note on `cancel()` check:** In `scripts/verify.mjs`, `cancelCalls` (`{ normal: 0, premature: 0 }`) is a local assertion counter rather than a spy on a mocked SDK object, because `runSseStream()` accepts only a `streamFactory` callback and has no code reference to `agent.responses.cancel()` (no test-only refactor needed). Code inspection of `server/routes/chat.ts` confirms `cancel()` is never called anywhere in the file.

---

## 7. Browser Verification Results (`npm run dev` + Vite `/api` SSE Proxy)

### Mode A — `MOCK_AGENT=true` (`http://localhost:5173`) — **PASS (11/11)**
1. **Empty state:** `CREOVA`, `AI Creative Studio`, `Mock Mode`, `Model: Auto`, `/api/health` -> `200 {"ok":true,"mode":"mock","falKeyConfigured":false}`, intro + 4 starter chips — **PASS**.
2. **Starter chips:** Populated textarea only; 0 new network requests — **PASS**.
3. **Composer & send lock:** `POST /api/chat` -> `202`, `GET /api/responses/.../stream` -> `200 text/event-stream; charset=utf-8`, composer cleared & Send disabled immediately — **PASS**.
4. **Generation progress:** Observed `Queued`, `Mock fixture`, and `"Queued with fal Agent…"` placeholder — **PASS**.
5. **Mock image result:** Completed with mock SVG `<img>`, `Mock fixture` badge, `Save` link, zero broken images — **PASS**.
6. **Multi-turn preservation:** Turn 1 prompt, text, and mock image card remained visible while Turn 2 (`"Make an ambiguous concept poster"`) ran and settled — **PASS**.
7. **Waiting-for-input:** Turn 2 showed `Waiting for input`, clarifying question + options list, exact note `"Follow-up replies arrive in Tier 2 — try a more specific prompt"`, and `0` fake reply inputs/buttons inside `main` — **PASS**.
8. **Follow-up chips:** 3 chips above composer populated textarea only; 0 new requests; stayed at 2 turns — **PASS**.
9. **EventSource closure:** Waited `2000ms` after Turn 2 settled — `0` new requests (no reconnect loop) — **PASS**.
10. **Responsive layout:** Verified `390x844` and `1280x800` — zero horizontal overflow or overlap — **PASS**.
11. **No dead controls:** Zero Upload, Video, or Animate buttons/inputs anywhere — **PASS**.

- **Minor observation (verified — not a production duplicate-stream bug):** Mode A (`npm run dev` on `:5173`) browser tool logs showed 2 `EventSource` entries on Turn 1 (both `200 OK`) and 2 on Turn 2 (`1` aborted `net::ERR_ABORTED`, `1` `200 OK`). Follow-up code inspection confirmed `<StrictMode>` (`src/main.tsx`) only double-invokes the mount `useEffect` (which only fetches `/api/health`); `openStream()` is **never** called from an effect (only from `sendPrompt()` line 228 and manual reconnect). A follow-up check against the **production build served directly by Express (`dist/` on `http://localhost:3099`, no Vite proxy, `MOCK_AGENT=true`)** recorded **exact count = 1** `GET /api/responses/:id/stream` per turn (`mock_resp_e6d1a6cb`: `1 × 200 OK`, `ok: true`; `mock_resp_81da8a89`: `1 × 200 OK`, `errorText: net::ERR_ABORTED`, also echoed in the browser HUD's failed-requests list). No duplicate requests and no reconnect loops occurred in production; `net::ERR_ABORTED` on the single Turn 2 request is caused by `closeStream()` calling `EventSource.close()` on the terminal `snapshot` event before the server finishes closing EOF. *(Note: `page.evaluate` is unsupported in the built-in browser sandbox, so in-page `new EventSource()` constructor wrapping could not be executed; conclusion is grounded in code inspection + production `page.networkRequests()`.)* **Zero production code changes made.**
- **Evidence screenshot:** `final_step_22.png` (125,017 bytes) — **session-only browser evidence (not committed to the repository)**.

### Mode B — `MOCK_AGENT=false`, no `FAL_KEY` (`http://localhost:5173`) — **PASS**
- **Health:** `GET /api/health` -> `200 {"ok":true,"mode":"live","falKeyConfigured":false}`; header displayed **`FAL_KEY missing`** and **`Model: Auto`** (no `Mock Mode` badge).
- **503 response & UI behavior:** Submitting `"A minimalist ceramic coffee mug"` returned HTTP **`503`** (`missing_api_key`) and displayed `"Live generation is unavailable because FAL_KEY is not configured on the server."`
- **Resilience:** No crash, no silent mock fallback (`0` turns, `0` images), user draft preserved in composer, `0` console errors. *(Note: browser tool network scrubber redacted the JSON `code` preview string; `scripts/verify.mjs` confirmed exact `code: "missing_api_key"`.)*
- **Evidence screenshot:** `final_step_30.png` (150,488 bytes) — **session-only browser evidence (not committed to the repository)**.

---

## 8. Corrected Test #12 & Test #13 Records

| # | Check | Status | Details |
|---:|---|---|---|
| **1–11** | Install, builds, type checks, missing-key startup, `/api/health`, `503`, `400`, mock `202`/dedupe, SSE headers/snapshots/`waiting_for_input`/`done` | **PASS** | Covered by `npm run verify` (§6) and initial Phase 1 run. |
| **12** | **Live image-generation smoke test (backend/API)** | **`PASS`** | Single request accepted (`202` in `1194 ms`), streamed to `completed`/`finished`, real `google/nano-banana-2.1` PNG artifact verified via `HEAD 200` (`1,074,014` bytes). Zero retries. Earlier 403 attempts preserved in §9. |
| **13** | **Client bundle credential audit (`dist/assets/*`)** | **PASS** | Exact 3 non-secret matches below; zero actual credentials found. |

### Exact Test #13 Matches (`dist/assets/*`)
Command: `Select-String -Path "d:\assignment\dist\assets\*" -Pattern "FAL_KEY|fal_key|Authorization|sk-|Bearer " -CaseSensitive:$false`
1. `index-BYqF6VTr.js:48` — React SVG `mask-type` false positive (`sk-`): `...rt","marker-start"],["maskType","mask-type"],["overlinePosition","overlin...`
2. `index-BYqF6VTr.js:124` — UI tooltip string: `...font-medium text-rose-300",title:"FAL_KEY is not configured on the server",c...`
3. `index-BYqF6VTr.js:124` — UI badge string: `...hildren:"FAL_KEY missing"}),z.jsx("span",{className...`

These are all non-secret matches; **zero actual API keys, tokens, `Authorization` headers, or `.env` values exist in the client bundle.**

---

## 9. Live Smoke Test Record (Test #12 — **PASS**)

### Pre-Flight Inspection (Phase 1 & 2 — Zero API Calls)
- **Credentials & env order:** `server/env.ts` runs `import "dotenv/config"` before any client use; `server/agentClient.ts` passes trimmed `process.env.FAL_KEY` explicitly to `createFalClient({ credentials: key, retry: { maxRetries: 0 } })` (bypassing `credentialsFromEnv` / `FAL_KEY_ID` / `FAL_KEY_SECRET` fallbacks) and recreates the client if the key changes. Shell `FAL_KEY`, `FAL_KEY_ID`, `FAL_KEY_SECRET` were all unset.
- **`.env` metadata & ports:** `d:\assignment\.env` `LastWriteTimeUtc`: `2026-12-24 09:01:59` (never read); ports `3001` & `5173` free; `git status --short` showed `.env` absent and `.env.example` clean.
- **Endpoint & retry verification (installed `@fal-ai/client@1.11.0-alpha.4`):** `src/agent/transport.js` targets `https://fal.ai/api/agent-v2/sdk${path}` with no `proxyUrl`/custom `fetch`/`requestMiddleware`. `retry: { maxRetries: 0 }` is honored by both `transport.js` (`attempt >= 0`) and `request.js` (`attempt <= 0`), so `responses.create()` executes **at most once**. Read-only `responses.stream()` keeps `maxReconnects: 3` (reconnects to existing ID only, never resubmits).
- **Health check (fresh backend PID `12080`):** `GET http://127.0.0.1:3001/api/health` → **`200`** `{"ok":true,"mode":"live","falKeyConfigured":true}`.

### Passing Live Backend Smoke Test (`2026-12-24T09:06:15.722Z`)
- **Prompt:** `"Generate one minimalist square studio photo of a matte white ceramic coffee mug on a plain light gray background, soft daylight, no text"`
- **Requests submitted:** **Exactly 1** (`idempotencyKey: 79ac3b06-42a3-4534-a7ae-fc59c716cb19`, `retry: { maxRetries: 0 }`, **0 retries / 0 resubmissions**).
- **`POST /api/chat`:** HTTP **`202 Accepted`** in **`1194 ms`** (non-blocking):
  - `responseId`: `resp_0903evfj366poh3jqp4r`
  - `conversationId`: `s4jj3ctkak32o5f1m08r`
  - `mode`: `"live"`, `deduplicated`: `false`
- **SSE stream (`GET /api/responses/resp_0903evfj366poh3jqp4r/stream`):** HTTP **`200`**, `content-type: text/event-stream; charset=utf-8`, `cache-control: no-cache, no-transform`, `x-accel-buffering: no`.
- **Snapshot transitions:**
  1. `09:06:17.334Z` (`seq: 0`) — `status: "in_progress"`, `phase: "running"`, `operations: []`
  2. `09:06:27.255Z` (`seq: 7`) — `status: "in_progress"`, `phase: "running"`, op `generation` / `google/nano-banana-2.1` (`queued`)
  3. `09:06:28.380Z` (`seq: 8`) — `status: "in_progress"`, `phase: "running"`, op `google/nano-banana-2.1` (`in_progress`), `outputText` (224 chars): *"Your mug photo is queued and will appear above when it's done. I used Nano Banana 2.1 because Nano Banana 3, my usual pick for images, isn't available on your account. This may be a paid run, and I haven't checked the price."*
  4. `09:06:46.914Z` (`seq: 9`) — `status: "completed"`, `phase: "finished"`, `terminal: true`, op `google/nano-banana-2.1` (`completed`), `1` image artifact.
  5. `09:06:46.915Z` — `event: done`, stream closed cleanly (`sawDone: true`, `sawErrorEvent: false`).
- **Sanitized JSON field shapes captured for Tier 2:**
  - `response.id`: string (`resp_0903evfj366poh3jqp4r`)
  - `response.fal.conversation_id` (mapped to `snapshot.conversationId`): string (`s4jj3ctkak32o5f1m08r`)
  - `artifacts[0]`: `{ id: "dcme14sregj9t5ekvcfg", kind: "media", mediaType: "image", files: [{ role: "images.0", mimeType: "image/png", urlExpiresAt: null, urlHost: "v3b.fal.media" }] }`
  - `urlExpiresAt`: **`null`** (no expiry timestamp returned on this response)
  - Pixel dimensions: not present in snapshot/HEAD metadata (full image body was not downloaded, per lightweight `HEAD` check).
- **Artifact accessibility check (`HEAD`, zero browser rendering, zero regeneration):**
  - Target: `https://v3b.fal.media/files/b/0ab7b010/vHOvH0KkG2drGkaquRh98_fd4c12e9a4d34068b6eb9f5367d0f098.png` (no query string)
  - Result: **`HTTP 200`**, `ok: true`, `Content-Type: image/png`, `Content-Length: 1074014` (~1.02 MB).
- **Credits note:** Generation completed via `google/nano-banana-2.1` (exact USD cost was not returned in `ResponseSnapshot` and account balance was not separately queried).
- **Separation of concerns:** Browser UI rendering of this live artifact was intentionally kept separate from this backend/API verification run.
- **Safety reminder:** Switch `MOCK_AGENT=true` in local `.env` immediately after verification to avoid accidental spending on the limited-credit key.

### Historical Failed Attempts & Verification Summary
1. **Historical personal-account `403` attempts (proof of live error mapping — 0 retries, no response IDs created):**
   - Attempts 1–4 (`2026-12-23T21:35:09.000Z`, `21:41:45.853Z`, `21:54:34.931Z`, `21:55:46.867Z`; personal key without `AGENT` preset — note Attempt 4 occurred with `.env` write time unchanged at `21:54:12Z`): HTTP `403` `"This API key requires the AGENT preset permissions"` → mapped live to `{ status: 403, code: "forbidden" }`.
   - Attempt 5 (`2026-12-23T22:00:49.403Z`, key preset **`pending developer confirmation`** — not assumed to be `"AGENT preset"` or `"Full access"`): HTTP `403` `"Account is locked"` → mapped live to `{ status: 403, code: "access_denied_billing" }` *(confirms Agent API returned `"Account is locked"`, not `"User is locked. Reason: TOP_UP."`)*.
2. **Passing live smoke test (Test #12):** Company-provided limited-credit `FAL_KEY` (`2026-12-24T09:06:15.722Z`) — `1` submission, `0` retries, routed automatically to `google/nano-banana-2.1` (on the hiring/HR 6-model allowlist), `HEAD 200` PNG artifact (`1,074,014` bytes).
3. **Current verified SDK integration:** Live backend/API `create()`, `stream()`, and `403` error mapping are verified; live UI rendering of the generated PNG is tracked separately from this backend test.

## 10. Final Phase 1 Closure Status
- **Phase 1 Tier 1:** **COMPLETE — ALL GATES PASSED**.
  - Zero-credit suite (`npm run verify`): **PASS (6/6)**.
  - Browser verification: **Mode A PASS (11/11)** · **Mode B PASS**.
  - Test #12 (Live fal Agent SDK backend/API smoke test): **PASS** (1 request, 0 retries, `HEAD 200` PNG artifact verified).
  - Test #13 (Client bundle credential audit): **PASS** (3 non-secret matches; zero credentials).
- **Remaining follow-up (optional, before Tier 2):** Switch `MOCK_AGENT=true` in `.env` immediately. UI rendering of a live artifact was intentionally deferred from this backend test.
- **Tier 2 has NOT started.**
