# CREOVA — AI Creative Studio: Technical Audit

> **Status:** Updated for Phase 1 — Tier 1 authorized.
> **Evidence key:** **Documented** = confirmed in official docs or installed `.d.ts` · **Inferred** = architectural conclusion from documented behavior · **Unverified** = not yet established by evidence.

## 1. Executive Summary & Feasibility

**Verdict: Feasible within 10–14 focused hours** if scoped tightly around the official fal Agent SDK (`@fal-ai/client`) and a single lightweight full-stack TypeScript app.

- **Key win:** The fal Agent SDK handles model selection, prompt engineering, multi-step planning, media artifact tracking, and human-in-the-loop pauses internally—removing any need to hand-wire raw image/video model endpoints for V1.
- **Biggest constraint:** The SDK is in alpha (`@fal-ai/client@1.11.0-alpha.x`, with `1.11.0` also seen on package registries `[UNVERIFIED: exact dist-tag and latest alpha patch on npm — install/check before Phase 1]`).
- **Budget reality:** Tier 1 max **5 hrs** · Tier 2 realistic estimated effort **5.5–8.5 hrs**, strict implementation timebox **7 hrs** · total coding cutoff **12 hrs** · deliverables & verification reserve **2 hrs** · overall maximum **14 hrs**. If Tier 2 exceeds its 7-hr timebox, apply the agreed cut order rather than compressing core quality or deliverables.
- **Missing input / reference note:** No `FAL_KEY` environment variable is set locally. The provided YouTube reference is a **39-second promotional overview, not a technical SDK tutorial** — use it only for UX inspiration ("Model: Auto" framing, compact progress/timing breakdown, loading placeholder cards, inline reference thumbnails, contextual follow-up chips above the composer).

## 2. Existing Workspace Assessment

| Check | Result | Implication |
|---|---|---|
| Workspace path `d:\assignment` | Empty directory | Greenfield project; no existing code/config to preserve. |
| Git repository | Not initialized (`fatal: not a git repository`) | Run `git init` at Phase 1 start; no existing changes at risk. |
| Node.js version | `v24.15.0` | Exceeds docs recommendation of **Node.js 22.22+** (`[UNVERIFIED: hard engines constraint vs recommendation in package.json]`). |
| Package managers | `npm 11.12.1`, `pnpm 10.28.0` (via `cmd /c`) | PowerShell `.ps1` execution policy blocks bare `npm`/`pnpm` commands; use `npm.cmd`/`pnpm.cmd` or adjust policy. |
| Local `.npmrc` warning | `EPERM` read warning under sandbox | Non-blocking for audit; verify during Phase 1 install. |
| Credentials (`Env:`) | No `FAL_KEY` / `OPENAI*` / `NODE*` env vars | **Required before live SDK testing:** fal API key with **`AGENT`** permission preset stored in server-side `.env` (gitignored). |

## 3. Verified fal Agent SDK Architecture

