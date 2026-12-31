# CREOVA — Phase 2, Feature 2: Read-Only Architecture Inspection

**Feature:** Active-thread Persistence and Reconnect  
**Repository:** `D:\assignment`  
**Inspection mode:** Strictly read-only (no repository files edited/created, no `npm`/`node`/`tsx`/builds/tests/servers run, no secrets read, no Git mutations).

---

## 1. Executive Assessment

Feature 2 (**Active-thread Persistence and Reconnect**) is **architecturally feasible with zero new dependencies** by combining bounded, versioned client-side thread metadata (if browser storage policy is explicitly approved) with the existing `GET /api/responses/:id` and `GET /api/responses/:id/stream` endpoints.

**Key takeaways before implementation:**
1. **The installed `@fal-ai/client@1.11.0-alpha.4` SDK already defines `conversations.list`, `conversations.retrieve`, `conversations.items.list`, `conversations.delete`, and `responses.retrieve`** (*Confirmed in installed SDK client source; upstream behavior unverified*). However, CREOVA’s backend currently exposes **none** of the conversation-history endpoints, and `ResponseSnapshot` omits user prompt text.
2. **Feature 1’s safety invariants are mostly intact in the current source**, including `deferredOwnerKeys`, `removeOwnedTargetProtections()`, early `GET /api/*` `Cache-Control: no-store`, mock `canRetrySubmission()` cooldown/reconciliation gating, and store-wide `nextAttemptEpoch++`. One subtle **confirmed defect** was found in `server/answerStore.ts` (`accepted -> pending_submission` deferred own-key protection).
3. **Browser storage policy is an unresolved gate:** Feature 1 prohibited `localStorage`, `sessionStorage`, `indexedDB`, `document.cookie`, `caches.open`, and `window.caches` across `src/`, `shared/`, and `dist/` as an ad hoc audit gate (not automated in `package.json` or `scripts/verify.mjs`). Explicit user approval is required before introducing any browser persistence API.
4. **Never persist credentials, signed CDN URLs, inline SVG data URIs, raw `output`, or unredacted errors.** Persisting an answer’s `idempotencyKey` or payload across reload carries safety trade-offs (see §6 and §9); without matching backend state (or after restart/eviction), restored threads must **reconcile first** and **never blindly re-POST answers**.

---

## 2. Current Baseline & Discrepancies with Project-History Claims

### Git & Protected Files
- **Current `HEAD`:** `d5a6faa558a28be117eff82203d706c11aa9efa8` (`d5a6faa Complete Phase 1 Tier 1 baseline`) — *Verified in current source.*
- **`package.json` / `package-lock.json` vs. `HEAD`:** Empty diff (`git --no-optional-locks diff --name-status HEAD` and `--cached`) — *Verified in current source.*
- **Working-tree state (with secret `$exclude`):**
  - `12` modified tracked files: `docs/phase-1-report.md`, `docs/technical-audit.md`, `server/errors.ts`, `server/index.ts`, `server/mockAgent.ts`, `server/routes/chat.ts`, `server/snapshot.ts`, `shared/types.ts`, `src/App.tsx`, `src/components/TurnItem.tsx`, `src/hooks/useAgentChat.ts`, `src/lib/types.ts`.
  - `7` untracked files: `docs/phase-2-report.md`, `scripts/verify-feature1.mjs`, `scripts/verify-frontend.mts`, `server/answerStore.ts`, `server/validation.ts`, `src/components/PendingInputCard.tsx`, `src/lib/answerState.ts`.
- **Protected file hashes:**
  - `docs/phase-1-report.md`: `30,292` bytes, SHA-256 `27B6F7D7C583DB9692524654C03F14FB0FBBE620B4B1340D66E39CE203970329` — **Exact match** (*Verified in current source*).
  - `docs/technical-audit.md`: `71,257` bytes, SHA-256 `27854A09351475D0B923533FFBA00B9687D1B2EFF0766383B54D5DE884D19A58` — **Exact match** (*Verified in current source*).
  - `src/components/Composer.tsx`: `3,455` bytes, SHA-256 `6B5D98C5E55685ED8C9A47911A50FD8DBA06D7B5617A0C3A903C91D59AB1C088`; line 94 static footer `"Tier 1 · Image generation prototype"` unchanged — **Exact match** (*Verified in current source*).

