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

## 19. Phase 2 — Tier 2 Readiness Audit (Feature 1: Agent Questions & Approvals)

> **Audit timestamp (UTC):** `2026-12-24T09:46:52Z` | **Mode:** Strictly read-only static inspection (zero API calls, zero credits, zero source edits, zero web search).
> **SDK verified:** `@fal-ai/client@1.11.0-alpha.4` (`node_modules/@fal-ai/client/package.json:4`, pinned in `package.json:23` & `package-lock.json:11`).
> **Baseline:** `d5a6faa Complete Phase 1 Tier 1 baseline`; pre-existing dirty file `docs/phase-1-report.md` (30,292 bytes, SHA-256 `27B6F7D7C583DB9692524654C03F14FB0FBBE620B4B1340D66E39CE203970329`, untouched); `docs/technical-audit.md` started clean (35,430 bytes, SHA-256 `07A55BDC46A9123930E672A4ED354F8695196BC6D0A493BCDB76E1BD285FB2DE`). `node_modules/` and `dist/` are gitignored and absent from `git status --short`. Attempt 5's historical key preset remains **pending developer confirmation** (not assumed).

### 19.1 Exact Installed Agent SDK Contract (`@fal-ai/client@1.11.0-alpha.4`)

| Area | Finding | Source & Evidence Tag |
|---|---|---|
| **Response view & `pending_inputs`** | `AgentResponseView` extends `AgentResponse` with getters `output_text`, `artifacts`, `final_artifacts`, `pending_inputs: AgentInputRequest[]`. Envelope validator requires every `fal.pending_input_ids` entry to match an output item with `type === "fal.input_request"`, `status === "pending"`, and `kind` in `["clarification", "approval"]`. | `src/agent/types.d.ts:182-187` `[VERIFIED .d.ts]`, `src/agent/response.js:64-80,106-110` `[VERIFIED .js]` |
| **`AgentInputRequest` variants** | Base: `{ id, type: "fal.input_request", status: "pending"\|"answered"\|"rejected"\|"expired"\|"cancelled", prompt, expires_at? }`. **Clarification:** `kind: "clarification"`, `questions: AgentQuestion[]` (`{ id, text, multiple: boolean, options: { id, label, description? }[], allow_text: boolean }`). **Approval:** `kind: "approval"`, `target: { item_id, revision }`, `accepted_answers: ("approve"\|"reject")[]`. Re-exported at package root via `src/agent/index.d.ts:8` & `src/index.d.ts:3`. | `src/agent/types.d.ts:80-108` `[VERIFIED .d.ts]` |
| **`AgentAnswer` payload** | Discriminated union on `kind`: `{ kind: "answers", answers: { question_id, selected_option_ids: string[], text?: string }[] }` OR `{ kind: "approval", decision: "approve"\|"reject" }`. | `src/agent/types.d.ts:109-119` `[VERIFIED .d.ts]` |
| **`responses.answer()`** | Signature: `answer(id, { input_request_id, answer: AgentAnswer }, options?) => Promise<AgentResponseView>`. Runtime: `POST /responses/${segment(id)}/input` with `Idempotency-Key` header via `mutationKey(options)`. Throws `AgentProtocolError` if returned `view.id !== id`. | `src/agent/client.d.ts:19-22` `[VERIFIED .d.ts]`, `src/agent/client.js:90-101,130-134` `[VERIFIED .js]` |
| **Separate decline / batch answer** | No separate `decline()`/`reject()` method; rejection uses `decision: "reject"`. No batched multi-input answer API — single `input_request_id` per call. | `src/agent/client.d.ts:19-23` `[NOT PRESENT in 1.11.0-alpha.4]` |
| **Retry under `maxRetries: 0`** | `createFalClient({ retry: { maxRetries: 0 } })` overrides default `maxRetries: 3` (`src/retry.js:24`). `transport.js:118` passes `retry: { maxRetries: 0 }` to `dispatchRequest` (`src/request.js:59` runs loop once); `transport.js:138` checks `attempt >= config.retry.maxRetries` (`0 >= 0` -> throws after 1st attempt). | `src/config.js:56-58`, `src/agent/transport.js:109-142`, `src/request.js:59-74` `[VERIFIED .js]` |
| **Lifecycle & stream resumption** | Answering updates the **same `responseId`** (`view.id !== id` throws). `responses.stream(id)` fetches `snapshot(id)` first, then `GET /responses/${id}?stream=true&starting_after=${cursor}` (`maxReconnects` default `3` on `[408,410,429,500,502,503,504]`). `reduceAgentEvent` drops `sequence_number <= current.fal.sequence_number` (prevents duplicate replay). `isAgentStopped` halts on terminal, `waiting_for_input`, or `fal.pending_submission`. | `src/agent/client.js:94-95,161-239`, `src/agent/reducer.js:15-17`, `src/agent/response.js:11-15` `[VERIFIED .js]` |
| **Triggers & approval semantics** | Optional `fal.on_ambiguity: "ask"` and `fal.generation_settings_overrides.reviewBeforeGenerating: true` trigger pauses (`403` if account lacks feature access). Whether approval immediately resumes generation, whether rejection terminates the response vs lets the Agent continue, and whether approval is reversible are not specified in `.d.ts`/`.js`. | `src/agent/types.d.ts:210-218,415-430` `[VERIFIED .d.ts]`; live transition semantics `[UNVERIFIED LIVE]` |
| **Multiple pending inputs** | `fal.pending_input_ids` is `string[]` (multiple may coexist); `responses.answer()` accepts one `input_request_id` at a time. Exact revision-bump & partial-failure semantics on server are not declared locally. | `src/agent/types.d.ts:173`, `src/agent/client.d.ts:19-22` `[VERIFIED .d.ts]`; server ordering `[UNVERIFIED LIVE]` |
| **Revisions, `409` & `pending_submission`** | `fal.pending_submission` signals a saved answer needing retry (`action: "retry_input"`). `AgentRequestError` exposes `status`, `responseId`, `idempotencyKey`, `lastResponse`. No structured `409` conflict enum is typed in `.d.ts`; `server/errors.ts:96-102` maps all `409` to generic `{ code: "conflict" }`. | `src/agent/types.d.ts:164-168`, `src/agent/errors.d.ts:3-14` `[VERIFIED .d.ts]`; `server/errors.ts:96-102` `[VERIFIED REPO]` |
| **Cross-cutting SDK checks** | `responses.cancel()` (`POST /responses/:id/cancel`), `responses.retrieve()` (`GET /responses/:id`), `fal.input_artifact`, `fal.storage.upload(blob, opts)` (`src/storage.d.ts:137`), `agent.models.listAgentModels()` / `.list()` / `.capabilities()` (`src/agent/settings.d.ts:4-23`), and `preferredModels` (`types.d.ts:428`) all exist in `.d.ts`. Note: whether `cancel()` works on paused `waiting_for_input` and whether `storage.upload()` works under the provided key are unverified live. | `[VERIFIED .d.ts]`, live auth/cancel behavior `[UNVERIFIED LIVE]` |

