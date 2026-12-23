# CREOVA — Phase 1 (Tier 1) Report

> **Status:** Phase 1 Tier 1 verification and closure pass **complete** (zero-credit checks & both browser modes passed).
> **Live generation (Test #12):** **`BLOCKED — Missing FAL_KEY`** (no `.env` file or `FAL_KEY` environment variable present).
> **Cost & scope confirmation:** **Zero real fal API requests were made, zero fal credits were consumed, and Tier 2 has NOT started.**

### Status Legend
- **Implemented & Verified:** Built and confirmed via `npm run verify` and/or real browser verification (`npm run dev`).
- **Implemented — Not Live-Tested:** Wired to the real fal Agent SDK (`createFalClient().agent`) and type-checked, awaiting a valid `FAL_KEY`.
- **Blocked:** Cannot execute until external credentials are provided (`FAL_KEY`).
- **Planned for Tier 2:** Explicitly deferred out of Phase 1 (not implemented).

---

## 1. Project & Phase 1 Scope

- **Implemented & Verified (Tier 1):**
  - Greenfield Git repository (`git init`) with `.gitignore` created before any credential setup.
  - Conversational studio UI opening directly into the workspace (no marketing landing page), static `Model: Auto` label, populate-only starter & follow-up chips, multi-turn `responseId`-keyed state, snapshot replacement, honest status pills, loading placeholder card, image card with expiry/error fallback, non-interactive `waiting_for_input` card, and zero dead Upload/Video/Animate controls.
  - Express + TypeScript backend with `/api/health`, `POST /api/chat` (`202 Accepted`), `GET /api/responses/:id/stream` (SSE), explicit `MOCK_AGENT=true` mode (2 static fixtures), missing-key HTTP `503` (never silent fallback), validation (`400`), rate limiting, and bounded single-process idempotency (`202` responses only).
  - Reproducible zero-credit verification script (`scripts/verify.mjs`, wired as `npm run verify`).
- **Implemented — Not Live-Tested:**
  - Live `agent.responses.create()` and `agent.responses.stream()` calls against `https://fal.ai/api/agent-v2/sdk`.
  - Safe error normalization for live fal HTTP `401/403/409/429/5xx` payloads (`server/errors.ts`).
- **Blocked:**
  - **Test #12:** Live image-generation smoke test (`BLOCKED — Missing FAL_KEY`).
- **Planned for Tier 2 (NOT started — 7-hr timebox; realistic effort 5.5–8.5 hrs):**
  1. Basic text-based agent questions & approvals (`responses.answer()`).
  2. Second generation modality (video).
  3. Active-thread persistence (`localStorage` + reconnect).
  4. Image upload & image editing (`fal.storage.upload` / `input_image`).
  5. Better progress & error recovery (`responses.cancel()`, richer operation labels).
  6. Image-to-video workflow (*uploaded-image-to-video* depends on #4; *generated-image animation* via `fal.input_artifact` is independent).
  7. Polished image cards & video player.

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
- Whether `403 TOP_UP` is the universal Agent API credit-exhaustion response (**Unverified**).
- Whether `fal.storage.upload()` is authorized under the `AGENT` permission preset alone (**Unverified** — Tier 2 #4).
- Default CDN URL expiry duration when `url_expires_at` is omitted (**Unverified**).
- End-to-end live behavior of `create()` / `stream()` against `https://fal.ai/api/agent-v2/sdk` (**Unverified — blocked on `FAL_KEY`**).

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
- **No auth in Tier 1:** If deployed publicly with a live `FAL_KEY`, use a low prepaid balance / spend limit in fal Billing.
- **Git hygiene checks (directly verified):**
  - `.env` file present in repo root: **`False`**.
  - `git check-ignore -v .env dist dist-server`:
    - `.gitignore:9:.env	.env`
    - `.gitignore:5:dist/	dist`
    - `.gitignore:6:dist-server/	dist-server`
  - `git ls-files`: *(empty — expected because no commit has been created yet)*.
  - `git status --short`: Only intended project files untracked (`.env.example`, `.gitignore`, `README.md`, `docs/`, `index.html`, `package-lock.json`, `package.json`, `scripts/`, `server/`, `shared/`, `src/`, `tsconfig.json`, `tsconfig.server.json`, `vite.config.ts`). Zero `.env` or credential files.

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
| **12** | **Live image-generation smoke test** | **`BLOCKED — Missing FAL_KEY`** | No `.env` or `FAL_KEY` available. Zero real fal API calls made. *(Reconciled: initial draft mistakenly put idempotency unit checks at #12 and live generation at #14.)* |
| **13** | **Client bundle credential audit (`dist/assets/*`)** | **PASS** | Exact 3 non-secret matches below; zero actual credentials found. |

### Exact Test #13 Matches (`dist/assets/*`)
Command: `Select-String -Path "d:\assignment\dist\assets\*" -Pattern "FAL_KEY|fal_key|Authorization|sk-|Bearer " -CaseSensitive:$false`
1. `index-BYqF6VTr.js:48` — React SVG `mask-type` false positive (`sk-`): `...rt","marker-start"],["maskType","mask-type"],["overlinePosition","overlin...`
2. `index-BYqF6VTr.js:124` — UI tooltip string: `...font-medium text-rose-300",title:"FAL_KEY is not configured on the server",c...`
3. `index-BYqF6VTr.js:124` — UI badge string: `...hildren:"FAL_KEY missing"}),z.jsx("span",{className...`

These are all non-secret matches; **zero actual API keys, tokens, `Authorization` headers, or `.env` values exist in the client bundle.**

---

## 9. Remaining Blocker
- **Test #12 — Live image-generation smoke test:** **`BLOCKED — Missing FAL_KEY`**.
- To unblock later, add a valid fal API key with the **`AGENT`** permission preset to a local `.env` (`MOCK_AGENT=false`), then run the single authorized smoke-test prompt:
  `"Generate one minimalist square studio photo of a matte white ceramic coffee mug on a plain light gray background, soft daylight, no text"`

---

## 10. Final Phase 1 Closure Status
- **Phase 1 Tier 1 verification is complete.**
- **`npm run verify`:** **PASS** (all 6/6 sections).
- **Browser verification:** **Mode A PASS (11/11)** · **Mode B PASS**.
- **Test #12 (Live fal image generation):** **`BLOCKED — Missing FAL_KEY`**.
- **Test #13 (Client bundle credential audit):** **PASS** (3 non-secret matches; zero credentials).
- **Zero real fal API requests were made and zero fal credits were consumed.**
- **Tier 2 has NOT started.**