### Verification of Feature 1 Remediation Claims
| Claimed Feature 1 Symbol / Behavior | Actual Current-Source Finding | Label |
| --- | --- | --- |
| `deferredOwnerKeys`, `targetProtectionDeferred`, `ensureTargetProtection()` | **Present** in `server/answerStore.ts` (`37`, `121`, `184–206`, `224–283`, `333–344`, `461–471`, `913`, `1071–1128`). | Verified in current source |
| `removeOwnedTargetProtections(rec)` in `markAccepted()` & `markReconciledResolved()` | **Present** (`server/answerStore.ts:208–222`, called at `860` and `1002`, clearing `rec.pendingSubmissionTargetId = undefined` at `861` and `1003`). | Verified in current source |
| `caseBCrossSourceInputId` in `server/mockAgent.ts` | **Present** (`server/mockAgent.ts:31`, `811`, `858–861`). | Verified in current source |
| Early `app.use("/api", ...)` GET `no-store` excluding `/stream`, SSE keeping `no-cache, no-transform` | **Present** (`server/index.ts:24–29`, error handler `52–60`; SSE `server/routes/chat.ts:83`). | Verified in current source |
| Mock `canRetrySubmission()` cooldown/reconciliation gating & `PendingInputCard.tsx` timer | **Present** (`src/lib/answerState.ts:60–80`, `201–211`, `339–365`, `464–500`; `src/components/PendingInputCard.tsx:64–80`, `504–517`). | Verified in current source |
| Store-wide `nextAttemptEpoch++` / `allocateEpoch()` | **Present** (`server/answerStore.ts:124`, `144–146`, called at `632`, `700`, `810`, `994`, `1048`, `1087`). | Verified in current source |
| **Test counts** | `scripts/verify-feature1.mjs` contains **27** `await test(...)` declarations (matches `docs/phase-2-report.md` §5). `scripts/verify-frontend.mts` contains **14** `test(...)` declarations. `scripts/verify.mjs` has 6 numbered console sections. | Verified by existing test assertions (tests not executed) |
| **Storage/leak scan in `npm run verify`?** | **No.** `package.json:19` runs `node scripts/verify.mjs` only. `scripts/verify.mjs` does **not** run `verify-feature1.mjs`, `verify-frontend.mts`, or any browser-storage/bundle credential scan. Those scans were performed ad hoc. | Verified in current source |
| **Minor discrepancy in `docs/phase-2-report.md` §2** | Line 39 records the earlier closure-pass `verify` bundle (`index-8PWuZTib.js`), while §13 (line 220) records the later remediation run (`index-CAOyiI7D.js`). | Verified in current source |

---

## 3. Current State Ownership & Data-Flow Diagram

```text
Browser (React 19, StrictMode ON — src/main.tsx:6-10)
├── App.tsx (draft, endRef auto-scroll; single active thread view)
│   ├── Header.tsx (health badge, "Model: Auto")
│   ├── EmptyState.tsx (shown when turns.length === 0)
│   ├── TurnItem.tsx (per turn, keyed by responseId)
│   │   ├── MediaCard.tsx (local `failed` state; inline SVG or CDN URL + urlExpiresAt)
│   │   └── PendingInputCard.tsx (local `drafts`, `localError`, `nowMs` 500ms cooldown timer)
│   └── Composer.tsx (static footer unchanged)
└── useAgentChat.ts (ALL state is strictly IN-MEMORY — lost on reload)
    ├── health / healthModeRef        ← GET /api/health
    ├── conversationId (single scalar)← POST /api/chat 202 / SSE snapshot
    ├── turns: ConversationTurn[]     ← responseId, conversationId, userPrompt, snapshot, streamError, streamClosed
    ├── submissions + submissionsRef  ← Map<JSON([responseId, inputRequestId]), AnswerSubmissionState>
    ├── reconcilingIds + reconcilingRef
    ├── reconcileMetaByResponse       ← display-only { lastCheckedAt, lastOutcome, lastErrorAt?, lastErrorMessage? }
    ├── submittingRef / inFlightSubmitKeysRef
    └── sourcesRef                    ← Map<responseId, EventSource> (NO AbortController)

Express 5 Backend (single process, all stores IN-MEMORY — lost on restart)
├── server/index.ts
│   ├── Security headers + early GET /api/* Cache-Control: no-store (skips */stream)
│   ├── /api/health
│   ├── /api → createChatRouter()
│   │   ├── POST /api/chat (sharedPostRateLimiter: 30/10m/IP, 256kb JSON)
│   │   │   └── chatIdempotencyStore (TTL 10m, max 500, accepted 202 only)
│   │   ├── POST /api/responses/:id/answer (same sharedPostRateLimiter, 256kb JSON, Layer A, 503 key check)
│   │   │   └── answerStateStore (TTL 30m, cooldown 30s, max 1000 recs / 500 locks / 1000 tombstones / 1000 fallback)
│   │   ├── GET /api/responses/:id (getResponseRateLimiter: 120/10m/IP, 15s timeout)
│   │   └── GET /api/responses/:id/stream (NO rate limiter; runSseStream; heartbeat 15s; 5m SDK timeout)
│   ├── express.static(dist) + SPA fallback (GET, !req.path.startsWith("/api/"))
│   └── Global JSON error handler (sets no-store for GET /api/* non-/stream)
├── server/mockAgent.ts (MAX_MOCK_SESSIONS = 100, lock-aware eviction, inline SVG data URLs)
└── @fal-ai/client@1.11.0-alpha.4 (server-only, retry: { maxRetries: 0 })
    └── https://fal.ai/api/agent-v2/sdk
```