### 19.2 Cost, Timeout & Duplicate-Submission Analysis
- **4 distinct cost actions:** (1) `responses.create()` starts a new turn; (2) `responses.answer()` resumes the same `responseId` (`create()` count stays `0`); (3) resuming `responses.stream(id)` is a free read; (4) **approving a paused plan can trigger paid generation immediately** — zero new `create()` calls does **not** mean zero credit spend. `[INFERENCE — STATIC EVIDENCE]`
- **Timeout while `answer()` is in flight:** `AbortSignal` / `timeoutMs` aborts **only local observation** (`src/agent/types.d.ts:227-230` `[VERIFIED .d.ts]`); remote server may already have accepted the answer and started generation. **Mitigation:** On timeout/network failure during `POST .../answer`, do **not** unlock blind retry — call read-only `responses.retrieve(responseId)` first to check whether `pending_input_ids` cleared, `fal.pending_submission` is set, or `phase` moved to `"running"`/`"finished"`.

### 19.3 Reusable Phase 1 Code vs Tier 2 Gaps
- **Reusable as-is:** `server/agentClient.ts` (`retry: { maxRetries: 0 }`), `server/env.ts` (`dotenv/config`, strict `MOCK_AGENT`), `server/routes/chat.ts` (`runSseStream`), `server/errors.ts`, `src/components/StatusPill.tsx`, `src/components/Header.tsx`. `[VERIFIED REPO]`
- **Gaps to close in Tier 2 Feature 1:**
  - `server/snapshot.ts:44-60` drops `AgentQuestion.multiple`, `AgentQuestion.allow_text`, `expires_at`, `status`, approval `target` (`item_id`, `revision`) & `accepted_answers`, and `fal.pending_submission`.
  - `shared/types.ts:39-50` lacks those fields and answer request/response DTOs.
  - `server/mockAgent.ts:11` stores immutable `MockSession` with no answered state or approval fixture.
  - `server/routes/chat.ts` has no `POST /api/responses/:id/answer` or read-only `GET /api/responses/:id` reconcile route.
  - `src/components/TurnItem.tsx:108-137` renders non-interactive `waiting_for_input` copy only.