Sources: [Agent SDK Docs](https://fal.ai/docs/documentation/agent/sdk), [Quickstart](https://fal.ai/docs/documentation/agent/sdk/quickstart), [llms.txt](https://fal.ai/docs/llms.txt) (Configuration, Conversations, Responses & recovery, Plans, Media & costs, Errors & troubleshooting pages).

| Area | Verified SDK Behavior | Notes / `[UNVERIFIED]` |
|---|---|---|
| **Package & init** | `import { createFalClient } from "@fal-ai/client"; const agent = createFalClient({ credentials, retry: { maxRetries } }).agent;` | Alpha docs show `@fal-ai/client@1.11.0-alpha.4` (`alpha.6` & `1.11.0` also indexed). Verify exported `.agent` namespace on installed version `[UNVERIFIED]`. |
| **Auth** | `FAL_KEY` env var or `credentials` option; `Authorization: Key <key_id>:<key_secret>` with **`AGENT`** permission preset. | Never expose `FAL_KEY` in browser code. |
| **Conversations** | `agent.conversations.create({ title }?)`, `.list()`, `.retrieve(id)`, `.update(id, { title })` (max 120 chars), `.delete(id)`, `.items.list(id, { cursor, limit })`. | Multi-turn requests pass **either** `conversation: string` (`response.fal.conversation_id`) **or** `previous_response_id: string` (mutually exclusive). |
| **Submitting & streaming** | `agent.run()` (polls until stopped), `agent.stream()` (real-time snapshots), `agent.responses.create()`, `.retrieve(id)`, `.wait(id)`, `.stream(id)`, `.cancel(id)`. | **Critical:** `agent.stream()` / `responses.stream()` yield **full response snapshots**, not token deltas. Replace UI state per chunk—do not append `output_text`. |
| **Status & phases** | `response.status`: `"queued" \| "in_progress" \| "completed" \| "incomplete" \| "failed" \| "cancelled"`. `response.fal.phase`: `"queued" \| "running" \| "waiting_for_input" \| "cancelling" \| "finished"`. | SDK helpers: `isAgentTerminal(response)`, `isAgentStopped(response)`. |
| **Questions & approvals** | When `fal.phase === "waiting_for_input"`, `response.pending_inputs` (`AgentInputRequest[]`) holds questions/approvals. Resume via `agent.responses.answer(responseId, { target: { item_id, revision }, accepted_answers })`, then `.stream()`/`.wait()`. | Full discriminated schema of all `AgentInputRequest` variants (text vs choice vs approval) must be inspected from installed `.d.ts` `[UNVERIFIED]`. |
| **Plans & controls** | Multi-step plans return numbered step cards with model chip (or empty for Auto), reason, and optional approval checkpoints. `fal: { on_ambiguity: "ask", generation_settings_overrides: { reviewBeforeGenerating, preferences: { aspect_ratio } } }`. | Overriding `generation_settings` requires feature access; unavailable controls return `403`. |
| **Media attachments** | Input content items: `{ type: "input_image", image_url }`, `{ type: "input_file", file_url, mime_type }`, `{ type: "fal.input_artifact", artifact_id }`. Outputs appear as `fal.artifact` in `response.artifacts` (`agent.artifacts.retrieve(id, { revision }?)`); active steps appear as `fal.operation`. | Upload local files via `fal.storage.upload(file)` -> CDN URL (`https://v3b.fal.media/...`). Whether `AGENT` key preset alone permits `storage.upload` is `[UNVERIFIED]`. |
| **Recovery & options** | `AgentRequestOptions`: `timeoutMs`, `idempotencyKey`, abort signal. Timeout stops local waiting only; remote task may keep running. Reconnect via `responses.stream(responseId)` or `responses.retrieve(responseId)`. | Exact retry backoff defaults inside `@fal-ai/client` `[UNVERIFIED]`. |

## 4. Model Routing & Media-Generation Strategy

| Capability Type | Who Handles It | Details |
|---|---|---|
| **SDK-managed (use in V1)** | fal Agent SDK | Intent parsing, model selection (Auto or model chip on plan step), prompt drafting, image generation, image editing, video generation, image-to-video, follow-up refinement via `fal.input_artifact`, multi-step plan orchestration, error diagnostics. |
| **Developer-configured (build in V1)** | Our backend + UI | Passing `FAL_KEY` securely, `on_ambiguity: "ask"` / `reviewBeforeGenerating`, handling `fal.storage.upload` (or safe local-to-CDN upload relay), rendering `fal.artifact` media & `fal.operation` progress, persisting active `conversation_id` + `response.id`, enforcing timeouts/rate limits/size checks. |
| **Direct model APIs (do NOT use in V1)** | N/A | Do **not** replace or bypass `createFalClient().agent` with `fal.subscribe("fal-ai/flux/...")`. Manual model selection/routing is explicitly deferred to V2. |

- **Limitations to know:** Agent model availability and account-level feature gates (`generation_settings_overrides`) depend on Early Access account state `[UNVERIFIED: exact list of models the Agent routes to]`. Image editing and image-to-video are expressed naturally in conversation with an attached `input_image` or prior `fal.input_artifact`—no custom endpoint wiring needed.

## 5. Media Storage & URL Expiration Findings

- **How media is returned:** Completed outputs are `fal.artifact` entries (`id`, `revision`, `kind`: `media | file | data | composition`, `files[]`). Each file includes `role`, `url`, `mime_type`, and an **optional URL expiry** field.
- **Expiration:** Uploaded and generated files live on fal CDN (`v3b.fal.media`). Retention can be configured via `X-Fal-Object-Lifecycle-Preference` (`expiration_duration_seconds`, `initial_acl`) or Platform Storage defaults (`/storage/settings`). **Once expired, URLs cannot be downloaded or reused as references.**
- **Default TTL:** Exact default expiration window for Agent-created artifacts and `storage.upload` objects when no lifecycle header is sent is **`[UNVERIFIED]`**. Request JSON payloads in Recent History default to **90 days** (`X-Fal-Store-IO: 0` disables it).
- **Consequences for V1 persistence & refresh:**
  1. For short-lived demo/refresh recovery (active thread), persisting `{ conversationId, activeResponseId, lastSnapshot }` in `localStorage` **or** reloading items via `agent.conversations.items.list(conversationId)` + `agent.artifacts.retrieve(id)` works **without** extra S3/R2 storage—as long as the fal CDN URL has not expired.
  2. Always surface the file's optional expiry metadata (if present) and show a friendly "Media link expired — regenerate or download earlier" fallback if an `<img />`/`<video />` fails to load (`onError`).
  3. **Download-or-copy to own persistent object storage (S3/R2/Vercel Blob)** is **not required for V1**, but **is required for durable long-term archival in V2** (see Advanced Asset Management).

## 6. Recommended Application Architecture

A **single TypeScript monorepo/app using Express + React/Vite** (or **Next.js App Router** — see §7). Because `@fal-ai/client` already runs server-side with `FAL_KEY`, our backend exposes **thin domain endpoints** rather than an open raw proxy:

```text
Browser (React + Vite + TS)
  ├── POST /api/chat            -> validates input, creates/continues agent task, streams snapshots via SSE
  ├── GET  /api/responses/:id/stream -> resumes live snapshot stream after refresh (SSE)
  ├── GET  /api/responses/:id   -> retrieves single response snapshot (polling fallback / recovery)
  ├── POST /api/responses/:id/answer -> forwards pending_inputs answer/approval + resumes stream
  ├── POST /api/responses/:id/cancel -> cancels active task
  ├── POST /api/upload          -> validates MIME/size, uploads to fal.storage.upload(), returns URL
  └── GET  /api/conversations/:id -> reloads active thread items & artifacts on refresh
        │
        ▼  (Server-only FAL_KEY, AGENT preset, rate limiter, upload limits, timeouts)
  @fal-ai/client -> createFalClient().agent  ──▶  https://fal.ai/api/agent-v2/sdk
```

**Why domain endpoints over raw `proxyUrl`:**
1. Enforces strict request validation, prompt length caps, upload MIME/size limits, and rate limiting **before** touching fal credits.
2. Prevents a public caller from forwarding arbitrary Agent actions (e.g., deleting conversations or overriding expensive settings).
3. Official docs note `proxyUrl` must support Agent paths (`https://fal.ai/api/agent-v2/sdk`) and streaming; whether `@fal-ai/server-proxy` supports those alpha paths out-of-the-box is **`[UNVERIFIED]`**.

## 7. Stack & Deployability Comparison

| Criterion | **Option A: React + Vite + TS + Node/Express** | **Option B: Next.js App Router (single app)** |
|---|---|---|
| Official SDK compatibility | Full (Node `v24.15.0` calls `createFalClient().agent` directly). | Full (Route Handlers call `createFalClient().agent`; Quickstart itself uses standalone Node/`tsx`, not Next.js). |
| Development speed (10–14 hrs) | Fast; zero SSR/RSC/hydration surprises. Slightly more boilerplate (2 scripts or Vite proxy). | Fast single `package.json`, built-in `/api/*` routes; minor Next.js caching/streaming gotchas. |
| Complexity | Very low & transparent—easy to trace SSE & Express middleware. | Moderate (App Router conventions, body-size limits on uploads). |
| API key security | Strong (`FAL_KEY` only in Express process). | Strong (`FAL_KEY` only in server Route Handlers). |
| Streaming & async tasks | Excellent—long-lived Node process handles SSE streams cleanly with no serverless timeout caps. | Good locally; **risk on Vercel Hobby** if generation streams exceed serverless execution timeouts. |
| Deployment | Single Node host (Render/Railway/Fly.io) serving Express API + built Vite `dist/`. | One-click Vercel, but long video SSE streams risk platform timeouts `[UNVERIFIED]`. |
| Interview explainability | Highest: clean HTTP/SSE boundary, zero framework magic. | Good, but mixes framework lifecycle with SDK lifecycle. |
| 10–14 hr suitability | **Best fit** | Solid fallback if deploying strictly on Vercel. |

**Recommendation: Option A (React + Vite + TypeScript + Node.js/Express)** — simplest mental model, zero serverless SSE timeout risk during slow video generation, serves static `dist/` from the same Express server in production (single deployable service), and easiest to explain line-by-line in an interview. *(Note: official Quickstart shows only a standalone CLI script `npx tsx agent.mts`, not a full web framework template.)*

## 8. V1 Implementation Plan (Reconciled 10–14 hr Budget)

| Allocation | Limit / Estimate |
|---|---:|
| Tier 1 implementation | **5 hrs maximum** |
| Tier 2 realistic feature effort | 5.5–8.5 hrs (estimate) |
| Tier 2 strict implementation timebox | **7 hrs maximum** |
| Total coding cutoff | **12 hrs** |
| Deliverables & verification reserve | **2 hrs** |
| Overall project maximum | **14 hrs** |

*(Do not assume an 8.5-hr Tier 2 scope fits in 7 hrs; apply §9 cut order if Tier 2 approaches its timebox.)*

### Tier 1 — Must Ship First (`4–5 hrs`, max `5 hrs`)
Goal: smallest working natural-language -> real Agent SDK -> streamed progress -> rendered media -> graceful failure loop.
1. **Scaffold & Git (`0.5 hr`):** `git init`, Vite+React+TS client, Express+TS server, `.env.example`, startup check for `FAL_KEY`.
2. **Backend Agent wiring (`1.5 hrs`):** `createFalClient().agent`, `POST /api/chat` SSE snapshot relay, `GET /api/responses/:id`, safe error mapper (`401/403/409/429/5xx`).
3. **Minimal Chat UI (`1.5 hrs`):** Single-screen workspace, prompt input, live snapshot replacement, status indicator (`queued` / `running` / `failed`), render basic `<img>` or `<video controls>` from `fal.artifact`.
4. **Live smoke test (`0.5–1.5 hrs`):** Verify **1 real image generation** end-to-end + error path (bad/missing key via mock/env check).

### Tier 2 — Conditional on Remaining Time (Priority Order, Sum `5.5–8.5 hrs`, Cap at 12 hrs total)
| Priority | Feature | Est. | Rationale |
|---:|---|---:|---|
| 1 | **Basic text-based agent questions & approvals** | `1.0 hr` | Required right after Tier 1 passes; handles `waiting_for_input`, `pending_inputs`, `responses.answer()`. |
| 2 | **Second generation modality (video or image)** | `1.0–1.5 hrs` | Completes both image + video outputs via Agent intent routing. |
| 3 | **Active-thread persistence** | `0.5–1.0 hr` | Save `conversationId` + `activeResponseId` in `localStorage`; recover thread/in-flight task on refresh via `responses.stream(id)` / `conversations.items.list`. |
| 4 | **Image upload & image editing** | `1.0–1.5 hrs` | Validate MIME/size, upload via `fal.storage.upload`, send `input_image` (or reuse `fal.input_artifact`). |
| 5 | **Better generation progress & error recovery** | `0.5–1.0 hr` | Cancel button (`responses.cancel`), human-readable `fal.operation` labels, safe reconnect vs new-generation retry UX. |
| 6 | **Image-to-video workflow** | `1.0–1.5 hrs` | Split dependency: **uploaded-image-to-video** depends on image upload (Tier 2 #4); **animating an agent-generated image** via `fal.input_artifact` is separate and does not inherently require upload support. |
| 7 | **Polished image cards & video player** | `0.5–1.0 hr` | Aspect-ratio framing, download button, subtle metadata (role, expiry notice). |

*(Total if all 7 ship: `9.5–13.5 hrs` coding -> stop adding features at **12 hrs**.)*

## 9. Explicit Feature Cut Order

If SDK friction or setup pushes coding toward the 12-hr cutoff (or Tier 2 toward its 7-hr timebox), cut in this exact order:

1. **Image-to-video workflow** (Tier 2 #6). *(Note: if image upload/editing #4 is cut, **uploaded-image-to-video** must also be cut; animating a previously generated image via `fal.input_artifact` is a separate dependency.)*
2. **Image editing / image upload** (Tier 2 #4). *(Also forces cutting uploaded-image-to-video.)*
3. **Active-thread persistence (beyond current in-memory session)** (Tier 2 #3).
4. **Secondary UI polish** (Tier 2 #7) — **cutting this leaves basic Tier 1 `<img>` and `<video controls>` rendering intact.**

**Never cut:** real `@fal-ai/client` Agent SDK integration · working request-to-result flow · basic questions/approvals (Tier 2 #1, if SDK supports cleanly) · graceful error handling · ability to explain every core file.

## 10. Prioritised V2 Roadmap (User-Value Order)

*(Copy-ready for README and one-page write-up.)*

1. **Full conversation history (list, reopen, start new threads):** Lets users organize multiple creative projects and return to earlier ideas without losing prior work.
2. **Advanced asset management (persistent cloud storage + gallery):** Saves generated images and videos outside expiring CDN URLs so users never lose finished creative assets.
3. **User login and authentication:** Enables private workspaces, per-user rate/spend limits, and safe multi-user public deployment.
4. **Video uploads:** Unlocks video editing, restyling, and extension workflows for users starting from existing footage.
5. **URL attachments:** Lets users paste a product page or reference link directly instead of manually downloading and re-uploading source images.
6. **Saved reusable creative skills:** Helps repeat creators maintain consistent brand style, camera language, and campaign guidelines across generations.
7. **OpenUI approval forms:** Replaces plain-text confirmation prompts with rich visual step editors and parameter pickers for faster review.
8. **Advanced model selection for image and video:** Gives power users manual control over quality, speed, and cost trade-offs when Auto routing is not enough.
9. **Audio generation:** Adds voiceovers, music, and sound effects so users can produce complete multimedia scenes in one workspace.
10. **3D generation:** Expands the studio to product mockups and interactive 3D scenes for specialized design workflows.

## 11. First-Time UX Plan

Inspired by `fal.ai/agent`, `pollo.ai/agent`, and the 39-second promotional overview video (UX inspiration only — not technical documentation): *"Model: Auto"* static framing, compact progress presentation, loading placeholder cards, inline reference thumbnails (Tier 2), and contextual follow-up chips above the composer that only populate text. **No marketing landing page**—open directly into the creative studio.

1. **Initial empty state:** Clean header (`CREOVA` + subtle "AI Creative Studio" subtitle + reset/new-turn control once active), centered welcome line ("Describe an image or video to create or edit"), and composer immediately usable at bottom.
2. **Starter prompts (3–4 clickable chips):**
   - *"Create a minimalist studio product photo of a matte ceramic coffee mug."* (image)
   - *"Generate a 5-second cinematic slow-pan video of neon rain on Tokyo asphalt."* (video)
   - *"Upload a product image and place it on a sunlit marble counter."* (upload/edit hint)
   - *"Help me plan a 2-shot launch visual for wireless headphones."* (shows agent questioning/planning)
3. **Chat workspace:** Single scrollable thread; Enter sends (Shift+Enter newline); send button disables while creating/submitting to prevent double-charges; inline image-attach button (V1 Tier 2 #4).
4. **Agent responses & approvals:** Streamed assistant text rendered cleanly (snapshot-replaced); `pending_inputs` renders as a highlighted inline card with question text, quick-reply buttons when choices exist, and a text input + Submit/Approve/Cancel actions.
5. **Image results:** Rounded card with responsive preview, subtle "Image" badge, download link, and quick *"Animate this"* / *"Refine"* hint (populates composer using `artifact_id`—never auto-generates).
6. **Video results:** Native `<video controls playsInline preload="metadata">` player with poster/fallback frame, download link, and clear error message if CDN URL fails/expires.
7. **Live progress:** Distinct status pill/stepper mapped from `status` + `fal.phase` + `fal.operation` (e.g., *Queued → Planning → Generating media → Waiting for your input → Done*), plus a Cancel button while running.
8. **Failures:** Non-destructive inline error card explaining *what happened*, *whether credits may have been used*, and *safe next action* ("Reconnect", "Edit & Retry", or "Check API key/balance").

## 12. Failure & Recovery Matrix

| Scenario | Cause | Native SDK Support | App Must Implement | User Sees | Retry Safe? | Limitations |
|---|---|---|---|---|---|---|
| **Page refresh during generation** | Tab closed/reloaded while server task runs | Task continues server-side; `responses.stream(id)` / `responses.retrieve(id)` reconnects | Persist `activeResponseId` + `conversationId` in `localStorage`; auto-reconnect on mount | "Reconnecting to your generation…" then live state | Yes (read/reconnect only; never re-POST) | Lost if user clears browser storage. |
| **Stalled generation task** | Slow model/queue or hung network | `timeoutMs` option aborts *local* wait only; `responses.cancel(id)` stops remote task | Set bounded server timeout (e.g. 5 min), surface Cancel button, allow status check | "Still working longer than usual" + Check Status / Cancel | Check status = Yes; new task = Paid | Cancel is best-effort; partial work may already be billed. |
| **Invalid upload** | Wrong MIME/extension or corrupt file | Agent rejects unreadable/unsupported asset | Client + server magic-byte/MIME allowlist (`png/jpeg/webp`), strict validation before `storage.upload` | "Please upload a PNG, JPG, or WebP image." | Yes (after selecting valid file) | Exact Agent-accepted MIME list `[UNVERIFIED]`. |
| **Oversized upload** | File exceeds app/endpoint cap | JS SDK chunks >90 MB to CDN; REST proxy cap ~4.5 MB on serverless | Enforce **10 MB** image cap in UI + Express (`multer` limit) | "Image must be under 10 MB." | Yes (with smaller file) | Keeps memory/bandwidth safe on small hosts. |
| **Missing API key** | `FAL_KEY` unset | Fails auth / missing credentials | Startup check + health endpoint flag (never leak key value) | "Server is missing fal API configuration. Contact admin." | No (fix env first) | Fails fast before user submits prompt. |
| **Invalid API key** | Bad/revoked key or missing `AGENT` preset | HTTP `401` / `403` | Map `401/403` to config/auth error; do **not** auto-retry | "Authentication failed. Verify your fal key permissions (`AGENT`)." | No | Exact SDK error shape `[UNVERIFIED — inspect live]`. |
| **Insufficient fal credits** | Balance below lock threshold | HTTP `403` (`User is locked. Reason: TOP_UP.`) `[UNVERIFIED if identical on Agent API]` | Detect `403` + `TOP_UP`/balance message; halt retries immediately | "Your fal account is out of credits. Top up to continue." | No (top up first) | No built-in spend pre-check in Agent SDK `[UNVERIFIED]`. |
| **Network interruption** | Drop during submit, answer, or stream | `idempotencyKey` on `AgentRequestOptions` for safe start/answer retries; `responses.stream(id)` for reads | Generate UUID `idempotencyKey` per user submit; reconnect stream before offering manual retry | "Connection lost — reconnecting…" or "Retry safely" | **Reconnect/same-key retry = Yes**; new key = Paid duplicate | Idempotency TTL documented as 10 min on platform REST APIs; exact Agent API TTL `[UNVERIFIED]`. |

## 13. fal Credit & Cost Protection Strategy

### A. Development Testing (Zero Wasted Credits)
- **Zero real calls during UI/state dev:** Build a toggleable `MOCK_AGENT=true` mode in Express that emits recorded/synthetic SSE snapshots covering: normal text, `waiting_for_input` question/approval, `in_progress` operation, completed image, completed video, expired URL, `403 TOP_UP`, `429`, and stream drop.
- **Cheapest live verification:** Ask for **small, single, short** outputs (e.g., *"1 simple square draft image of a blue mug"* and *"1 short 3–5s low-complexity video"*). Agent picks models dynamically—exact cheapest endpoint pricing can be queried via `GET https://api.fal.ai/v1/models/pricing` `[UNVERIFIED: Agent doesn't expose a documented "cheapest mode" flag]`.
- **Minimum real calls needed to verify V1:**
  - **Call 1:** Text-to-image (Tier 1 gate).
  - **Call 2:** Ambiguous prompt with `on_ambiguity: "ask"` / `reviewBeforeGenerating` (Tier 2 #1 — questions/approvals; cancel or approve only 1 image if desired).
  - **Call 3:** Text-to-video (Tier 2 #2 — short duration).
  - **Call 4:** Image upload + edit (Tier 2 #4 — simple edit).
  - **Call 5 (optional):** Image-to-video reusing Call 1/4 artifact (Tier 2 #6).
  - Total live budget: **~3–5 short calls** for full V1 verification.

### B. Retry & Cost Protection
- **Disable auto-retry on `POST /api/chat`** for non-idempotent failures (`400/401/403/422`). Bound `@fal-ai/client` `retry.maxRetries` to `2`–`3` and respect `429` backoffs.
- **Client-side submit lock + server `idempotencyKey`:** Each click of Send creates one UUID; double-clicks and lost-ACK retries reuse the same key.
- **Explicit UX split:** Label stream recovery as **"Reconnect"** (free read) vs starting over as **"Generate again (uses credits)"** (new paid task).
- **Avoid accidental multi-asset blowups:** Default `on_ambiguity: "ask"` or approval gate (`reviewBeforeGenerating: true` if permitted on account) before expensive multi-step/video plans.

## 14. Public Deployment Security Recommendations

Since authentication is deferred to V2, **minimum mandatory safeguards** before sharing a public URL:

1. **Server-only `FAL_KEY`:** Never embed in Vite `VITE_*` vars, never log headers/keys, and confirm `.env` is in `.gitignore`. Use an API key scoped to **`AGENT`** with a **spend limit / low prepaid balance** in fal Billing as a hard financial circuit-breaker.
2. **No raw proxy:** Expose only our validated `/api/*` endpoints with prompt max length (e.g., 1,500 chars), strict JSON schema validation, and MIME/size limits (`10 MB`, images only).
3. **Rate limiting & concurrency caps:** Add `express-rate-limit` (e.g., max 5 generations / 10 min per IP, plus a **global daily/session cap** and `max 1 active run per client` token) to stop flooding and credit drain.
4. **Origin & CORS lock:** Restrict CORS to the deployed frontend origin (same-origin in production when Express serves `dist/`).
5. **Security headers & body limits:** Use `helmet`, strict `express.json({ limit: "256kb" })`, and `multer` file-size/type enforcement.
6. **Practical assignment advice:** For a demo URL sent to reviewers, optionally add a simple shared access passcode env var (`DEMO_ACCESS_CODE`) or keep public links rate-capped tightly and monitor fal dashboard balance.

## 15. Interview-Readiness Concepts

Must be able to explain deeply during the engineering review:

1. **Snapshot streaming (`agent.stream()` / `responses.stream()`) vs token streaming:**
   - *Meaning:* Each yielded event is a **full response state snapshot**, not an incremental delta.
   - *Why it matters:* Appending `output_text` duplicates text; replacing state makes UI updates idempotent and simplifies reconnects.
   - *Where:* Express SSE relay + React chat reducer.
   - *Likely question:* "Why did you replace the message object on every SSE event instead of concatenating chunks?"
2. **Asynchronous server-side execution & recovery (`response.id`, `timeoutMs`, `responses.stream(id)`):**
   - *Meaning:* Local timeouts/disconnects stop *observation*, not remote Agent execution.
   - *Why it matters:* Prevents orphaned paid jobs and duplicate submissions after a browser refresh.
   - *Where:* `localStorage` active-thread state + `GET /api/responses/:id/stream`.
   - *Likely question:* "What happens if the user refreshes mid-video generation? Does it charge them twice?"
3. **Human-in-the-loop state machine (`fal.phase === "waiting_for_input"`, `pending_inputs`, `responses.answer()`):**
   - *Meaning:* Execution pauses cleanly until the app submits structured answers targeting `{ item_id, revision }` (with `409` conflict protection on stale revisions).
   - *Why it matters:* Powers clarifying questions and approval checkpoints before expensive generation runs.
   - *Where:* Inline approval card + `POST /api/responses/:id/answer`.
   - *Likely question:* "How do you distinguish a paused agent waiting for input from a completed or stalled task?"
4. **Artifact references (`fal.artifact` & `fal.input_artifact`) + expiring URLs:**
   - *Meaning:* Outputs are versioned artifact objects with optional URL expiry; passing `artifact_id` chains edits/image-to-video without re-uploading bytes.
   - *Why it matters:* Enables coherent multi-turn iteration and explains why V2 needs persistent cloud storage.
   - *Where:* Media card rendering & follow-up refinement inputs.
   - *Likely question:* "Why don't you re-upload the generated image when the user asks to edit it or animate it?"
5. **Idempotency keys (`idempotencyKey`) & `409` revision conflicts:**
   - *Meaning:* Distinguishes safe retries after lost acknowledgements from new paid generations, and handles optimistic concurrency on plans/history.
   - *Why it matters:* Protects limited fal credits under flaky networks.
   - *Where:* `POST /api/chat` and `POST /api/responses/:id/answer`.
   - *Likely question:* "How do you handle a network drop right after the user clicks Send?"

**Defensible architectural decisions:** Express + Vite over Next.js (SSE longevity & explainability) · thin domain endpoints over open `proxyUrl` (security & spend control) · deferring auth/history/cloud storage to V2 (10–14 hr budget prioritization) · snapshot mock mode for credit-safe testing.

## 16. Main Technical Risks & Evidence Classification

| Claim / Area | Classification | Current Evidence Status |
|---|---|---|
| `createFalClient().agent` & `agent.responses.*` | **Documented** (verify `.d.ts` after install) | Listed in official Agent SDK docs; confirm exact alpha signatures locally. |
| Snapshot streaming (`output_text` full replacement) | **Documented** | Official responses/recovery docs state each chunk yields a full snapshot. |
| SDK reconnect & response retrieval (`responses.stream(id)` / `.retrieve(id)`) | **Documented** (live test pending) | Remote task persists across local disconnects; exact live behavior pending `FAL_KEY`. |
| SDK idempotency guarantees & TTL on Agent API | **Unverified** | `idempotencyKey` option documented; 10-min TTL only documented on platform REST APIs. |
| `403 TOP_UP` behavior on Agent API | **Unverified** | Documented for platform model APIs; not yet confirmed as universal Agent API credit error. |
| `fal.storage.upload()` under `AGENT` preset | **Unverified** | Preset scope for CDN uploads not explicitly confirmed in searched Agent docs. |
| Generated & uploaded CDN URL expiry default | **Unverified** | Optional expiry field documented; exact default TTL without lifecycle header unconfirmed. |
| Single-process idempotency map behavior | **Inferred** | App-level protection only; does not survive restarts or multi-instance scaling. |

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| **Alpha SDK API drift** (`@fal-ai/client@alpha` types differ from docs snippets) | High | High | Inspect installed `.d.ts` immediately in Phase 1 before writing wrappers; pin exact package version. |
| **Missing `AGENT` key / zero credits** | Medium | Blocker | Confirm key preset & prepaid balance before live smoke tests; develop UI against mock mode first. |
| **`storage.upload` scope mismatch** with `AGENT` key preset | Unknown `[UNVERIFIED]` | Medium | Test upload early in Tier 2 #4; fall back to cut order if blocked. |
| **Slow video generation / timeouts** | High | Medium | Use `responses.stream(id)` reconnect + Cancel UI + generous SSE heartbeat/timeout on Express. |
| **Time overrun into deliverables** | Medium | High | Strict 12-hr coding cutoff; apply cut order ruthlessly. |
| **Windows PowerShell script block** (`npm`/`pnpm`) | Confirmed | Low | Use `npm.cmd`/`pnpm.cmd` in scripts/README notes. |

## 17. Final Recommended Project Folder Structure

```text
d:\assignment/
├── docs/
│   ├── technical-audit.md        # This audit
│   └── product-writeup.md        # One-page write-up (deliverable)
├── src/                          # React + Vite frontend
│   ├── components/
│   │   ├── ChatThread.tsx
│   │   ├── Composer.tsx
│   │   ├── EmptyState.tsx        # Starter prompts
│   │   ├── PendingInputCard.tsx  # Text questions & approvals (Tier 2 #1)
│   │   ├── MediaCard.tsx         # Image card / <video controls>
│   │   └── StatusBanner.tsx      # Phase progress, cancel, errors
│   ├── hooks/
│   │   └── useAgentChat.ts       # SSE reader, snapshot replacement, reconnect
│   ├── lib/
│   │   └── types.ts              # Shared UI/API types
│   ├── App.tsx
│   └── main.tsx
├── server/                       # Express + TypeScript backend
│   ├── agentClient.ts            # createFalClient().agent singleton + env check
│   ├── mockAgent.ts              # Credit-free SSE mock simulator
│   ├── routes/
│   │   ├── chat.ts               # /api/chat, /api/responses/*
│   │   └── upload.ts             # /api/upload (MIME/size validated)
│   ├── middleware/
│   │   ├── rateLimit.ts
│   │   └── errorHandler.ts       # 401/403/409/429/5xx normalizer
│   └── index.ts                  # Express entry (serves dist/ in prod)
├── .env.example                  # FAL_KEY=, MOCK_AGENT=, PORT=
├── .gitignore                    # .env, node_modules, dist
├── package.json
├── tsconfig.json
├── vite.config.ts
└── README.md
```

## 18. Acceptance Criteria for Finished Product

- [ ] Opens directly into the usable CREOVA creative studio (no marketing landing page).
- [ ] First-time user understands capabilities via empty state + starter prompts and generates a result without guidance.
- [ ] Uses real official `@fal-ai/client` Agent SDK (`createFalClient().agent`)—not direct model endpoint calls.
- [ ] Natural-language request triggers streamed snapshot updates with visible task status/phase.
- [ ] Displays at least one real generated image or video end-to-end (both modalities if Tier 2 #2 ships).
- [ ] Handles `waiting_for_input` questions/approvals gracefully if Tier 2 #1 ships.
- [ ] Failures (missing/bad key, low credits, bad upload, timeout, network drop) display clear, actionable UI messages—no silent hangs or blank screens.
- [ ] `FAL_KEY` is strictly server-side, never committed, and protected by `.env.example`, validation, and rate limits.
- [ ] Clean Git repository with complete `README.md`, one-page write-up, clear V1/V2 lists, and tested clean-clone setup instructions.
- [ ] Developer can clearly explain the 5 core SDK concepts in §15 during the review call.