**Lost on browser refresh today:** `conversationId`, `turns[]` (`userPrompt`, `snapshot`, `streamError`), `submissions` (answer `idempotencyKey`, `submittedPayload`, `cooldownUntil`, `reconciliationRequired`), `reconcileMetaByResponse`, `draft`, and all `EventSource` handles.  
**Retained in backend (until TTL/eviction/restart):**
- `chatIdempotencyStore` entries (`10 min` TTL, max `500`, `POST /api/chat` `202` only) — `server/idempotency.ts:11–12`.
- `answerStateStore` records/locks/tombstones/fallback/deferred (`30 min` TTL, `30s` cooldown) — `server/answerStore.ts:3–8`.
- `mockSessions` (Mock Mode only, max `100`, lock-aware eviction) — `server/mockAgent.ts:13, 171–189`.
- Remote `fal.ai` responses/conversations (Live Mode only — retention unverified).

---

## 4. Verified Current-Source Findings

- **`React.StrictMode` enabled** (`src/main.tsx:6–10`) — *Verified in current source.* Effects mount/unmount twice in dev mode; `useAgentChat.ts:97–102` closes all `sourcesRef` `EventSource` instances on unmount. Any new hydration `useEffect` in Feature 2 must be idempotent and abort/ignore stale dev double-mounts.
- **Conversation ID ownership & `POST /api/chat` validation** (`server/routes/chat.ts:327–341, 398–412`; `shared/types.ts:108–112`) — *Verified in current source.*
  - `conversationId` is **server-generated** (by `mockAgent` or `fal.ai`) when omitted, and optionally echoed by client on follow-up turns.
  - Backend validates `conversationId` via `isValidSingleLineId(conversationId, 128)` (`server/routes/chat.ts:202–204, 332–341`).
  - `previousResponseId` is **not** accepted, typed, or validated in `ChatRequestBody` (`shared/types.ts:108–112`) or `POST /api/chat`.
- **`chatIdempotencyStore` / `AcceptedIdempotencyStore`** (`server/idempotency.ts:11–100`) — *Verified in current source.*
  - Single-process `Map`, `DEFAULT_TTL_MS = 10 * 60 * 1000` (10 min), `DEFAULT_MAX_ENTRIES = 500`, FIFO eviction of oldest accepted key (`41–47`).
  - Deduplicates concurrent in-flight promises (`78–82`), caches only resolved `202` `{ responseId, conversationId }` (`87–93`), never caches errors.
  - Does **not** validate payload hash mismatch for reused `idempotencyKey` on `POST /api/chat` (unlike `answerStore.ts:374–387`).
- **POST-before-202 window** (`src/hooks/useAgentChat.ts:578–649`) — *Verified in current source.*
  - `idempotencyKey` is generated locally via `makeUuid()` (`588`) inside `sendPrompt()` and **never** saved in React state, ref, or storage before `await fetch("/api/chat")`.
  - If the tab reloads before HTTP `202` arrives, the client loses both the `idempotencyKey` and the prompt draft, so it cannot tell whether the remote request was created or deduplicate a retry.
- **Rate limiters** (`server/routes/chat.ts:273–295, 304, 451, 804, 928`) — *Verified in current source.*
  - `sharedPostRateLimiter`: `30 req / 10 min / IP` shared across `POST /api/chat` and `POST /api/responses/:id/answer`.
  - `getResponseRateLimiter`: `120 req / 10 min / IP` on `GET /api/responses/:id`.
  - `GET /api/responses/:id/stream` (`928`) has **no rate limiter**.
- **`Cache-Control` headers** (`server/index.ts:24–29, 52–60`; `server/routes/chat.ts:83, 829`) — *Verified in current source.*
  - Early `app.use("/api", ...)` sets `Cache-Control: no-store` for `GET` requests except `req.path.endsWith("/stream")` when `!res.headersSent`.
  - `runSseStream()` sets `Cache-Control: no-cache, no-transform`, `Content-Type: text/event-stream; charset=utf-8`, `Connection: keep-alive`, `X-Accel-Buffering: no`.
  - Global error handler sets `Cache-Control: no-store` for `GET` `/api` / `/api/*` (non-`/stream`).
- **SSE stream route & client abort behavior** (`server/routes/chat.ts:70–200, 928–973`; `src/hooks/useAgentChat.ts:161–273`) — *Verified in current source.*
  - Downstream client disconnect triggers `res.once("close", onClose)` (`102–109`), sets `clientAborted = true`, calls `abortController.abort()` (which cancels the upstream `agent.responses.stream()` iterator via `signal` without calling `agent.responses.cancel()`), and `finally` runs idempotent `cleanup()` clearing the 15s `heartbeat` interval and `res.off("close", onClose)` (`118–126, 191–197`).
  - **No cursor / `Last-Event-ID` support** in CREOVA’s SSE route (`928–973`): it ignores `Last-Event-ID`, `after=`, and `starting_after=` query params. Reconnect always calls `agent.responses.stream(responseId, ...)` or `streamMockSnapshots(mockSession, signal)`, both of which emit a full initial snapshot first.
  - On client (`src/hooks/useAgentChat.ts:248–270`), `openStream()` does **not** distinguish deliberate switch/unmount closure from unexpected interruption unless `reachedTerminal === true` (`249`). Calling `closeStream()` on thread switch in Feature 2 must set a local intentional-close flag or detach handlers so it does not emit a `"connection_interrupted"` banner.
  - `openStream()` uses `shouldReplaceSnapshot` (`>=`, allowing equal sequence; `182`) while `reconcileResponse()` uses `shouldReplaceSnapshotOnGet` (`>`, preserving drafts on equal sequence; `331`). Neither checks `snapshot.conversationId` mismatch against the thread's `conversationId`.
  - `openStream()` has **no** cap on concurrent `EventSource` connections.