### 19.4 Backend & Frontend Proposal (Design Only — No Code)
- **Backend route:** `POST /api/responses/:id/answer` (registered under `/api` before SPA fallback at `server/index.ts:33`, distinct from `GET /responses/:id/stream`), plus read-only `GET /api/responses/:id` for timeout reconciliation.
- **Validation:** Strict single-line `responseId` / `input_request_id`, strip unknown fields, enforce `256kb` JSON & text-length caps (e.g., 1,000 chars per text answer), validate `kind: "answers" | "approval"` against `AgentAnswer`, reject already-resolved items and terminal responses (`409`).
- **HTTP semantics:** Recommend **`202 Accepted` `{ responseId, conversationId, snapshot, mode, deduplicated }`** (or `200 OK` with updated `ResponseSnapshot` if immediately terminal) — client updates the turn snapshot immediately from the response body and **reuses `GET /api/responses/:id/stream`** only when `!snapshot.terminal && !snapshot.waitingForInput`.
- **Idempotency & concurrency:** Separate namespace/instance of `AcceptedIdempotencyStore` (keyed by `answer:${idempotencyKey}` — never mixed with chat `create` keys) **plus** a per-`${responseId}:${inputRequestId}` in-flight lock (`409` if a second tab sends a conflicting answer with a different `idempotencyKey`). Single-process only (no cross-replica guarantee).
- **Rate limit & access gate:** Apply the same `30 req / 10 min / IP` limiter as `POST /api/chat` (`server/routes/chat.ts:30-39`) and place **both** `POST /api/chat` and `POST /api/responses/:id/answer` behind the same future public access gate (since approvals trigger paid generation).
- **Mock-mode state & strict `503`:** Replace static `mockSessions` lookup for answered turns with a bounded in-memory mock state machine (`MAX_MOCK_SESSIONS = 100`, lost on restart) covering clarification + approval fixtures so follow-up SSE reflects the updated snapshot. Preserve `503 missing_api_key` when `MOCK_AGENT=false` without `FAL_KEY` (zero silent fallback).
- **Safe error mapping:** Keep `400/401/403/404/409/429/503/5xx` normalized with zero stack traces, `Authorization` headers, or signed URL query strings.
- **Frontend (`PendingInputCard`):** Match SDK variants — single-choice (radio), multi-choice (checkbox), optional/required free-text (`allow_text`), approval (`Approve` / `Reject` buttons). Enforce submit lock, Enter submits only when valid (Shift+Enter newline in textarea), `aria-busy` & focus management, render cleanly alongside existing `outputText`/artifacts, handle `409` stale revision, invalid input, rejection, and uncertain timeout (trigger read-only retrieve before re-enabling retry).
- **Composer policy while a turn is `waiting_for_input`:** Recommend **allow with paused-turn warning** (keeps UX flexible without losing the paused card, while warning that starting a new prompt initiates a separate request).
- **Multi-pending-input UX:** Render pending items in array order; submit one `input_request_id` at a time matching `responses.answer()`.
- **Existing cards:** `MediaCard.tsx:46-50` safely skips expiry label when `urlExpiresAt === null` `[VERIFIED REPO]`. Note: `<a download>` at `MediaCard.tsx:53-62` is ignored by browsers on cross-origin `v3b.fal.media` URLs unless `Content-Disposition: attachment` is served (Feature 5 follow-up).

### 19.5 Mock-Only Verification Matrix (Zero API Calls, Zero Credits)

| Mode | Scenario / Input | HTTP | State Transition | `responseId` changed? | Calls `create()` / `answer()` / mock gen |
|---|---|---|---|---|---|
| Auto (`verify.mjs`) | Text/choice answer | `200`/`202` | `waiting_for_input` -> `running` -> `completed` | No | `0` / `1` / `1` |
| Auto | Approval accepted | `200`/`202` | `waiting_for_input` -> `running` -> `completed` | No | `0` / `1` / `1` |
| Auto | Approval rejected | `200`/`202` | `waiting_for_input` -> `cancelled` or text `[UNVERIFIED LIVE]` | No | `0` / `1` / `0` |
| Auto | Multiple pending + partial `409` | `200` then `409` | Item 1 resolved, Item 2 stale conflict | No | `0` / `2` / `0` |
| Auto | `urlExpiresAt: null` preserved | `200`/`202` | Rendered with no expiry crash | No | `0` / `1` / `1` |
| Auto | Invalid payload / unknown fields / >cap / bad ID | `400` | Unchanged | No | `0` / `0` / `0` |
| Auto | Unknown `responseId` | `404` | Unchanged | No | `0` / `0` / `0` |
| Auto | Already-terminal response | `409` | Unchanged | No | `0` / `0` / `0` |
| Auto | Duplicate same-key submit | `200`/`202` (`deduplicated: true`) | Cached accepted result reused | No | `0` / `1` / `0` |
| Auto | Concurrent same-item diff-key submit | `200`/`202` + `409` | Single winner, second blocked | No | `0` / `1` / `0` |
| Auto | Rate limit exceeded | `429` | Unchanged | No | `0` / `0` / `0` |
| Auto | Timeout/uncertain + retrieve/reconnect | `504`/err -> `200` GET | Reconciled without re-answering | No | `0` / `1` / `0` |
| Auto | Accept then SSE disconnect | `202` -> aborted GET | Remote state unaffected; reconnect works | No | `0` / `1` / `0` |
| Auto | Live mode missing `FAL_KEY` | `503` | No mock fallback | No | `0` / `0` / `0` |
| Browser (`390x844` & `1280x800`) | Mock Mode: clarification, multi-choice, approval, reject, `409` banner, timeout UX, Phase 1 regression | Same | Cards clear, no overflow, no dead buttons | No | `0` / `1` per submit |