- **Vite dev proxy & SPA fallback** (`vite.config.ts:9–14`; `server/index.ts:39–49`) — *Verified in current source.*
  - Vite proxies `/api` → `http://localhost:3001` with `changeOrigin: true` (no custom SSE buffer/timeout settings).
  - SPA fallback serves `dist/index.html` for `GET` requests with `!req.path.startsWith("/api/")` — works cleanly with `?thread=<id>` or `#<id>` URL state.
- **Minor confirmed defect in `server/answerStore.ts` (`applyReconciliation`, lines `1069–1078` & `1095–1120`; `ensureTargetProtection`, lines `245–275`)** — *Confirmed defect.*
  - In `accepted -> pending_submission` (and the `!ownLock` fallback of `uncertain -> pending_submission`), when `ownKey` has no active lock and `installFallbackBlock(ownKey, ...)` fails under saturation, the code marks `rec.targetProtectionDeferred = true` and adds `rec.recordKey` to `deferredOwnerKeys`.
  - However, `hasDeferredTargetProtection()` (`184–206`) matches **only** `owner.pendingSubmissionTargetId === inputRequestId`, **not** `owner.inputRequestId === inputRequestId`. For cross-input `pending_submission` (`targetId !== rec.inputRequestId`), **`ownKey` is left unprotected**.
  - Additionally, a later successful `ensureTargetProtection(rec, targetId, t)` (`245–246`, `259–260`, `274–275`) deletes `rec.recordKey` from `deferredOwnerKeys` and clears `rec.targetProtectionDeferred`, even if `ownKey` still has no lock or fallback block.
- **`MediaCard.tsx` CDN expiry handling** (`src/components/MediaCard.tsx:21–34, 46–50`) — *Verified in current source.* Already handles broken/expired image URLs via `onError={() => setFailed(true)}` with `"This image could not be loaded (the CDN URL may have expired)."` and renders `file.urlExpiresAt` when non-null.
- **Multi-tab & rapid thread switching** — *Verified in current source.* No `storage` event listener, `BroadcastChannel`, or abort-token/request-generation counter exists anywhere in `src/`.
- **Mock vs. Live response/media behavior** (`server/mockAgent.ts:13, 171–189, 414–428, 909–946`) — *Verified in current source.*
  - Mock sessions cap at `MAX_MOCK_SESSIONS = 100`, evicting unlocked terminal sessions first, then unlocked non-terminal sessions (`isResponseLocked()` checks `activeLocks`, `fallbackBlocks`, and `deferredOwnerKeys`).
  - Mock artifacts are inline `data:image/svg+xml;charset=utf-8,...` strings (large; must **not** be saved in browser storage) with `urlExpiresAt: null`.
  - Live `ResponseSnapshot` omits raw `response.output` and forwards `url_expires_at ?? null` (`server/snapshot.ts:114`).
- **Responsive layout (static source inspection only; no browser/app run)** (`src/App.tsx:54–88`, `src/components/TurnItem.tsx:57–168`, `src/components/PendingInputCard.tsx`, `src/index.css`) — *Verified in current source; visual verification not performed.* App uses full-height flex column (`h-full flex-col`) with `max-w-4xl` scrolling `<main>` and `max-w-lg`/`max-w-xl` cards. Adding a thread list/sidebar in Feature 2 must collapse cleanly (e.g., compact drawer/bar) below `sm:`/`md:` breakpoints to avoid horizontal overflow at `390×844`.

---

## 5. Installed SDK Findings (`@fal-ai/client@1.11.0-alpha.4`)

All paths resolved under `node_modules/@fal-ai/client/src/`. *Confirmed in installed SDK client source; upstream behavior unverified.*

| API / Feature | Installed Path & Lines | Behavior in Installed Client |
| --- | --- | --- |
| `agent.responses.retrieve(id, opts)` | `agent/client.js:78–89, 116`; `agent/transport.js:109` | `GET https://fal.ai/api/agent-v2/sdk/responses/${id}`; validates envelope & ID match (`response.js:17–81`). |
| `agent.responses.stream(id, opts)` | `agent/client.js:161–239`; `agent/stream.js:21–101`; `agent/reducer.js:7–28` | Calls `snapshot(id)` first (`172`), yields it, then opens `GET /responses/${id}?stream=true&starting_after=${cursor}` (`179`). Reconnects on EOF/unknown event/gap/retryable HTTP (`[408,410,429,500,502,503,504]`), up to `maxReconnects` (default 3; CREOVA passes `3`, `reconnectDelayMs: 750`). Throws if server cursor moves backwards (`217–218`). `isAgentStopped()` halts on terminal, `waiting_for_input`, or `pending_submission` (`response.js:11–15`). |
| `agent.conversations.create/list/retrieve/update/delete` | `agent/client.js:304`; `agent/client.d.ts:37–54` | `GET /conversations`, `GET /conversations/${id}` returning `{ id, title, active_response_ids }` (`types.d.ts:252–256`). |
| `agent.conversations.items.list(id, opts)` | `agent/client.js:305`; `agent/types.d.ts:257–271` | `GET /conversations/${id}/items?cursor=&limit=1..100`, returning `AgentPage<AgentConversationItem>` where items are `type: "input" \| "answer" \| "output"` (includes user prompt text). |
| `AgentResponseView` fields | `agent/types.d.ts:141–187`; `agent/response.js:82–112` | Has `id`, `status`, `output`, `error`, `usage`, `fal.{conversation_id, phase, sequence_number, pending_input_ids, final_artifact_ids, pending_submission?}`, derived `output_text`, `artifacts`, `final_artifacts`, `pending_inputs`. **Does NOT include** user prompt text or `previous_response_id`. |
| `url_expires_at` on files | `agent/types.d.ts:71–76` | Optional `string \| null` on artifact files (`artifacts[].files[].url_expires_at`). |
| `retry` & `AbortSignal` & `timeoutMs` | `agent/transport.js:45–69, 90–157`; `request.js:30–77`; `retry.js:22–30` | `observation()` enforces a single local `timeoutMs` + `AbortSignal` deadline. CREOVA sets `retry: { maxRetries: 0 }` (`server/agentClient.ts:27`), respected by both `transport.js:138` and `request.js:59`. Aborting cancels local fetch/SSE reader only — never cancels remote execution (`stream.js:20, 47–49`). |
| **Not available in installed SDK** | `agent/client.d.ts` | No `responses.list()`, no `Last-Event-ID` header option on `responses.stream()`, no built-in client-side cache/persistence, no causal parent-input field on `fal.pending_submission` (`types.d.ts:164–168`), no dedicated signed-URL refresh endpoint (whether `responses.retrieve()` re-signs expired URLs is **unverified remotely**). |

**Important upstream-unverified items:** Remote retention window for responses/conversations, whether `responses.retrieve()` issues fresh signed media URLs after expiry, remote `Idempotency-Key` TTL, whether `conversations.items.list` returns full multi-turn history reliably on this key preset, and remote SSE `starting_after=` replay window.

---

## 6. Storage Options, Constraints, Allowlist & Redaction