### 19.6 SSE `net::ERR_ABORTED` Diagnosis (`prod :3099` Turn 2 `mock_resp_81da8a89`)
- **Note on evidence:** Dev (`:5173`) logs showed 2 entries per turn vs prod (`:3099`) showing **1** `GET /api/responses/:id/stream` per turn (`mock_resp_e6d1a6cb`: `200 OK`; `mock_resp_81da8a89`: `200 OK`, `net::ERR_ABORTED`). `page.evaluate` was unavailable in Phase 1; runtime frame receipt order on Turn 2 is `[UNVERIFIED LIVE]`.
1. **`closeStream()` triggers:** `src/hooks/useAgentChat.ts:96-99` (on `snapshot` when `snapshot.terminal || snapshot.waitingForInput`), `:114` (`done`), `:140` (`error_event`), `:145`/`:149` (`onerror`) `[VERIFIED REPO]`.
2. **Server write order vs client close:** `server/routes/chat.ts:144-155` writes `event: snapshot`, immediately writes `event: done`, then calls `finishNormally()` (`closedByServer = true; res.end()`). Client closes on `snapshot` (`:98`), racing ahead of `done` / EOF `[VERIFIED REPO]`.
3. **Processed before close?** Yes — `setTurns(...)` runs synchronously at `:78-90` before `closeStream(responseId)` at `:98` `[VERIFIED REPO]`.
4. **Server `clientAborted` on normal/`waiting_for_input`?** No — `finishNormally()` sets `closedByServer = true` before `res.end()` (`:131-136`); `onClose` checks `!closedByServer && !res.writableEnded` (`:105`) `[VERIFIED REPO]`.
5. **Cleanup idempotency:** Server `cleanup()` uses `cleanedUp` guard (`:121-129`), clears `heartbeat`, calls `res.off("close", onClose)`. Client `closeStream()` removes from `sourcesRef` map after `existing.close()` (`:29-35`) `[VERIFIED REPO]`.
6. **Phase 1 regression check:** `scripts/verify.mjs:273-279` (`[4/6]`) explicitly asserts `waiting_for_input`, `waitingForInput: true`, and `event: done` `[VERIFIED REPO]`.
7. **Verdict & minimal fix:** **Harmless local closure artifact** (zero duplicate production requests, zero reconnect loop). Optional cleanup to fold into Feature 2: let `done` close `EventSource` (keeping a fallback close on `snapshot` only if needed) so `event: done` arrives cleanly before socket close `[INFERENCE — STATIC EVIDENCE]`.

### 19.7 Bottom-Up Image-Only Tier 2 Roadmap, Budget & Cut Order

> **Timeboxes (separate — no double-counting):** Tier 2 coding = **7.0 hrs max** (`5→12 hrs`). Deliverables reserve = **2.0 hrs** (`12→14 hrs`: README 7→5 Tier 2 reconciliation, write-up, demo, optional Attempt 3 timestamp check). Actual remaining wall-clock hours depend on elapsed Phase 1 time.

| # | Item | Impl | Auto Tests | Browser | Debug | Subtotal | Risk / Dependency |
|---:|---|---:|---:|---:|---:|---:|---|
| 1 | Agent questions & approvals (`responses.answer()`) | `0.8–1.2` | `0.3–0.5` | `0.2–0.3` | `0.2–0.4` | **`1.5–2.4 h`** | Needs `snapshot.ts` + mock state machine |
| 2 | Active-thread persistence & reconnect (`localStorage` + §19.6 tweak) | `0.5–0.8` | `0.2–0.3` | `0.2–0.3` | `0.1–0.3` | **`1.0–1.7 h`** | Reuses `GET /api/responses/:id` & `/stream` |
| 3a | Generated-image editing (`fal.input_artifact`) | `0.5–0.8` | `0.2` | `0.1–0.2` | `0.1–0.3` | **`0.9–1.5 h`** | Independent of upload API |
| 3b | Local file upload + edit (`fal.storage.upload()`) | `0.7–1.0` | `0.2–0.3` | `0.2` | `0.2–0.4` | **`1.3–1.9 h`** | **Highest risk:** upload auth `[UNVERIFIED LIVE]` on provided key; cut to 3a if `403` |
| 4 | Better progress & error recovery (`responses.cancel()`, labels) | `0.4–0.6` | `0.1–0.2` | `0.1–0.2` | `0.1–0.2` | **`0.7–1.2 h`** | Check cancel on paused state |
| 5 | Polished image cards (`urlExpiresAt`, "Edit this", cross-origin download check) | `0.3–0.5` | `0.1` | `0.2` | `0.1–0.2` | **`0.7–1.0 h`** | Links to #3a |
| 6 | Optional pre-deployment access gate (public hosting only) | `0.4–0.6` | `0.2` | `0.1` | `0.1–0.2` | **`0.8–1.1 h`** | Required **only** before public hosting |
| 7 | Minimal live smoke test (limited credits) | `0.1–0.2` | — | `0.1–0.2` | `0.1–0.2` | **`0.3–0.6 h`** | **Max 1–2 targeted calls** after Mock Mode passes |