### Design Options Comparison
| Option | Survives Reload | Multi-Device / Restart | Quota & Policy | Assessment |
| --- | :---: | :---: | --- | --- |
| **A. Memory only** (current) | No | No | Zero storage APIs | Loses active thread immediately on refresh; fails Feature 2 goal. |
| **B. Versioned `localStorage` metadata index + lazy `GET /api/responses/:id` hydration** *(Recommended MVP)* | Yes (same origin) | No (graceful `404` fallback) | ~5 MB rough planning limit (varies by browser); **requires explicit policy approval** to relax Feature 1 storage ban | Zero backend schema/DB needed, zero new deps, minimal stored bytes, works in both Mock and Live modes. |
| **C. URL-only (`?thread=<conversationId>`) + backend `conversations.items.list`** | Only if URL shared/kept | Potentially (Live only) | Zero browser storage APIs | **Blocked in Mock Mode** (no `conversations.items.list` mock store) and **unverified in Live Mode** (remote `items.list` endpoint behavior/permissions unverified; `POST /api/chat` doesn't expose it yet). |
| **D. Backend DB persistence** | Yes | Yes | New infra/deps | Over-scoped for prototype/time budget; violates zero-new-dependency constraint. |

### Recommended Persisted Schema & Allowlist (Option B — `schemaVersion: 1`)
Key: e.g., `creova.active_threads.v1` (single JSON document, capped).

| Persist? | Field | Rationale / Bound |
| :---: | --- | --- |
| **YES** | `schemaVersion: 1` | Reject/reset unknown versions cleanly. |
| **YES** | `activeConversationId: string \| null` | Bounded opaque ID (`<= 128` chars, safe single-line check). |
| **YES** | `threads[]` (max e.g. `10` threads, LRU by `updatedAt`) | `{ conversationId, title (truncated <= 80 chars, sanitized), createdAt, updatedAt, turns[] }` |
| **YES** | `turns[]` (max e.g. `30` turns/thread) | `{ responseId, conversationId, userPrompt (truncated <= 2000 chars, **decision required** — see §9), createdAt, lastKnownStatus, lastKnownPhase, lastSequenceNumber, isMock }` |
| **YES** *(optional)* | `pendingAnswerMeta` (if approved) | Only non-secret `{ inputRequestId, status, cooldownUntil, mode }` — **do NOT persist `submittedPayload` or free-text drafts** unless explicitly approved; `idempotencyKey` persistence is an **open decision** (see §9). |
| **NO** | `FAL_KEY` / auth headers / tokens | Secret; server-only. |
| **NO** | Signed media URLs & `urlExpiresAt` | Ephemeral/signed; re-fetch live snapshot via `GET /api/responses/:id`. |
| **NO** | Inline SVG `data:image/svg+xml` / data URIs | Huge (bloats quota fast); re-fetch from Mock Mode session via `GET`. |
| **NO** | Raw `response.output` / full `ResponseSnapshot` | Redundant, large, may carry untrusted/unredacted upstream data. |
| **NO** | Unredacted error messages / stack traces | Security/hygiene risk; keep only sanitized safe codes if any. |
| **NO** | Active `EventSource` handles / `inFlightSubmitKeysRef` | Non-serializable ephemeral runtime state. |

### Untrusted-Data & Failure Handling Requirements
- Wrap every storage read/write in `try/catch` handling `QuotaExceededError` (prune oldest thread/turn once, else fall back silently to in-memory) and private-mode `SecurityError` (fall back silently to in-memory).
- Parse with strict runtime validator using `Object.create(null)` or explicit key picklists — reject/strip `__proto__`, `constructor`, `prototype`, unknown keys, wrong types, non-finite numbers, negative/unsafe `sequenceNumber`.
- Validate restored `conversationId` and `responseId` with the same single-line opaque-ID rules (`<= 128`, no `/`, `\`, `%0A`, `%2F`, `%5C`, control chars, `.`, `..`).
- Reject unsafe URL schemes (`javascript:`, `vbscript:`, unexpected `data:` outside known mock SVG `data:image/svg+xml` returned directly by server) whenever snapshots hydrate.
- Use an injectable `StorageLike` (`{ getItem, setItem, removeItem }`) adapter in pure persistence helpers so quota/security/corruption tests run deterministically in Node without new dependencies.

---

## 7. Recovery Scenario Matrix (Mock vs. Live)

| # | Scenario | Mock Mode Behavior | Live Mode Behavior |
| ---: | --- | --- | --- |
| 1 | Refresh after active thread established | Restores thread metadata; lazy `GET /api/responses/:id` hydrates turns from `mockSessions` (if not evicted/restarted) and returns inline SVG data URL. | Same metadata restore; lazy `GET` calls `agent.responses.retrieve()` (unverified whether expired CDN URLs re-sign). |
| 2 | Reload during `POST /api/chat` before `202` | Client lost `idempotencyKey` & `responseId`; cannot detect whether mock session was created. Show honest notice / keep composer usable; do **not** auto-re-POST. | Same: cannot know if remote paid request started; zero auto-re-POST. |
| 3 | Refresh with pending question or approval | Hydrated `GET` restores `pendingInputs` (`waitingForInput: true`); user can answer fresh if no server lock exists. | Same; `expiresAt` remains server-authoritative (never client-blocked). |
| 4 | Refresh during `uncertain` answer or `pending_submission` | Server `answerStateStore` still holds lock/cooldown (if no restart). If client didn't persist `idempotencyKey`, client records external `pending_submission` with `idempotencyKey: null`, disabling retry honestly; user checks status (`GET`). If client tries new key, server returns `409 pending_submission` / `409 input_uncertain`. | Same, except live retry of `pending_submission` is **always disabled** on both frontend and backend (`server/answerStore.ts:450`, `src/lib/answerState.ts:74`). |
| 5 | Refresh during cross-input `pending_submission(B)` (no causal parent ID) | `GET` surfaces `pendingSubmission.inputRequestId = B` with no parent `A`; UI shows response-level notice & disables blind retry on `B`. Cannot infer `A`. | Identical wire-schema limitation (`fal.pending_submission` has no causal parent field). |
| 6 | SSE interruption & deliberate thread-switch abort | Deliberate switch must mark close as intentional (suppress `"connection_interrupted"` banner & `onerror` noise). Unexpected drop keeps snapshot + offers read-only `"Check status"` / `"Reconnect stream"`. | Same; closing SSE never calls `agent.responses.cancel()`. |
| 7 | Response completes while user views another thread | Background completion stays in `mockSessions`; switching back triggers lazy `GET` (or keeps bounded stream) and updates turn. | Same via `GET /api/responses/:id`. |
| 8 | Stale snapshot arrives after newer snapshot | Rejected by `shouldReplaceSnapshot` (`>=` SSE) / `shouldReplaceSnapshotOnGet` (`>` GET) using `sequenceNumber`. | Same; SDK also rejects backwards cursor on `stream()`. |
| 9 | `GET` returns `429` (120/10m/IP limiter) | Hydration stops immediately (no retry loop), preserves last successful `lastCheckedAt`, surfaces `"Status check failed"` + backoff hint. | Same. |
| 10 | `GET` returns mismatched `conversationId` | **Must add check:** reject/quarantine snapshot whose `conversationId !== turn.conversationId` rather than silently overwriting active thread ID (`useAgentChat.ts:195–196` currently overwrites `conversationId` unconditionally). | Same. |
| 11 | Backend restart, missing response, or mock eviction | `mockSessions` wiped on restart or evicted past `100` unlocked sessions → `GET` returns `404 not_found`. Render `"Session no longer available on server"` state without crashing or clearing other turns. | Restart wipes `answerStateStore` & `chatIdempotencyStore` (30m/10m in-memory); remote response may still exist (`GET 200`) or be gone (`404`). |
| 12 | Local thread delete/clear while running or holding locks/tombstones | Removes local metadata only; closes local `EventSource`. Does **not** call `cancel()` or delete server `answerStateStore` locks/tombstones (warn user clearly). | Same: warn user that clearing locally does not cancel remote jobs or spend. |
| 13 | Multiple tabs & concurrent hydration/answers | Server `answerStateStore` serializes concurrent answers (`409 input_in_flight` / `pending_submission` / tombstones). Adding a `storage` event listener keeps thread list synced; avoid cross-tab write races via latest-read-merge or single-active-thread writes. | Same server serialization; live `POST /answer` never dispatches duplicates with same lock. |

---

## 8. Minimal MVP Recommendation & Bounded Hydration / Stream Policy

Keep Feature 2 strictly scoped to **active-thread persistence + safe reconnect** (no full sidebar redesign, no uploads, no backend DB, no `conversations.items.list` integration yet):

1. **Pure persistence module (`src/lib/threadStorage.ts`)** using injectable `StorageLike`:
   - Single versioned key (`creova.threads.v1`), strict schema/type/ID validator, prototype-pollution-safe allowlist, `QuotaExceededError` pruning + `SecurityError` in-memory fallback.
   - Caps: max `10` threads, max `30` turns/thread, max `80` char title, optional `userPrompt` (see decision D2).
2. **Optional `?thread=<conversationId>` URL sync** (`history.replaceState`, validated against opaque-ID rules; falls back safely if missing locally). Compatible with existing SPA fallback (`server/index.ts:42–49`).
3. **Bounded lazy hydration:**
   - On mount (and thread switch), hydrate **only the active thread** — **not** all 10 threads eagerly (protects the `120/10m/IP` `GET` limiter).
   - Sequential or concurrency-capped (`max 2` concurrent `GET`s) hydration, **non-terminal / unhydrated turns first**, skipping turns already hydrated this session unless user clicks `"Check status"`.
   - Stop hydration queue immediately on `429` or `503 missing_api_key` (never loop).
   - Validate `snapshot.conversationId === turn.conversationId` before applying.
4. **Bounded SSE stream policy:**
   - Cap active `EventSource` connections (e.g., **max `2` active streams**, active thread only — avoids exhausting browser HTTP/1.1 connection pools, which are browser-dependent and commonly ~6 per origin).
   - Add an intentional-close `Set<string>` (or generation ref) so switching threads/StrictMode unmount closes `EventSource` cleanly **without** triggering `"connection_interrupted"` error banners.
   - Resume SSE **only** when `!snapshot.terminal && !snapshot.waitingForInput && !snapshot.pendingSubmission`.
5. **Minimal thread-control UI:** Compact switcher/clear button in `Header` or subtle bar above `<main>` that collapses cleanly at `390×844`; explicit warning before clearing an active/paused thread (`"Clears local view only — does not cancel remote tasks"`).
6. **Honest recovery defaults:** Do **not** persist `idempotencyKey` or `submittedPayload` in v1 storage; after reload, any `pending_submission` discovered via `GET` naturally appears with `idempotencyKey: null` and retry disabled until status resolves.

---

## 9. Risks & Open Decisions Requiring Explicit User Approval

### Decisions Required Before Coding Feature 2
- **D1 — Browser storage policy exception:** Approve relaxing Feature 1’s storage ban specifically for a single versioned `localStorage` metadata key (`creova.threads.v1`), while keeping `sessionStorage`, `indexedDB`, `document.cookie`, and `caches` prohibited?
- **D2 — User prompt text in `localStorage`:** Approve storing sanitized, truncated `userPrompt` (e.g., `<= 2000` chars) locally (since `GET /api/responses/:id` does **not** return prompt text), or omit prompts and display only response IDs/assistant output on reload?
- **D3 — `idempotencyKey` persistence:** Confirm keeping answer `idempotencyKey` and `submittedPayload` **out** of `localStorage` (safer, disables post-reload blind retry honestly)?
- **D4 — Fix subtle `answerStore.ts` `deferredOwnerKeys` own-key gap first?** Recommend fixing `server/answerStore.ts:184–206, 245–275, 1069–1120` (1 small targeted patch + regression test) so `accepted -> pending_submission` under dual saturation protects `ownKey` as well as `targetId`.
- **D5 — Optional `verify` script wiring:** Keep `npm run verify` as Phase 1 only, or add a separate read-only policy check allowing only `src/lib/threadStorage.ts` to reference `localStorage`?

### Key Risks
- **Mock Mode session loss on restart / 100-session eviction** → handled with clear `404` unavailable turn state, preserving local metadata until user dismisses.
- **Live CDN URL expiry after reload** → `MediaCard.tsx` already degrades gracefully; remote re-signing behavior of `responses.retrieve()` is **Not independently verified**.
- **`POST /api/chat` before `202` reload window** → unrecoverable without pre-`202` key persistence; explicitly documented rather than silently re-POSTed.
- **Multi-tab clobbering** → concurrent `localStorage` writes could overwrite another tab's turn; mitigate with read-merge-write + `storage` event listener.
- **Browser `429` exhaustion** → large persisted thread hydrating eagerly could eat the `120/10m/IP` `GET` budget; mitigated by active-thread lazy hydration + halt-on-`429`.

---

## 10. Regression Plan (Planned — Not Executed)

| # | Check | Method Tag |
| ---: | --- | --- |
| 1 | `threadStorage` schema v1 validation, unknown-version reset, `__proto__`/`constructor` stripping, opaque-ID validation, bounds (`10` threads / `30` turns / `80` title) | Pure helper (injectable `StorageLike`) |
| 2 | `QuotaExceededError` prunes oldest thread/turn once then falls back to memory; `SecurityError` falls back to memory without crashing | Pure helper (injectable `StorageLike`) |
| 3 | Allowlist serializer proves zero `FAL_KEY`, zero signed URLs/`urlExpiresAt`, zero `data:image/svg+xml`, zero raw `output`, zero unredacted errors written to storage | Pure helper |
| 4 | Snapshot `conversationId` mismatch rejection & monotonic `sequenceNumber` guard on hydrated `GET` | Pure helper |
| 5 | Hydration queue policy: caps concurrency, prioritizes non-terminal turns, halts on `429` / `503 missing_api_key` | Pure helper |
| 6 | Intentional-close flag prevents `"connection_interrupted"` banner on deliberate thread switch; stale async `GET` ignored after switch | Pure helper |
| 7 | `answerStore.ts` `accepted -> pending_submission` dual-saturation own-key protection (if D4 approved) | Backend HTTP / unit (`verify-feature1.mjs`) |
| 8 | Existing `GET /api/responses/:id` `404` / `429` / `no-store` and SSE `no-cache, no-transform` headers unchanged | Backend HTTP (`verify-feature1.mjs`) |
| 9 | Unavailable/evicted (`404`) turn state, post-reload `pending_submission` (`idempotencyKey: null`, retry disabled), clear-thread warning copy | `renderToStaticMarkup` (`verify-frontend.mts`) |
| 10 | Refresh active thread (Mock Mode), thread switch mid-stream (no error banner), paused Turn 1 preserved across reload, local clear warning, `1280×800` & `390×844` fit | Browser (Mock Mode, isolated server) |
| 11 | Multi-tab `storage` event sync + rapid-click/StrictMode double-mount hydration cancellation | Not automatable without new dependencies (jsdom/Playwright); manual browser spot-check only |
| 12 | Live `fal.ai` `responses.retrieve()` re-signing expired URLs & `conversations.items.list` permissions | Not verified (zero live calls authorized) |

---

## 11. Exact Files Likely to Change & Engineering Estimate

### Files Likely to Change (Zero New Dependencies)
- **New:** `src/lib/threadStorage.ts` — pure versioned `StorageLike` adapter, validator, allowlist, pruning, URL param helper.
- **Modify:** `scripts/verify-frontend.mts` — add pure `StorageLike` + SSR Feature 2 tests.
- **Modify:** `src/lib/types.ts` — `PersistedThread`, `PersistedStoreV1`, `ConversationTurn.unavailable?` / `hydrated?`.
- **Modify:** `src/lib/answerState.ts` — `conversationId` mismatch check helper, hydration queue helpers.
- **Modify:** `src/hooks/useAgentChat.ts` — multi-thread state map, storage read/write + `storage` listener, lazy bounded hydration, intentional-close SSE tracking, active-stream cap (`max 2`).
- **Modify:** `src/App.tsx` — compact thread switcher / clear-local-thread control with confirmation copy, URL `?thread=` sync.
- **Modify:** `src/components/TurnItem.tsx` — render `404`/evicted unavailable-turn state gracefully.
- **Optional targeted fix (if D4 approved):** `server/answerStore.ts` + regression test in `scripts/verify-feature1.mjs`.
- **Untouched:** `package.json`, `package-lock.json`, `src/components/Composer.tsx`, `docs/phase-1-report.md`, `docs/technical-audit.md`, `server/routes/chat.ts` (no new debug/fault hooks or backend DB needed).

### Engineering Estimate
- **Total focused effort:** **3.5 – 5.0 hours**
  - Pure `threadStorage.ts` + schema/security validation + D4 fix (if approved): `1.0 – 1.25h`
  - `useAgentChat.ts` multi-thread state, lazy hydration, SSE cap & intentional-close handling: `1.25 – 1.75h`
  - Minimal thread switcher / unavailable-turn UI (desktop + `390×844`): `0.5 – 0.75h`
  - Automated tests (`StorageLike` + SSR + D4) + leak scan + Mock Mode browser verification + report update: `0.75 – 1.25h`