- **Total (all items):** `7.2–11.4 hrs` vs **7.0 hr coding timebox** (`6.4–10.3 hrs` excluding optional #6).
- **Fits comfortably in 7 hrs:** **#1 + #2 + #3a + #4 (core) + #7** (`4.4–7.4 hrs`).
- **Cut order:** (1) #6 (if local review only) → (2) #3b local upload (keep #3a `fal.input_artifact`!) → (3) #5 secondary polish → (4) #2 persistence beyond in-memory session. **Video & image-to-video remain deferred to V2** (not included with provided key).

### 19.8 Company Key Restrictions, 6-Model Allowlist & Leak-Path Check

Permitted generation endpoints (HR/hiring email — verbatim, **no video**):
- **Text-to-image:** `fal-ai/flux/schnell`, `fal-ai/flux/dev`, `google/nano-banana-2.1`, `openai/gpt-image-2`
- **Image editing:** `google/nano-banana-2.1/edit`, `openai/gpt-image-2/edit`

| Mechanism | Layer | Classification |
|---|---|---|
| `AgentRequest.model` (`types.d.ts:205`) | Agent **reasoning** model ID (`listAgentModels()`) | `[HARD SDK CONSTRAINT]` — does **not** select/restrict image generation endpoints |
| `preferredModels` (`types.d.ts:428`) / `plan.steps` | Generation endpoints | `[UNVERIFIED LIVE]` — requires account settings feature access (`403` otherwise) |
| Server-side key allowlist / entitlement | Account key policy | `[ACCOUNT KEY POLICY]` — authoritative hard boundary (Test #12 saw Agent fall back from Nano Banana 3 to `google/nano-banana-2.1` due to account entitlement) |
| System/user prompt instructions | Soft prompt hint | `[SOFT PROMPT HINT]` — non-binding |
| Pre-execution allowlist blocking in app code | Hard pre-execution blocking | `[NOT ENFORCEABLE BY CURRENT SDK]` — Agent picks generation endpoint internally; reading `operation.name` from snapshots is **reactive post-start visibility only** |

- **Leak-path scan (static, zero `.env*` read):**
  - `src/`: zero `import.meta.env` or `VITE_*` references; only UI strings `"FAL_KEY is not configured on the server"` / `"FAL_KEY missing"` (`src/components/Header.tsx:39,41`) `[VERIFIED REPO]`.
  - `dist/assets/index-BYqF6VTr.js` (built `2026-12-23T20:42:37Z`, matches `src/`): only the 2 UI strings above (`L124`), zero `Authorization`, `Bearer`, `VITE_`, or `https://fal.ai/api` `[VERIFIED REPO]`.
  - `server/`: `console.*` logs only status/codes/mode (`chat.ts:184,325`, `agentClient.ts:34,40,47`, `index.ts:57,65`) — zero key values, zero headers, zero full signed URLs `[VERIFIED REPO]`. Any future access passphrase must stay strictly server-side (never `VITE_*`).

### 19.9 Local vs Public-Deployment Safeguards (Design Only)
- **Local assignment review:** Default `MOCK_AGENT=true`, explicit server-side opt-in for live calls, `127.0.0.1`/same-origin dev proxy, `retry: { maxRetries: 0 }`, single-user `.env`.
- **Public deployment (minimum mandatory):** Server-side access gate (comparing passphrase via `crypto.timingSafeEqual` against env var; `HttpOnly; SameSite=Lax; Secure` cookie session preferred over client-stored headers), `app.set("trust proxy", 1)` so `express-rate-limit` uses real `req.ip` behind reverse proxies, global active-run concurrency cap, and both `POST /api/chat` + `POST /api/responses/:id/answer` gated identically. **Note:** single-process in-memory rate-limit/idempotency stores reset on restart and do not coordinate across replicas/serverless instances. **A low prepaid balance is a safety net, NOT access control.**

### 19.10 Feature 1 Recovery, Validation, and Tier 2 Readiness Addendum
> **UTC:** `2026-12-24T10:20:08Z` | **Scope:** Read-only static addendum (zero API calls, credits, source edits, or web search). `§19` ended at `### 19.9`.

#### 1. SDK Version & Scope
- `@fal-ai/client@1.11.0-alpha.4` (`node_modules/@fal-ai/client/package.json:4`) `[VERIFIED .js]`.
- SDK inspected: `package.json`, `src/request.js`, `config.js`, `retry.js`, `response.js`, `storage.d.ts`, `index.d.ts`, `agent/{client,errors,reducer,response,transport}.js`, `agent/{client,errors,index,settings,types}.d.ts`.
- Repo inspected: `server/{index,idempotency,agentClient,mockAgent,snapshot,errors}.ts`, `server/routes/chat.ts`, `shared/types.ts`, `src/hooks/useAgentChat.ts`, `src/components/{TurnItem,MediaCard,Composer,StatusPill,Header}.tsx`, `src/{main.tsx,lib/types.ts}`, `vite.config.ts`, `package.json`, `package-lock.json`, `scripts/verify.mjs`.

#### 2. `fal.pending_submission` Origin & Contract
- **Origin:** Server wire data (never synthesised; zero writes in `client.js`/`reducer.js`/`response.js`/`transport.js`) `[VERIFIED .js]`.
- **Fields:** Optional `{ input_request_id: string; action: "retry_input"; error: { code: string; message: string } }` (`agent/types.d.ts:6-9,164-168`) `[VERIFIED .d.ts]`; `"retry_input"` is the only typed action.
- **Key/body:** No `idempotency_key` or answer payload `[NOT PRESENT in 1.11.0-alpha.4]`. `responses.answer()` does **not** auto-reuse it; callers must supply `options.idempotencyKey` or `mutationKey()` mints a UUID (`transport.js:70-83`, `client.js:90-101,130-134`) `[VERIFIED .js]`.
- **Error & persistence:** `stream()`/`wait()` attach `lastResponse` (`client.js:65-72,154,233`); `mutateResponse()` (`answer`/`cancel`) passes only `{ responseId, idempotencyKey }` — no `lastResponse` (`client.js:98-100`) `[VERIFIED .js]`. SDK holds it in memory only; `retrieve()` preservation across refresh is `[UNVERIFIED LIVE]`.
- **App gap:** Dropped in `server/snapshot.ts:65-81` and `shared/types.ts:57-71` `[VERIFIED REPO]`.
- **Stop/reduce:** `isAgentStopped()` = `isAgentTerminal(r) || r.fal.phase === "waiting_for_input" || r.fal.pending_submission !== undefined` (stops even if `in_progress`) (`response.js:11-15`). `reduceAgentEvent()` drops `seq <= current` or terminal, else replaces full snapshot (`reducer.js:15-24`) `[VERIFIED .js]`.
- **Caller action & stream:** Retry same `input_request_id` (same key if kept) or call `retrieve()`; `stream()` yields initial snapshot and exits immediately while set (`client.js:172-175`) `[VERIFIED .js]` `[UNVERIFIED LIVE]`.
- **Sensitivity:** No user text/PII/signed URLs in typed shape; persist only minimal metadata (`responseId`, `conversationId`, `input_request_id`, `action`, safe error code) `[VERIFIED .d.ts]` `[RECOMMENDATION]`.

#### 3. Three Uncertain-Dispatch Cases
- **A — Accepted, ACK lost:** Reconcile via read-only `retrieve(id)` (did `input_request_id` leave `pending_input_ids`, `sequence_number` rise, or `phase` advance?); never re-POST with a new key `[INFERENCE — STATIC EVIDENCE]`.
- **B — `pending_submission` retained:** SDK lacks original key/payload; retry only with original `input_request_id`, canonical body, and original `idempotencyKey` if retained in memory. Remote TTL/replay `[UNVERIFIED LIVE]`.
- **C — Uncertain without `pending_submission`:** Timeout/disconnect/restart with no field returned. If `retrieve()` still shows `pending` at same `sequence_number`, outcome stays uncertain; never assume a new key makes retry safe `[UNVERIFIED LIVE]`.

#### 4. SDK `.d.ts` vs `.js` Discrepancies
| Area | `.d.ts` | `.js` |
|---|---|---|
| Envelope validation | Strict nested `AgentQuestion`, `approval.target`, `accepted_answers`, `pending_submission`, `artifact.revision` (`types.d.ts:64-168`) `[VERIFIED .d.ts]` | `validateAgentResponse()` checks envelope, item ID uniqueness, message content, `pending_input_ids` status/kind, `final_artifact_ids`; skips `pending_submission`, `questions`, `target`, `revision` (`response.js:17-81`) `[VERIFIED .js]` |
| `AgentRequestError` | `cause`, `status?`, `lastResponse?` (`errors.d.ts:3-14`) `[VERIFIED .d.ts]` | `mutateResponse()` (`client.js:99`) double-wraps `transport.js:146`'s `AgentRequestError` (`err.cause.cause` = `ApiError`); omits `lastResponse` `[VERIFIED .js]` |
| Error `code` | Not typed (`errors.d.ts:3-14`) `[VERIFIED .d.ts]` | `errors.js:10-18` extracts `cause.body.error.message` only; `src/response.js:70-76` attaches raw `body` on `ApiError.body` without typed `code` `[VERIFIED .js]` |
| `answer()` body | Typed `AgentAnswer` (`client.d.ts:19-22`) `[VERIFIED .d.ts]` | `JSON.parse(JSON.stringify(body))` strips `undefined`; no SDK-side payload check (`client.js:77,130-134`) `[VERIFIED .js]` |
| `retry` propagation | No `retry` on `AgentRequestOptions` (`types.d.ts:226-233`) `[VERIFIED .d.ts]` | Uses client `config.retry.maxRetries` (`0` in `server/agentClient.ts:27`); `transport.js:118,138` & `request.js:59` run once `[VERIFIED .js]` |

#### 5. Multiple Pending Inputs & Approval Lifecycle
- `pending_input_ids` is `string[]` (`types.d.ts:173`); `answer()` takes one `input_request_id`/call (`client.d.ts:19-22`) `[VERIFIED .d.ts]`. Ordering, per-answer revisions, and partial-failure rules `[UNVERIFIED LIVE]`.
- `approval.target` (`{ item_id, revision }`) can resolve against `response.output` (e.g., `fal.block` plan / `fal.operation`) to show context instead of raw ID `[INFERENCE — STATIC EVIDENCE]`. `accepted_answers` typed (`types.d.ts:107`); reversibility & post-approve/post-reject states (do not assume reject = cancel) `[UNVERIFIED LIVE]`.

#### 6. Output Reconciliation
- `response.output` holds messages, operations, artifacts, and input requests; `agentResponseView()` derives `artifacts`/`final_artifacts`/`pending_inputs` (`response.js:82-111`) `[VERIFIED .js]`. Post-answer retention & `retrieve()` reconstruction after refresh `[UNVERIFIED LIVE]`.

#### 7. `409` & Error Handling
- `server/errors.ts:96-102` collapses all `409` to generic `{ code: "conflict" }` `[VERIFIED REPO]`. No structured `409` enum `[NOT PRESENT in 1.11.0-alpha.4]`; `errors.js:6-29` surfaces `cause.body.error.message` (do not expose raw server prose). `mutationKey()` rejects blank/CR/LF and falls back to `randomUUID()` (`transport.js:70-83`) `[VERIFIED .js]`.

#### 8. Stream Resume, Cursor & `sequence_number`
- Guard `!snapshot.terminal && !snapshot.waitingForInput && !snapshot.pendingSubmission` matches `isAgentStopped()` (`response.js:11-15`) `[VERIFIED .js]` `[RECOMMENDATION]`.
- `stream(id)` fetches snapshot then sends `starting_after=${cursor}` (`0` valid, Test #12 `[PROJECT TEST VERIFIED]`). Missing/negative/non-safe-int `sequence_number` throws `AgentProtocolError` (`response.js:39-40`); `reducer.js:15-17` drops `<= current`. Calling `stream()` while `waiting_for_input`/`pending_submission` yields initial snapshot and exits immediately (`client.js:172-175`) `[VERIFIED .js]`.

#### 9. Stateless vs Stateful Validation
- **Layer A (stateless, local):** JSON shape, `256kb` cap, text cap (e.g., 1,000 chars), non-empty values, valid IDs, `kind` discriminant, variant match, `selected_option_ids` string array (no dupes, max len), strip unknown fields `[RECOMMENDATION]`.
- **Layer B (stateful, authoritative):** `decision` in `accepted_answers`, option IDs in current `options`, <=1 if `multiple: false`, reject text if `allow_text: false`, `expires_at` (format/TZ `[UNVERIFIED SDK CONTRACT]`), matching ID/revision, non-terminal, `status === "pending"`.
- **Live:** Layer A locally; skip unconditional pre-answer `retrieve()`; let fal validate atomically and map errors safely. **Mock:** Full Layer A+B against mutable mock store (stale/expired/terminal/dup); never treat as remote proof `[RECOMMENDATION]`.

#### 10. Idempotency & Stale-Snapshot Design
- **Recommend Approach B** (ack-only store returning `{ accepted: true, deduplicated: true, refreshRequired: true }`; client refreshes before replacing state). Rejects Approach A (stale cached snapshot overwrite) & avoids Approach C (extra server `retrieve()` latency/429 risk) `[RECOMMENDATION]`.
- Separate `answer:${idempotencyKey}` namespace (example: `{ accepted, answerHash, submittedAt, initialSequenceNumber }`). Canonical hash: sorted keys, deterministic optionals, NFC strings, deterministic arrays (do not sort `selected_option_ids` unless order irrelevance proven `[UNVERIFIED SDK CONTRACT]`). Same key + different `answerHash` -> local `409`. Remote TTL/replay `[UNVERIFIED LIVE]`.
- `sequenceNumber` already exposed (`server/snapshot.ts:70`, `shared/types.ts:62`) `[VERIFIED REPO]`. Add monotonic guard `next.sequenceNumber >= current.sequenceNumber` in `useAgentChat.ts:78-90` `[RECOMMENDATION]`.

#### 11. Lock Lifecycle & Recovery
- Per-`${responseId}:${inputRequestId}` in-flight lock (different inputs run independently). Success -> ack + release. Definite rejection (`400/401/403/404/409/422`) -> release + safe error. Timeout/uncertain -> bounded **uncertain cooldown** (e.g., 15–30s, not deadlock). Successful `GET /api/responses/:id` reconciles & releases; failed reconcile keeps bounded cooldown + manual retry-check. Restart clears memory (single-process only). Give read-only `GET /api/responses/:id` a separate higher rate limit from `30/10m/IP` `POST` limit `[RECOMMENDATION]`.

#### 12. New Prompts During Paused Responses
- Same-`conversation` `POST /responses` while `waiting_for_input` is `[UNVERIFIED LIVE]`. Keep composer enabled with a **paused-turn warning** distinguishing answer vs new prompt vs resume `[RECOMMENDATION]`.

#### 13. HTTP `200` vs `202`
- **Recommend `202 Accepted`** for fresh accepted live `answer()` (mirrors `/api/chat`; `{ responseId, conversationId, snapshot, mode, deduplicated: false, refreshRequired: false }`); `200 OK` when already terminal or on duplicate same-key/same-hash (`{ accepted: true, deduplicated: true, refreshRequired: true }` — never stale snapshot) `[RECOMMENDATION]`.

#### 14. Cancellation Scope
- `responses.cancel()` sends `POST /responses/${id}/cancel` (`{}`, `Idempotency-Key`, `maxRetries: 0`) (`client.d.ts:23`, `client.js:135-138`) `[VERIFIED .js]`. Recommend for **active running states only** (paused `waiting_for_input` cancel `[UNVERIFIED LIVE]`). On `409` conflict, call `retrieve(id)` to refresh UI. Closing/aborting local SSE **never** invokes `responses.cancel()` (`server/routes/chat.ts:104-110`) `[VERIFIED REPO]`.

#### 15. Artifact Identity & Minimal Edit / Refine Action
- `AgentArtifact` types `id` + `revision: 1` (`types.d.ts:64-79`); `fal.input_artifact` takes `{ artifact_id, revision?: 1 }` (`types.d.ts:199-202`) `[VERIFIED .d.ts]`. `server/snapshot.ts:32-42` & `shared/types.ts:23-28` drop `revision` (why Test #12 omitted it) `[VERIFIED REPO]`.
- **Feature #3a** owns visible **Edit / Refine** button (independent of #5): adds composer reference chip with `artifact.id` (+ `revision` if present), never auto-submits/auto-generates, requires explicit Send. On preview fail/expiry, keep placeholder chip + identity + warning that retention is `[UNVERIFIED LIVE]` (do **not** treat `urlExpiresAt: null` as permanent). Keep `fal.input_artifact` fallback if `fal.storage.upload()` returns `403` (no live upload tested) `[RECOMMENDATION]`.

#### 16. Local & Public Safeguards
- Design only: `MOCK_AGENT=true` no live bypass; `MOCK_AGENT=false` w/o `FAL_KEY` -> strict `503 missing_api_key` (no silent fallback); `30/10m/IP` on both `POST` routes; separate read limit on `GET /api/responses/:id`; same future access gate on all three; single-process in-memory caveats apply `[VERIFIED REPO]` `[RECOMMENDATION]`.

#### 17. Corrected 6-Model Allowlist & Key Security
- Verbatim (no video): T2I `fal-ai/flux/schnell`, `fal-ai/flux/dev`, `google/nano-banana-2.1`, `openai/gpt-image-2`; Edit `google/nano-banana-2.1/edit`, `openai/gpt-image-2/edit`.
- Formal `§19.8` correction — 7 distinct layers: **(1)** HR policy (allowlist above); **(2)** account entitlement (Test #12 `[PROJECT TEST VERIFIED]` showed 1 fallback, not full 6-model proof); **(3)** `generation_settings_overrides` (`types.d.ts:415-430`); **(4)** reasoning `AgentRequest.model` (`:205`, not gen endpoints); **(5)** `preferredModels` (`:428`, no local allowlist-enforcement proof, may `403` `[UNVERIFIED LIVE]`); **(6)** app pre-execution block `[NOT ENFORCEABLE BY CURRENT SDK]`; **(7)** reactive `operation.name` post-start.
- `FAL_KEY` (confidential, single-user): never in client code, bundles, client errors, logs, Git, or unauthenticated/shared browser contexts; permitted server-side in an access-controlled deployment behind `§19.9` gate (ban is on exposure/unauth access, not all shared hosting).

#### 18. Revised Tier 2 Estimates & Cut Order
> **Phase 1 actual elapsed coding time is unknown; remaining headroom against the 12-hour coding cutoff cannot be calculated.**
> Shift from moving minimal Edit/Refine chip `#5 → #3a`: `#3a +0.2–0.3 h`, `#5 -0.2–0.3 h` (net `0.0 h`). Optional `#6` public gate & `2.0 h` deliverables reserve remain separate.

| # | Item | Impl | Auto | Browser | Debug | Min–Max (Likely) |
|---:|---|---:|---:|---:|---:|---:|
| 1 | Questions & approvals (`answer()` + `GET` reconcile) | 0.8–1.2 | 0.3–0.5 | 0.2–0.3 | 0.2–0.4 | `1.5–2.4 h` (1.9) |
| 2 | Persistence & reconnect (`localStorage` + seq guard) | 0.5–0.8 | 0.2–0.3 | 0.2–0.3 | 0.1–0.3 | `1.0–1.7 h` (1.3) |
| 3a | Generated-image edit (`fal.input_artifact` + chip) | 0.6–1.0 | 0.2 | 0.2–0.3 | 0.1–0.3 | `1.1–1.8 h` (1.4) |
| 3b | Local upload + edit (`storage.upload()` `[UNVERIFIED LIVE]`) | 0.7–1.0 | 0.2–0.3 | 0.2 | 0.2–0.4 | `1.3–1.9 h` (1.6) |
| 4 | Progress & error recovery (running-only `cancel()`) | 0.4–0.6 | 0.1–0.2 | 0.1–0.2 | 0.1–0.2 | `0.7–1.2 h` (0.9) |
| 5 | Secondary image card polish (cross-origin download) | 0.2–0.3 | 0.1 | 0.1 | 0.1–0.2 | `0.5–0.7 h` (0.6) |
| 7 | Minimal live smoke (1–2 calls after Mock passes) | 0.1–0.2 | — | 0.1–0.2 | 0.1–0.2 | `0.3–0.6 h` (0.4) |
| **Total (local, excl. #6)** | | 3.3–5.1 | 1.1–1.6 | 1.1–1.6 | 0.9–2.0 | **`6.4–10.3 h` (8.1)** |
| *#6 (separate)* | *Optional server-side access gate* | 0.4–0.6 | 0.2 | 0.1 | 0.1–0.2 | *`0.8–1.1 h` (0.9)* |

- Core **#1+#2+#3a+#4+#7** = **4.6–7.7 h (likely 5.9 h)** — upper bound exceeds 7.0 h (not guaranteed to fit). Cut order: **(1) #6 (local) → (2) #3b (keep #3a) → (3) #5 → (4) #4 labels → (5) #2 beyond memory**.

#### 19. Remaining Uncertainties & Blockers
- **Live-only:** Remote `Idempotency-Key` TTL/replay; `pending_submission` on `retrieve()`; `409` body shape; post-approve/reject transitions & reversibility; multi-pending ordering/revisions; `expires_at` format/TZ; `POST /responses` during `waiting_for_input`; paused `cancel()`; `storage.upload()` auth; `preferredModels`/overrides `403` gating; artifact retention when `urlExpiresAt: null`.
- **Developer confirmations:** Attempt 5 preset (pending in `docs/phase-1-report.md`); Phase 1 elapsed hours (if known).

END OF FEATURE 1 STATIC AUDIT ADDENDUM
