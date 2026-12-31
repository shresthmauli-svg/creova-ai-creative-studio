# CREOVA Feature 3 — Stage 1 Read-Only Architecture Inspection Report

> **Scope:** Stage 1 read-only inspection only (`D:\assignment`). Zero files created, edited, deleted, or moved during inspection; zero application/package executables run; zero outbound network requests; zero live `fal.ai` calls or credits consumed. `src/components/Composer.tsx` and all protected files remain untouched.

---

## 1. Executive Summary

| Layer | Finding | Evidence Label |
| --- | --- | --- |
| **Installed SDK capability (`@fal-ai/client@1.11.0-alpha.4`)** | Supports multimodal Agent input (`input_image`, `input_file`, `fal.input_artifact`), `agent.responses.create()`, `fal.storage.upload()` (with `X-Fal-Object-Lifecycle`, multipart >90 MiB, **no `delete()` API**, **no `AbortSignal`**), `fal.run()`, `fal.subscribe()`, and `fal.queue.{submit,status,streamStatus,result,cancel}`. Explicit media-edit model pinning for Agent requests is **not** exposed. Local `endpoints.d.ts` defines `openai/gpt-image-2/edit` (`GptImage2EditInput`) but does **not** define `google/nano-banana-2.1` or `google/nano-banana-2.1/edit`. | `VERIFIED FROM INSTALLED SDK` |
| **Existing CREOVA behavior** | Backend (`server/routes/chat.ts`) supports text-only `POST /api/chat`, `POST /api/responses/:id/answer`, `GET /api/responses/:id`, and `GET /api/responses/:id/stream`. Zero upload route, zero edit route, zero multipart/image dependencies, zero CSP/CORP headers, and no payload-hash check in `AcceptedIdempotencyStore`. `toResponseSnapshot()` projects `view.artifacts` while dropping `revision`, `produced_by`, and `final_artifact_ids`. Frontend `MediaCard.tsx` renders `<img src={file.url}>` with no URL-scheme allowlist, `referrerPolicy`, or `crossOrigin`. | `VERIFIED FROM EXISTING APPLICATION CODE` |
| **Remote / account permissions & routing** | **Unverified locally.** No authoritative local evidence confirms: (1) Agent editing permission, (2) direct model-call permission (`fal.run`/`subscribe`/`queue`), (3) `fal.storage.upload()` permission, or (4) whether Agent routes edits strictly to permitted models. `docs/phase-1-report.md` confirms only one text-to-image `agent.responses.create()` smoke test succeeded (`Attempt 5` key preset remains pending confirmation). | `REQUIRES LIVE API OR ACCOUNT-PERMISSION VERIFICATION` |

---

## 2. SDK Package, Routing, Artifacts & Storage Contracts

### 2.1 Manifest, Lockfile, Exports & Transitive `@fal-ai/*`
- **`package.json:23`:** Exact pin `"@fal-ai/client": "1.11.0-alpha.4"` (no caret/tilde). `engines.node`: `">=22.22.0"` (`L7`). `type`: `"module"` (`L5`). `VERIFIED FROM EXISTING APPLICATION CODE`
- **`package-lock.json`:** `lockfileVersion: 3` (`L4`). Root dependency pin `"@fal-ai/client": "1.11.0-alpha.4"` (`L11`). Package entry `"node_modules/@fal-ai/client"` (`L760`): `version: "1.11.0-alpha.4"`, `resolved: "https://registry.npmjs.org/@fal-ai/client/-/client-1.11.0-alpha.4.tgz"`, `integrity: "sha512-/R3SUCzNcqNk3CQ+ynaxmgta5GUUMZiQFrZJju13a2LnjJosSj7MmEDCMPb5/yEMHxM4/lGaSKFb65BOMt29/w=="`. `VERIFIED FROM EXISTING APPLICATION CODE`
- **`node_modules/@fal-ai/client/package.json`:** `version: "1.11.0-alpha.4"`, `type: "commonjs"`, `engines.node: ">=18.0.0"`, `dependencies`: `@msgpack/msgpack`, `eventsource-parser`, `robot3` (no `peerDependencies`). `exports` maps `.` → `./src/index.js` (`types: "./src/index.d.ts"`), `./endpoints` → `./src/types/endpoints.js`, and `./realtime*`. `VERIFIED FROM INSTALLED SDK`
- **Transitive `@fal-ai/*`:** `node_modules/@fal-ai` contains only `client` (`FAL_SCOPE_PACKAGES=client`); no transitive `@fal-ai/*` packages installed. `VERIFIED FROM INSTALLED SDK`
- **Actual runtime Node version:** `NOT INSPECTED / UNAVAILABLE` (command execution prohibited).
- **Manifest vs. `HEAD`:** `git diff --stat ... HEAD -- package.json package-lock.json` returned empty output, exit code `0`. `VERIFIED FROM EXISTING APPLICATION CODE`

### 2.2 Permitted Model ID Search & `endpoints.d.ts`
Across the 40 prioritized SDK files (excluding `endpoints.d.ts`, which was targeted separately due to size `65299` lines), permitted model ID hits = `0`. Targeted `Select-String` on `node_modules/@fal-ai/client/src/types/endpoints.d.ts` (`30` hits total):

| Permitted Model ID | Present in Local `endpoints.d.ts`? | Line |
| --- | --- | --- |
| `fal-ai/flux/schnell` | Yes | `L61159` |
| `fal-ai/flux/dev` | Yes | `L61135` |
| `google/nano-banana-2.1` | **No** (only `google/nano-banana-2-lite`, `google/nano-banana-lite`, `fal-ai/nano-banana-2*`) | — |
| `openai/gpt-image-2` | Yes (`GptImage2Input` / `GptImage2Output`) | `L65015` |
| `google/nano-banana-2.1/edit` | **No** (only `google/nano-banana-lite/edit`, `fal-ai/nano-banana-2/edit`, `fal-ai/nano-banana-pro/edit`) | — |
| `openai/gpt-image-2/edit` | Yes (`GptImage2EditInput` / `GptImage2EditOutput = photaOutput`) | `L65019` |

`VERIFIED FROM INSTALLED SDK`. Absence from client types does not prove remote unavailability.

### 2.3 Agent Request Contract & Routing Classification
`agent.responses.create(request: AgentRequest, options?: AgentRequestOptions)` (`src/agent/client.d.ts:15`, `src/agent/client.js:103`–`115`, `src/agent/types.d.ts:188`–`233`):
- **`model?: string`** (`agent/types.d.ts:204`–`205`): Comment states *"Agent model ID from `agent.models.listAgentModels()`"* — conversation model, **not** an image-edit media model selector.
- **`fal.generation_settings` / `fal.generation_settings_overrides`** (`agent/types.d.ts:382`, `395`–`430`): `AgentGenerationTask` union is `"text-to-image" | "text-to-video" | "image-to-video" | "music" | "text-to-speech" | "sound-effects" | "image-to-3d"` — **no `"image-to-image"` or `"image-editing"` task key exists**.
- **`conversation` vs. `previous_response_id`** (`agent/types.d.ts:219`–`225`, `agent/client.js:105`–`106`): Mutually exclusive (`TypeError("Choose conversation or previous_response_id, not both")`). CREOVA currently passes `conversation` only (`server/routes/chat.ts:401`).
- **`input` content types** (`agent/types.d.ts:188`–`209`):
  - `{ type: "input_text"; text: string }`
  - `{ type: "input_image"; image_url: string }` (ordinary URL or uploaded-file URL — distinct from artifact ID!)
  - `{ type: "input_file"; file_url: string; mime_type?: string }`
  - `{ type: "fal.input_artifact"; artifact_id: string; revision?: 1 }`

**Agent routing classification:** **`2. Edit input may be accepted, but model routing is opaque/unverified.`**
This is a compliance and credit-control blocker until permitted-model routing is verified, because Agent requests could route outside the permitted edit model IDs (`google/nano-banana-2.1/edit`, `openai/gpt-image-2/edit`) or consume credits unpredictably. `VERIFIED FROM INSTALLED SDK`

### 2.4 `fal.input_artifact`, `artifacts` vs. `final_artifacts`, Projection & Reuse Lifetimes
- **`fal.input_artifact` declaration:** `{ type: "fal.input_artifact"; artifact_id: string; revision?: 1 }` (`agent/types.d.ts:199`–`202`). Enters a later `agent.responses.create()` call inside `input: [{ role: "user", content: [...] }]` (`L206`–`209`). `VERIFIED FROM INSTALLED SDK`
- **`AgentArtifact`:** `{ id, type: "fal.artifact", kind: "media" | "file" | "data" | "composition", media_type?: "image" | "video" | "audio" | "3d", revision: 1, produced_by?, files?: Array<{ role, url, mime_type, url_expires_at?: string | null }>, data?, metadata? }` (`agent/types.d.ts:64`–`79`). One artifact can hold multiple `files[]`, so selecting a specific file requires `(responseId, artifactId, fileIndex)`. `VERIFIED FROM INSTALLED SDK`
- **`artifacts` vs. `final_artifacts`:** Both are derived getters on `AgentResponseView` (`agent/response.js:96`–`105`). `artifacts` returns all `fal.artifact` items in `response.output`; `final_artifacts` returns only those referenced by `response.fal.final_artifact_ids`. Neither is authoritative over `response.output`, and `final_artifacts` may be empty before final selection (`selectFinalArtifacts` exists at `agent/client.d.ts:11`). `VERIFIED FROM INSTALLED SDK`
- **CREOVA projection (`server/snapshot.ts:106`–`116`):** Projects `view.artifacts` (omits raw `response.output`, `final_artifacts`, `revision`, `produced_by`, `data`, `metadata`). Retained `art.id` matches `artifact_id` for `fal.input_artifact` (since `revision` is optional literal `1`), **but** real `fal` artifact/model ID formats are not locally guaranteed to satisfy `validateOpaqueId()` (`server/validation.ts:39`–`63`: rejects `/`, `\`, `%2F`, `%5C`, `%0A`, `%0D`, `%00`, control chars, `.`/`..`, and `>128` UTF-16 code units — note model IDs like `openai/gpt-image-2/edit` contain `/` and **would fail** `validateOpaqueId()` if ever passed as an opaque ID!). `VERIFIED FROM EXISTING APPLICATION CODE`
- **Artifact reuse lifetimes:**

| Scenario | Evidence / Status |
| --- | --- |
| Same conversation | Type supports `fal.input_artifact` with `conversation`; runtime acceptance `REQUIRES LIVE API OR ACCOUNT-PERMISSION VERIFICATION` |
| Cross-conversation ownership | Unknown whether remote API permits reusing an artifact from another conversation; `REQUIRES LIVE API OR ACCOUNT-PERMISSION VERIFICATION` |
| Backend restart | Remote artifact durability unknown from types; CREOVA in-memory `chatIdempotencyStore` / `answerStateStore` do not survive restarts. `VERIFIED FROM EXISTING APPLICATION CODE` / `REQUIRES LIVE API OR ACCOUNT-PERMISSION VERIFICATION` |
| Mock Mode eviction | `MAX_MOCK_SESSIONS = 100` (`server/mockAgent.ts:13`); evicted sessions return `404` on retrieve/answer. `VERIFIED FROM EXISTING APPLICATION CODE` |
| Expired file URL / unknown TTL | `url_expires_at` is nullable string (`agent/types.d.ts:75`); default TTL and whether `retrieve()` re-signs expired URLs are `REQUIRES LIVE API OR ACCOUNT-PERMISSION VERIFICATION`. |

### 2.5 `fal.storage.upload()` & Cleanup
- **Existence & signature:** `StorageClient.upload(file: Blob, options?: UploadOptions): Promise<string>` (`src/storage.d.ts:125`–`137`). Also exposes `transformInput(input)` (`L146`), which recursively replaces `Blob` instances with uploaded URLs (used automatically by `fal.run` at `src/client.js:44`). `VERIFIED FROM INSTALLED SDK`
- **Upload flow & URL format:** Calls `POST {getRestApiUrl()}/storage/upload/initiate?storage_type=fal-cdn-v3` (`src/storage.js:144`), then `PUT` to returned `upload_url`, returning `file_url`. Supports `UploadOptions.lifecycle` (`expiresIn`: `"never" | "immediate" | "1h" | "1d" | "7d" | "30d" | "1y" | number`, `initialAcl`) sent as `X-Fal-Object-Lifecycle` (`storage.js:137`–`140`). URL origin/signing/TTL default are `REQUIRES LIVE API OR ACCOUNT-PERMISSION VERIFICATION`.
- **Multipart / buffering / retries:** `MULTIPART_THRESHOLD = 90 * 1024 * 1024` (`90 MiB`), `DEFAULT_MULTIPART_CHUNK_SIZE = 10 * 1024 * 1024` (`10 MiB`), `DEFAULT_MULTIPART_PART_ATTEMPTS = 3` (`storage.js:78`–`83`). Files ≤90 MiB are uploaded in one `PUT` (no streaming send progress). Multipart `uploadPart()` retries transient failures up to `maxAttempts` (`3` by default), **independent of `retry: { maxRetries: 0 }` on `createFalClient()`** (`storage.js:183`–`214`). `VERIFIED FROM INSTALLED SDK`
- **Cleanup API:** **No `fal.storage.delete()`, revoke, or orphan-cleanup method** exists on `StorageClient` (`storage.d.ts:125`–`147`, `storage.js:267`–`312`). Only proactive `lifecycle.expiresIn` is exposed (minimum enumerated `"immediate"` = `60s`, `storage.js:24`). `VERIFIED FROM INSTALLED SDK`
- **Credentials & `AbortSignal`:** `storage`, `queue`, and `agent` share the exact `config` created by `createFalClient()` (`src/client.js:28`–`37`); no global `fal.config()` conflict in `server/env.ts` or `server/agentClient.ts`. **`UploadOptions` has no `signal`/`AbortSignal` and no `timeoutMs`** (`storage.d.ts:89`–`106`). `VERIFIED FROM INSTALLED SDK`
- **Runtime globals vs. server tsconfig:** SDK `storage.js` relies on `fetch`, `URL`, `Blob` (`instanceof Blob`), and declares `engines.node >=18.0.0`. *(Reconciled with §10.2: post-Stage-1 inspection found **`0` `\bBuffer\b` references** in `storage.js` and the five inspected direct helper modules — `request.js`, `utils.js`, `retry.js`, `response.js`, and `config.js`. Other SDK modules were not inspected for `Buffer` usage.)* CREOVA declares a target of `ES2022` / `NodeNext` (`tsconfig.server.json`) and `engines.node >=22.22.0` (`package.json:7`), a target compatible with native global `fetch`/`Blob`/`File`/`FormData`. The deployed Node.js version was not inspected. `VERIFIED FROM INSTALLED SDK` / `VERIFIED FROM EXISTING APPLICATION CODE`
- **Upload capability classification:** **`SDK-supported; account permission unverified.`**

### 2.6 Local Authoritative Permission Evidence
No authoritative local file confirms live permissions for any of the four items below (`docs/phase-1-report.md` confirms only one text-to-image `agent.responses.create()` smoke test, explicitly leaving `fal.storage.upload()` unverified at `L110` and Attempt 5's key preset pending confirmation):
1. Agent editing permission: **Unverified** (`REQUIRES LIVE API OR ACCOUNT-PERMISSION VERIFICATION`)
2. Direct model-call permission (`fal.run`/`subscribe`/`queue`): **Unverified** (`REQUIRES LIVE API OR ACCOUNT-PERMISSION VERIFICATION`)
3. Storage-upload permission (`fal.storage.upload()`): **Unverified** (`REQUIRES LIVE API OR ACCOUNT-PERMISSION VERIFICATION`)
4. Remote model-routing compliance: **Unverified** (`REQUIRES LIVE API OR ACCOUNT-PERMISSION VERIFICATION`)

---

## 3. Backend Routes, Operations, Option C Schemas & SSRF

### 3.1 Middleware, Timeouts & Dependencies
- **Middleware order (`server/index.ts:10`–`85`, `server/routes/chat.ts:297`–`306`):** `x-powered-by` disabled → security headers (`X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`) → `Cache-Control: no-store` on non-stream `/api` `GET` → `/api/health` → `createChatRouter()` (per-route rate limiter → `express.json({ limit: "256kb" })` → `safeJsonParserErrorHandler`) → static `dist/` → fallback JSON error handler. `VERIFIED FROM EXISTING APPLICATION CODE`
- **Node HTTP timeouts:** `app.listen(env.port, ...)` (`server/index.ts:96`) sets **no** custom `requestTimeout`, `headersTimeout`, or `keepAliveTimeout` (Node defaults apply). Route-level timeouts in `server/routes/chat.ts:37`–`41`: `CREATE_TIMEOUT_MS = 30_000`, `ANSWER_TIMEOUT_MS = 45_000`, `RETRIEVE_TIMEOUT_MS = 15_000`, `STREAM_TIMEOUT_MS = 300_000`, `HEARTBEAT_INTERVAL_MS = 15_000`. `VERIFIED FROM EXISTING APPLICATION CODE`
- **Multipart / image dependencies:** **None** (`multer`, `busboy`, `formidable`, `multiparty`, `sharp`, `image-size`, `probe-image-size`, `exifr`, `file-type` are all absent from `package.json` and `package-lock.json`). `VERIFIED FROM EXISTING APPLICATION CODE`

### 3.2 Rate-Limit Arithmetic & Operational Controls
- **`sharedPostRateLimiter` (`server/routes/chat.ts:274`–`283`):** `30 req / 10 min / IP`, shared across `POST /api/chat` (`L304`) and `POST /api/responses/:id/answer` (`L451`).
  - *Two-POST upload + edit budget:* If both routes share `sharedPostRateLimiter`, each upload+edit consumes **2 POSTs** → **max 15 upload+edit flows / 10 min / IP** (with zero `/api/chat` or `/answer` traffic). Every clarification/approval answer or chat prompt subtracts from the same 30-request budget.
  - *Recommendation:* Give any upload route a **separate, stricter rate limiter** (e.g., `10–15 req / 10 min / IP`) so upload abuse cannot exhaust chat/answer quota or amplify memory/storage pressure. `INFERRED`
- **`getResponseRateLimiter` (`server/routes/chat.ts:286`–`295`):** `120 req / 10 min / IP` on `GET /api/responses/:id` (`L804`). For a thread with source + edited turns (e.g., 10 turns restored + manual refreshes), burst hydration stays well under 120 unless users reload repeatedly; capped by `MAX_AUTO_HYDRATE_TERMINAL_TURNS = 8` (`threadStorage.ts:26`). `VERIFIED FROM EXISTING APPLICATION CODE`
- **`GET /api/responses/:id/stream` (`server/routes/chat.ts:928`):** **No rate limiter** on the server; client caps active streams at `MAX_ACTIVE_STREAMS = 2` (`threadStorage.ts:28`). `VERIFIED FROM EXISTING APPLICATION CODE`
- **SSE disconnect & retry:** `runSseStream()` (`server/routes/chat.ts:70`–`200`) uses `res.once("close", onClose)` checking `!closedByServer && !res.writableEnded` (`L102`–`109`, never `req.on("close")`), aborts only local observation (`agent.responses.cancel()` is never called), clears heartbeat in idempotent `cleanup()`. `server/agentClient.ts:27` sets `retry: { maxRetries: 0 }`; SSE reconnect uses `maxReconnects: 3`, `reconnectDelayMs: 750` (`chat.ts:965`–`966`). `VERIFIED FROM EXISTING APPLICATION CODE`

### 3.3 Route Design, Health Flag, Idempotency & Error Hygiene
- **Routes:** Keep `POST /api/chat` text-only for backward compatibility; add a dedicated **`POST /api/edits`** route (cleanly separated validation, ownership checks, error classification, and Option B vs. C dispatch) and, if uploads are enabled, a dedicated **`POST /api/uploads`** route with its own rate limiter and byte cap. `INFERRED`
- **`GET /api/health` (`server/index.ts:31`–`33`, delegating to `getHealthState()` in `server/env.ts:21`–`27`):** Returns `{ ok: true, mode, falKeyConfigured }`. Stage 2 may add optional capability flags (e.g., `editEnabled`, `uploadEnabled`) so the UI hides/disables unconfigured paths fail-closed. `VERIFIED FROM EXISTING APPLICATION CODE` / `INFERRED`
- **Fail-closed gating:** Live edit/upload routes must mirror `chat.ts:361`–`368` (`503 missing_api_key` when `!env.mockAgent && !env.isFalKeyConfigured()`), and frontend must fail closed on `mode_mismatch`. `VERIFIED FROM EXISTING APPLICATION CODE`
- **`AcceptedIdempotencyStore` (`server/idempotency.ts:22`–`100`):** Caches `{ responseId, conversationId }` for 10 min (max 500 entries) **without checking payload hash**. Reusing an idempotency key with a different image or edit instruction silently returns the old task (`deduplicated: true`)! Stage 2 editing MUST add canonical payload-hash mismatch detection (`409 idempotency_conflict`, mirroring `answerStore.ts` + `computeCanonicalAnswerHash()` in `server/validation.ts:298`–`301`), and a separate upload route should carry its own upload idempotency key / duplicate-click guard. `VERIFIED FROM EXISTING APPLICATION CODE`
- **Error leakage & ownership:** `server/errors.ts:23`–`37` strips URLs, `Authorization:` headers, and `Bearer`/`Key` tokens in `sanitizeErrorMessage()`. `normalizeAgentError()` (`L165`–`247`) returns fixed safe copy (never raw SDK bodies). However, `server/routes/chat.ts:435` logs `normalized.status`/`code`, while `chat.ts:749` interpolates `responseId` (safe only because validated). New edit/upload routes must never log raw SDK error bodies, `FAL_KEY`, or signed CDN upload URLs. Edits should stay inside the source `conversationId`; server must verify source `(responseId, artifactId, fileIndex)` belongs to that `conversationId` before dispatching (reject forged cross-thread/cross-conversation selections with `403`/`404`/`400`). `VERIFIED FROM EXISTING APPLICATION CODE` / `INFERRED`
- **SSRF & `3xx` redirects:** Current backend does **not** fetch arbitrary client-provided URLs (`VERIFIED FROM EXISTING APPLICATION CODE`). If any future upload/import path fetches a URL, initial-host validation alone is **insufficient**: HTTP `3xx` redirects must be disabled (`redirect: "manual"`) or re-validated at every hop (scheme, DNS resolution, private/loopback/link-local/metadata IP blocking) to prevent redirect-based SSRF. `INFERRED`

### 3.4 Option C: `fal.run` vs. `fal.queue` & Local Edit-Model Schemas
- **`fal.run` (`src/client.js:41`–`62`):** **Hardcodes `retry: { maxRetries: 3, baseDelay: 500, maxDelay: 15000 }`** — overriding `createFalClient()`'s `retry: { maxRetries: 0 }` in installed client source. Also blocks the HTTP request (connection drop/reload loses the result). SDK JSDoc itself explicitly advises against `run()` (`src/client.d.ts:45`–`49`). `VERIFIED FROM INSTALLED SDK` *(Possible remote consequences — whether retries cause duplicate paid work, duplicate executions, or extra billing — depend on remote `fal.ai` server behavior and deduplication semantics and are unverified: `REQUIRES LIVE API OR ACCOUNT-PERMISSION VERIFICATION`.)*
- **`fal.queue.submit()` (`src/queue.d.ts:175`, `src/queue.js:48`–`218`):** Returns `{ request_id, status_url, response_url, cancel_url }` immediately so jobs survive browser reload, tracks status via `status()` / `streamStatus()`, fetches output via `result()`, and exposes `cancel()` (`queue.d.ts:218`). Whether `cancel()` stops already-running upstream compute/credit burn is `REQUIRES LIVE API OR ACCOUNT-PERMISSION VERIFICATION`. *(Historical Stage 1 note: `queue.js:33` `QUEUE_RETRY_CONFIG` exact `maxRetries` was unread in Stage 1. **Post-Stage-1 reconciliation — see §10:** `QUEUE_RETRY_CONFIG` sets **`maxRetries: 3`** (`queue.js:33`–`38`), used by both `submit()` (`L66`) and `result()` (`L221`); `QUEUE_STATUS_RETRY_CONFIG` sets `maxRetries: 5` (`L40`–`45`, `status()` `L85`); `queue.d.ts` has no per-call `maxRetries: 0` or `idempotencyKey` option; and `fal.subscribe()` (`client.js:63`–`70`) delegates to `queue.submit`/`subscribeToStatus`/`result`, inheriting those retries.)* `VERIFIED FROM INSTALLED SDK`
- **Mapping onto CREOVA snapshot model:** `request_id` → synthetic/namespaced edit job ID mapped to `ResponseSnapshot` (`status: IN_QUEUE→queued, IN_PROGRESS→in_progress, COMPLETED→completed`, `phase: queued→running→finished`, monotonic `sequenceNumber`), served via `GET /api/responses/:id` and SSE (bounded server-side in-memory job map). `INFERRED`
- **Exact local model schemas (`endpoints.d.ts`):**
  - **`openai/gpt-image-2/edit` (`L65019`, `GptImage2EditInput` `L13994`–`L14027`):** `image_urls: Array<string>` (max 16), `prompt: string`, optional `image_size`, `mask_url?: string | Blob | File`, `num_images?: number`, `output_format?: "jpeg" | "png" | "webp"`, `quality?: "auto" | "low" | "medium" | "high"`, `sync_mode?: boolean`. Output alias `GptImage2EditOutput = photaOutput` (`L57707`; *Stage 1 left `photaOutput` unread; **post-Stage-1 reconciliation — see §10:** `endpoints.d.ts:36430`–`36435` defines `export type photaOutput = { images: Array<ImageFile>; };`*). `VERIFIED FROM INSTALLED SDK`
  - **`google/nano-banana-2.1/edit`:** **Absent from local `endpoints.d.ts`** → **`NOT INSPECTED / UNAVAILABLE`** (hard implementation blocker requiring authoritative schema docs before using it under Option C).

---

## 4. Frontend, Threat Model, Feature 1/2 Invariants & Mock Mode

### 4.1 Upload & Media Threat Model
- **Format allowlist:** Restrict user uploads to raster `PNG`, `JPEG`, `WebP` (reject animated `GIF`, `HEIC`, `AVIF`, and **`SVG`**). `SVG` carries script/XSS risk — note Mock Mode generates `data:image/svg+xml` inline fixtures (`server/mockAgent.ts:138`), so frontend allowlists must scope `data:image/svg+xml` strictly to `isMock === true` (or reject arbitrary `data:` URLs for live turns). `VERIFIED FROM EXISTING APPLICATION CODE` / `INFERRED`
- **Magic bytes, dimensions & EXIF:** Validate file signatures (magic bytes) server-side rather than trusting extension or `Content-Type`. Node built-ins lack safe full image decoding/EXIF stripping — enforcing decoded pixel limits (decompression-bomb defense) and EXIF stripping cleanly requires an image library (e.g., `sharp` or minimal header parser + policy decision). No mitigation exists today. `VERIFIED FROM EXISTING APPLICATION CODE` / `INFERRED`
- **Memory/backpressure & orphans:** Without streaming multipart parsing (`busboy`) and bounded concurrency, concurrent uploads pressure heap. Because `fal.storage.delete()` does **not** exist (`storage.d.ts`), uploads that succeed before an edit fails/`429`/`503`/reload become **remote orphan objects** (mitigable only via short `lifecycle.expiresIn` such as `"1h"`/`"1d"` if supported server-side). `VERIFIED FROM INSTALLED SDK`
- **Draft attachment & `blob:` cleanup:** Local `File` attached to an unbound `conversationId: null` draft is lost on reload (must not be persisted to `localStorage`). Create/revoke `blob:` preview URLs via `URL.createObjectURL` / `URL.revokeObjectURL` on remove, clear, and unmount. None exist today (`0` matches in `src/`). `VERIFIED FROM EXISTING APPLICATION CODE`
- **Frontend `<img>` hardening (`MediaCard.tsx:27`–`33`):** Currently passes raw `file.url` into `<img src>` and `<a href>` (`L54`) with **no URL-scheme allowlist**, **no `referrerPolicy="no-referrer"`**, and **no `crossOrigin`**. Must allow only `https:`, `blob:`, scoped relative paths, and (when `isMock === true`) `data:image/svg+xml;charset=utf-8,...`. `VERIFIED FROM EXISTING APPLICATION CODE`
- **Mobile suitability (`390×844`):** `MediaCard.tsx:47`–`63` uses always-visible footer controls (no hover-only controls), though the `Save` link (`px-2 py-1 text-[11px]`) is smaller than a 44px touch target — new Edit button should use ≥40–44px height/padding on mobile. `VERIFIED FROM EXISTING APPLICATION CODE`

### 4.2 `Composer.tsx` (Read-Only) & Separate UI Assessments
Verbatim `ComposerProps` (`src/components/Composer.tsx:4`–`12`):
```ts
interface ComposerProps {
  value: string;
  onChange: (value: string) => void;
  onSubmit: (value: string) => void;
  isSubmitting: boolean;
  submitError: string | null;
  followUpChips: string[];
  onChipClick: (prompt: string) => void;
}
```
Static footer (`L94`): `<span>Tier 1 · Image generation prototype</span>` (must be preserved). Placeholder (`L73`): `"Describe the image you want to create…"`. `maxLength={2000}` (`L74`). `VERIFIED FROM EXISTING APPLICATION CODE`
- **Option B edit UI (no uploads) without modifying `Composer.tsx`:** **Yes — feasible.** Place an `Edit` button inside `MediaCard.tsx` footer (`TurnItem.tsx` passes `responseId`, `artifactId`, `fileIndex`), and render a sibling active-edit context bar directly above `<Composer />` in `App.tsx` (just like the existing `hasPausedTurn` banner at `App.tsx:129`–`138`). Clicking `Edit` targets that source image; `App.tsx`'s `handleSubmit` routes to `POST /api/edits` instead of `POST /api/chat` when an edit target is active. (Limitation: `Composer.tsx` placeholder text stays `"Describe the image you want to create…"` unless a protected-file exception is separately approved.)
- **Option A upload UI without modifying `Composer.tsx`:** **Yes — feasible as a sibling control**, using a file-picker button + thumbnail preview chip in the bar immediately above `<Composer />` in `App.tsx`. Putting the paperclip button *inside* the `<form>` pill of `Composer.tsx` would require a protected-file exception. `VERIFIED FROM EXISTING APPLICATION CODE`

### 4.3 Source-Turn Eligibility, Thread Switching, Feature 1 & Feature 2 Invariants
- **Eligibility:** Only terminal turns with an image artifact (`snapshot.terminal && imageFiles.length > 0`), matching current server `mode`, not `unavailable`/`404`/`mode_mismatch`/`waiting_for_input`/`pending_submission`, and still present on the server (Mock Mode eviction returns `404`). Original image remains rendered in its own `TurnItem` (`key={turn.responseId}` at `App.tsx:112`) if a child edit fails. `VERIFIED FROM EXISTING APPLICATION CODE`
- **Thread switching & cross-tab conflicts:** `sendPrompt` / `reconcileResponse` / `submitAnswer` use `threadsRef.current` and originating `localThreadId` (anchors confirmed at `useAgentChat.ts:507`, `613`, `788`, `1403`, `1435`, `1706`). A new `submitEdit()` must capture originating `localThreadId` and `conversationId` synchronously pre-`await`. Cross-tab clear events (`rawNewValue: null`) do not wipe active in-memory turns (**`threadStorage.ts:1480`–`1488`** inside `mergeStorageEventUpdate()`; Stage 1 mis-cited `L1055`, which is `pruneOnceForQuota()` inside `savePersistedThreads()`). Under ordinary sequential cross-tab updates, distinct `responseId` entries merge by ID; however, simultaneous stale-read/write races across tabs are not prevented by storage locking, `MAX_PERSISTED_THREADS = 10` (`L24`) / `MAX_PERSISTED_TURNS_PER_THREAD = 30` (`L25`) / quota-fallback pruning (`L1055`) can evict older turns/threads, and `clear_failed` blocks storage merges (`useAgentChat.ts:517`, `threadStorage.ts:1469`). `VERIFIED FROM EXISTING APPLICATION CODE` / `INFERRED`
- **Feature 1 compatibility:** Structurally reusing the existing `ResponseSnapshot` + `answerStateStore` (`MAX_ANSWER_RECORDS=1000`, `MAX_ACTIVE_LOCKS=500`, `MAX_TOMBSTONES=1000`, `MAX_FALLBACK_BLOCKS=1000`, `ANSWER_COOLDOWN_MS=30_000`, `deferredOwnerKeys` at `L123`) + `PendingInputCard` flow fits paused edit turns, `pending_submission`, and uncertain states, **but does not by itself prove all Feature 1 guarantees are preserved unchanged** until edit-specific Feature 1 regression tests run (see §10). `INFERRED`
- **Feature 2 invariants (current disk state):**
  - `THREAD_SCHEMA_VERSION = 1` (`threadStorage.ts:23`). `TURN_ALLOWED_KEYS` (`L69`–`80`) strictly rejects unknown keys (`hasOnlyAllowedKeys`). Adding edit lineage fields (`parentResponseId`, `sourceArtifactId`, `sourceFileIndex`) requires **either** bumping to `schemaVersion: 2` (with v1 migration) **or** adding optional validated keys in v1 — **note:** existing tests assert `schemaVersion: 2` is rejected and protected as a future schema (`verify-frontend.mts:1036`, `4648`–`4650`), and `detectUnsupportedFutureSchemaVersion()` (`threadStorage.ts:755`) prevents overwriting future versions on disk! So adding optional v1 lineage keys keeps v1 compatibility intact without colliding with the `schemaVersion: 2` future-schema tests (confirm `hasOnlyAllowedKeys` accepts optional keys while rejecting unknown keys).
  - Never persist edit instruction text, uploaded files, `blob:` URLs, full snapshots, signed CDN URLs, or `urlExpiresAt` to `localStorage` (`creova.active_threads.v1`); on reload, show `"Prompt text wasn’t saved on this device."` and re-fetch lineage/media URLs via `GET /api/responses/:id`.
  - Current tree also reflects newer Feature 2 additions (`useAgentChat.ts` `1887` lines with `canOpenStreamForTurn`, importing `evaluateAnswerSnapshotForCommit` from `src/lib/threadStorage.ts:2144`; `threadStorage.ts` `2268` lines; `ThreadSwitcher.tsx` `178` lines; `verify-frontend.mts` `56` direct `test()` calls + `1` standalone async IIFE at `L1780`–`1838` = `57` runtime tests — see §10; `docs/creova-feature-2-closeout-evidence.md` `161` lines). Feature 2 is **not** reopened here; existing documented limitations remain unchanged. `VERIFIED FROM EXISTING APPLICATION CODE`
- **`StrictMode`, auto-scroll, CSP & Vite proxy:** `React.StrictMode` enabled (`src/main.tsx:7`); `App.tsx:51`–`53` auto-scrolls `endRef` on `[turns]` (edits appending a new turn scroll smoothly); `index.html` and `server/index.ts` have **no CSP** or **CORP** headers (if CSP is added, `img-src` must explicitly allow `'self'`, `blob:`, `data:` for mock SVG only, and fal CDN origins); `vite.config.ts:9`–`14` proxies `/api` to `http://localhost:3001` with default buffering/timeout settings. `VERIFIED FROM EXISTING APPLICATION CODE`
- **Mock Mode (`server/mockAgent.ts`):** `MAX_MOCK_SESSIONS = 100` (`L13`), lock-aware eviction (`L171`–`189`, oldest unlocked terminal first), inline SVG `data:image/svg+xml` fixtures (`L119`–`139`, never persisted to `localStorage`), `mockTickDelayMs = 200` (`L84`). Adding mock edit support only needs a distinct mock SVG badge (e.g., `EDITED MOCK FIXTURE`) + optional `parentResponseId`/`sourceArtifactId` metadata on `MockSession` + failure simulation keyword. **Provenance edge (`TurnItem.tsx`):** The turn badge expression (`TurnItem.tsx:104`: `snapshot?.isMock || (!snapshot && turn.mode === "mock")`) falls back to `turn.mode` when `snapshot` is absent, whereas `TurnItem.tsx:260` and `L312` pass `isMock={snapshot?.isMock ?? false}` to `MediaCard` (so `MediaCard` receives `false` when `snapshot` is absent). This creates a **potential display or rendering inconsistency** if `MediaCard` is ever rendered or extended to gate behavior on `isMock` without a snapshot; no runtime failure has been observed in existing code. `VERIFIED FROM EXISTING APPLICATION CODE` / `INFERRED`
- **`scripts/security-scan.mjs` (`L319`–`370`):** Enforces `localStorage` confinement (`ALLOWED_LOCALSTORAGE_SOURCE = "src/lib/threadStorage.ts"`), forbids `sessionStorage`, `indexedDB`, `document.cookie`, `caches.*`, and scans for 4 credential literal regexes (`fal_key_literal`, `sk_secret_token_literal`, `bearer_token_literal`, `auth_key_header_literal`). It does **not** currently flag `URL.createObjectURL`, `FileReader`, `FormData`, `fetch`, or `data:` URLs. `VERIFIED FROM EXISTING APPLICATION CODE`

---

## 5. Verification Script Map & Proposed Mock-Only Tests

### `package.json` Scripts (`L9`–`21`)
| Script | Command | Test Suites Invoked |
| --- | --- | --- |
| `npm run verify` | `node scripts/verify.mjs` | `[1/7]` typechecks + builds (`vite build`, `tsc -p tsconfig.server.json`), `[2/7]` SDK pin/portability, `[3/7]` dotenv isolation, `[4/7]` live-no-key/validation/mock-202/idempotency/SSE, `[5/7]` `AcceptedIdempotencyStore`, `[6/7]` SSE lifecycle, `[7/7]` `scripts/security-scan.mjs`. **Does NOT invoke `verify-feature1.mjs` or `verify-frontend.mts`.** |
| *(manual)* | `node scripts/verify-feature1.mjs` | Feature 1 backend suite (`3140` lines; *Stage 1 historical note inaccurately stated it used no `runTest()`/`test()`. **Reconciled in §10:** defines `async function test(name, fn)` at `L84`–`88` with **`28` direct `test()` calls***). |
| *(manual)* | `.\node_modules\.bin\tsx.cmd scripts/verify-frontend.mts` | Frontend pure-helper/SSR suite (`56` direct `test()` calls + `1` standalone async IIFE at `L1780`–`1838` = **`57` runtime tests**; `docs/phase-2-report.md`'s `32/32` and `docs/creova-feature-2-closeout-evidence.md`'s `45` are historical records). |

`VERIFIED FROM EXISTING APPLICATION CODE`

### Proposed Mock-Only Tests (Not Executed)
- **Backend:** Valid/invalid edit creation (`POST /api/edits`), missing-key `503`, `400` instruction/opaque-ID validation, cross-conversation artifact forgery rejection, evicted/404 mock source rejection, `AcceptedIdempotencyStore` payload-hash mismatch `409`, chained mock edit (`A → B → C`) preserving `A`, edit turn pausing for clarification/approval & `pending_submission`, SSE disconnect safety, sanitized errors (no leaked URLs/keys). If uploads added: dedicated upload rate limiter, magic-byte rejection (SVG/GIF/polyglot), size/pixel cap rejection, upload idempotency.
- **Frontend:** URL-scheme allowlist (`https:`/`blob:`/mock-only `data:image/svg+xml` vs. `javascript:`/live `data:`), `MediaCard` `referrerPolicy` & `Edit` button visibility/touch target, active-edit context cancellation on thread switch/clear, pre-202 originating-thread binding, optional v1 lineage persistence round-trip (omitting prompt/URLs/`blob:`/`File`), `schemaVersion: 2` future-schema protection preserved, `URL.revokeObjectURL` cleanup (if uploads added).
- **Planned future browser checks (implementation stage only):** `1280×800` desktop and `390×844` mobile — edit flow, failed edit leaving original intact, reload lineage/placeholder display, horizontal overflow, touch targets (`≥40–44px`), and upload preview/remove (if uploads included).

---

## 6. Architecture Options, Recommendation & Effort Estimates

### Options Comparison
| Option | Summary | Key Gate / Blocker |
| --- | --- | --- |
| **Option A — Agent workflow + uploads** | Generated-image editing + user-image uploads via `agent.responses.create()`. | **Blocked:** opaque Agent media-model routing + unverified `fal.storage.upload()` permission + no `storage.delete()` orphan cleanup. |
| **Option B — Agent workflow, no uploads** | Single-image editing of CREOVA-generated images via `fal.input_artifact` / `input_image` on `agent.responses.create()`. | **Blocked on compliance:** opaque Agent routing (cannot pin `google/nano-banana-2.1/edit` or `openai/gpt-image-2/edit`). Technically cleanest SDK fit if routing is authoritatively confirmed. |
| **Option C1 — Hybrid (direct edit + reinject to Agent)** *(optional uploads)* | Agent SDK handles text-to-image; edits call direct permitted endpoint (`fal.queue.submit`), then reinject edited URL back into Agent conversation. | **Blocked:** `google/nano-banana-2.1/edit` schema absent locally; direct-model key permission unverified; `fal.queue.submit()` **also hardcodes `maxRetries: 3`** (`QUEUE_RETRY_CONFIG`, `queue.js:33`–`38`, `66`; see §10); reinjection requires either `input_image` or `fal.storage.upload()` (cost/context risk). *(`photaOutput` resolved locally — see §10.)* |
| **Option C2 — Direct edit-to-edit chaining** *(optional uploads)* | Direct permitted endpoint (`fal.queue.submit`) chains edits directly without reinjecting into Agent memory. | **Same schema/permission/retry blockers as C1**, plus **loses Agent conversational continuity** (subsequent text turns in Agent won't see the edited image). |

**Evidence-based recommendation:** Do **not** begin Stage 2 implementation until the **one blocking question** is resolved by the hiring team / authoritative docs:
1. **If the company confirms Agent routing stays within permitted models** → choose **Option B** (smallest, safest, preserves full Agent continuity and Feature 1 clarification/approval flows).
2. **If strict client-enforced model pinning is mandatory** → choose **Option C2** (or **C1** if Agent follow-up continuity is required) using `fal.queue.submit()` against `openai/gpt-image-2/edit` only once direct-model key permission is confirmed (`photaOutput` is resolved locally at `endpoints.d.ts:36430`–`36435`; keep `google/nano-banana-2.1/edit` disabled until authoritative schema arrives). **Important retry caveat (reconciled in §10):** both `fal.run()` (`client.js:54`–`58`) and `fal.queue.submit()` (`queue.js:33`–`38`, `66`, no per-call `maxRetries: 0` override in `queue.d.ts`) hardcode **`maxRetries: 3`**; prefer `fal.queue.submit()` for **non-blocking async reload survival**, not because it avoids 3 retries.
3. Treat **user-image uploads** strictly as a conditional incremental add-on after core editing passes.

### Proposed Implementation Files (Proposals Only — Not Created/Edited)
- **Shared/types:** `shared/types.ts` (edit request/lineage types, optional health capability flags).
- **Backend:** `server/routes/edits.ts` *(or route inside `server/routes/chat.ts`)*, `server/idempotency.ts` (canonical payload-hash check), `server/validation.ts` (edit validators; magic-byte/header checks if uploads), `server/errors.ts` (edit/upload error mapping), `server/mockAgent.ts` (mock edit lineage + SVG badge), `server/snapshot.ts` (optional `revision`/`lineage` fields). *(If Option C: `server/editJobs.ts` bounded queue tracker.)*
- **Frontend:** `src/lib/mediaUrl.ts` (URL-scheme allowlist), `src/components/MediaCard.tsx` (`Edit` button, `referrerPolicy`, mobile touch target), `src/components/TurnItem.tsx` (pass edit callback + lineage badge), `src/App.tsx` (sibling active-edit bar above untouched `Composer.tsx`), `src/hooks/useAgentChat.ts` (`submitEdit` + originating-thread binding), `src/lib/types.ts` + `src/lib/threadStorage.ts` (optional v1 lineage fields).
- **Tests / docs:** `scripts/verify.mjs` or `scripts/verify-feature3.mjs`, `scripts/verify-frontend.mts`, `docs/phase-3-report.md` *(future)*.

### Separate Effort Estimates (Focused Engineering Hours)
| Scope | Estimated Effort | Notes |
| --- | ---: | --- |
| **Option B core editing (no uploads)** | **4–6 h** | Lowest complexity; reuses `agent.responses.create()` + SSE + Feature 1 flows + `MediaCard`/sibling bar + lineage + tests. |
| **Option C1 hybrid core editing (no uploads)** *(if viable)* | **7–10 h** | Adds `fal.queue` job tracker, `ResponseSnapshot` adapter, `openai/gpt-image-2/edit` schema wiring, plus Agent reinjection state/error handling. |
| **Option C2 direct edit-to-edit core editing (no uploads)** *(if viable)* | **5.5–8 h** | Same `fal.queue` tracker + `ResponseSnapshot` adapter as C1, without Agent reinjection complexity. |
| **Upload add-on (incremental on top of core)** | **+4–6 h** | Requires dedicated `POST /api/uploads` route + stricter rate limiter + streaming multipart parser (`busboy`) + magic-byte/dimension checks + orphan `expiresIn` policy + `blob:` preview/revoke UI + security tests. |

---

## 7. Risks, Hard Blockers & Unresolved Questions

- **Hard Blocker 1 — Unverified key permissions:** Local evidence does not confirm Agent editing, direct model calls, or `fal.storage.upload()` permissions.
- **Hard Blocker 2 — Opaque Agent routing:** Cannot enforce permitted edit model IDs via `agent.responses.create()`.
- **Hard Blocker 3 — Missing `google/nano-banana-2.1/edit` local schema:** Absent from `node_modules/@fal-ai/client/src/types/endpoints.d.ts` (*`photaOutput` for `openai/gpt-image-2/edit` was unread in Stage 1 and resolved post-Stage-1 at `endpoints.d.ts:36430`–`36435` — see §10*).
- **Risk — `fal.run` hardcoded retries & `storage.js` multipart retries:** Both ignore `createFalClient()`'s `retry: { maxRetries: 0 }`.
- **Risk — No `fal.storage.delete()`:** Orphan remote uploads cannot be deleted programmatically after post-upload failures/reloads.
- **Risk — Missing payload-hash check in `AcceptedIdempotencyStore`:** Key reuse with a different image/instruction silently returns the prior task.
- **Risk — No `Content-Security-Policy`, `Cross-Origin-Resource-Policy`, or `<img src>` URL-scheme allowlist** (and Mock Mode uses `data:image/svg+xml`).
- **Unresolved Questions:** Exact company-key permission preset; remote artifact TTL & cross-conversation reuse; whether `responses.retrieve()` re-signs expired URLs; whether `fal.queue.cancel()` stops running compute/credits; whether duplicate paid submissions can occur remotely under `QUEUE_RETRY_CONFIG` (`maxRetries: 3` confirmed locally — see §10) when no `idempotencyKey` option is exposed in `queue.d.ts`.

---

## 8. Read-Coverage Table

| Status | Path | Range / Notes |
| --- | --- | --- |
| `FULL` | `package.json`, `node_modules/@fal-ai/client/package.json` | 1–44, 1–69 |
| `FULL` | `node_modules/@fal-ai/client/src/agent/client.d.ts`, `agent/index.d.ts`, `agent/queue.d.ts`, `agent/response.d.ts`, `agent/response.js`, `agent/types.d.ts` | Full declarations + `response.js` runtime |
| `FULL` | `node_modules/@fal-ai/client/src/client.d.ts`, `client.js`, `index.d.ts`, `config.d.ts`, `queue.d.ts`, `response.d.ts`, `storage.d.ts`, `storage.js` (P1: 1–250, P2: 251–314), `realtime/index.d.ts`, `types/client.d.ts` | Full across Passes 1–3 |
| `FULL` | `server/agentClient.ts`, `server/snapshot.ts`, `server/env.ts`, `server/index.ts`, `server/errors.ts`, `server/idempotency.ts`, `server/validation.ts`, `shared/types.ts` | Full reads |
| `FULL` | `src/components/Composer.tsx`, `MediaCard.tsx`, `Header.tsx`, `TurnItem.tsx`, `src/App.tsx`, `src/index.css`, `src/main.tsx`, `src/lib/types.ts` | Full reads |
| `FULL` | `index.html`, `vite.config.ts`, `tsconfig.json`, `tsconfig.server.json`, `.gitignore` | Full reads |
| `PARTIAL` | `package-lock.json` | Pass 2 `Select-String` (`lockfileVersion`, `@fal-ai/*`, multipart/image deps); Pass 1 `ConvertFrom-Json` failed |
| `PARTIAL` | `node_modules/@fal-ai/client/src/agent/client.js` | L80–155 of 328 |
| `PARTIAL` | `node_modules/@fal-ai/client/src/agent/transport.js` | L110–159 of 159 |
| `PARTIAL` | `node_modules/@fal-ai/client/src/queue.js` | `Select-String` matches for queue methods (`QUEUE_RETRY_CONFIG` exact `maxRetries` value not read) |
| `PARTIAL` | `node_modules/@fal-ai/client/src/types/common.d.ts` | L1–120 of 137 |
| `PARTIAL` | `node_modules/@fal-ai/client/src/types/endpoints.d.ts` | L1–80, L65010–65028, `GptImage2Input`/`GptImage2EditInput`/`GptImage2EditOutput` alias + model-ID `Select-String` (`photaOutput` not read) |
| `PARTIAL` | `server/routes/chat.ts` | L1–978 read across Pass 1 (1–260, 261–520, 521–880) + Pass 2 (881–978) — complete by combined ranges *(historical Stage 1 label retained; flagged in §10 as contradictory with its combined-range note)* |
| `PARTIAL` | `server/mockAgent.ts` | L1–210, L400–640, L860–946 of 946 |
| `PARTIAL` | `server/answerStore.ts` | L1–110 of 1276 |
| `PARTIAL` | `src/hooks/useAgentChat.ts` | L1500–1605 of 1887 + symbol anchors *(`L507`, `613`, `788`, `1403`, `1435`, `1706` were symbol-start anchor lookups, not full function reads — see §10)* |
| `PARTIAL` | `src/lib/threadStorage.ts` | L22–95, L95–128, L125–190 of 2268 + schema/cap `Select-String` |
| `PARTIAL` | `src/components/ThreadSwitcher.tsx` | Line count (`178`) + upload/CSP `Select-String` |
| `PARTIAL` | `scripts/security-scan.mjs`, `scripts/verify.mjs`, `scripts/verify-frontend.mts`, `scripts/verify-feature1.mjs` | Targeted ranges / `Select-String` |
| `PARTIAL` | `docs/phase-1-report.md`, `phase-2-report.md`, `technical-audit.md`, `feature-2-architecture-inspection.md`, `creova-feature-2-closeout-evidence.md` | Headings / permission-keyword `Select-String` only |
| `NOT INSPECTED` | 46 remaining candidate files in `node_modules/@fal-ai/client` | Excluded by 40-file SDK routine scan cap (`SDK_CANDIDATES=86`, `SDK_SELECTED=40`, `SDK_BYTES=149558`, `SDK_SKIPPED_FILTER=44`, `SDK_UNINSPECTED_CAP=46`) |
| `NOT INSPECTED` | `src/components/PendingInputCard.tsx`, `src/lib/answerState.ts` | Targeted media/upload `Select-String` only in Pass 2 (no full read) |
| `NOT INSPECTED` | Runtime Node.js version | Execution prohibited |

---

## 9. Integrity Results

- **Persistent-session check status:** The tool runner starts a new PowerShell process per tool call, so baseline capture, inspection, and final comparison were executed inside **three self-contained single-session PowerShell scripts** (each preserved `$initialStatus`, `$initialHashes`, and `$failedChecks` in memory from start to finish within its own session).
- **`package.json` / `package-lock.json` `diff --stat`:** `<empty>`, exit code `0`.
- **Filtered Git status (initial vs. final — `GIT_STATUS_IDENTICAL=True` in all 3 passes; `29` visible paths: `13 M`, `16 ??`, `0` redactions):**
  - `M`: `docs/phase-1-report.md`, `docs/technical-audit.md`, `scripts/verify.mjs`, `server/errors.ts`, `server/index.ts`, `server/mockAgent.ts`, `server/routes/chat.ts`, `server/snapshot.ts`, `shared/types.ts`, `src/App.tsx`, `src/components/TurnItem.tsx`, `src/hooks/useAgentChat.ts`, `src/lib/types.ts`
  - `??`: `docs/creova-feature-2-closeout-evidence.md`, `docs/feature-2-architecture-inspection.md`, `docs/feature-2-doc-only-closeout-cleanup-summary.md`, `docs/feature-2-metadata-cooldown-closeout-conclusion.md`, `docs/feature-2-targeted-closeout-conclusion.md`, `docs/feature-2-targeted-fixes-summary.md`, `docs/phase-2-report.md`, `scripts/security-scan.mjs`, `scripts/verify-feature1.mjs`, `scripts/verify-frontend.mts`, `server/answerStore.ts`, `server/validation.ts`, `src/components/PendingInputCard.tsx`, `src/components/ThreadSwitcher.tsx`, `src/lib/answerState.ts`, `src/lib/threadStorage.ts`
  - *(Note: Git status omits ignored files and cannot prove ignored outputs such as `dist/`, `dist-server/`, or `.env` are unchanged.)*
- **Aggregate dirty/scanned hashes:**
  - Pass 1: `CHECKED=84`, `MISMATCHES=0`
  - Pass 2: `CHECKED=37`, `MISMATCHES=0`
  - Pass 3: `CHECKED=6`, `MISMATCHES=0`
- **Protected-file exact before/after SHA-256 (Pass 1):**

| Path | Pre-Inspection SHA-256 | Post-Inspection SHA-256 | Matches Baseline |
| --- | --- | --- | --- |
| `docs/phase-1-report.md` | `27B6F7D7C583DB9692524654C03F14FB0FBBE620B4B1340D66E39CE203970329` | `27B6F7D7C583DB9692524654C03F14FB0FBBE620B4B1340D66E39CE203970329` | `True` |
| `docs/technical-audit.md` | `27854A09351475D0B923533FFBA00B9687D1B2EFF0766383B54D5DE884D19A58` | `27854A09351475D0B923533FFBA00B9687D1B2EFF0766383B54D5DE884D19A58` | `True` |
| `src/components/Composer.tsx` | `6B5D98C5E55685ED8C9A47911A50FD8DBA06D7B5617A0C3A903C91D59AB1C088` | `6B5D98C5E55685ED8C9A47911A50FD8DBA06D7B5617A0C3A903C91D59AB1C088` | `True` |
| `docs/feature-2-architecture-inspection.md` | `C71A0D5FCD994A558575EEA927B14441CE7914D12168EFDAF1FBBB098FDF77A1` | `C71A0D5FCD994A558575EEA927B14441CE7914D12168EFDAF1FBBB098FDF77A1` | `True` |

- **Reparse summary:** Pass 1: `"235 checked, 0 reparse points found"`; Pass 2: `"52 checked, 0 reparse points found"`; Pass 3: `"16 checked, 0 reparse points found"`.
- **Failed inspection commands:**
  1. `PARSE package-lock.json` via PowerShell 5.1 `ConvertFrom-Json` (Pass 1) — `"Cannot process argument because the value of argument \"name\" is not valid."` (empty-string `""` root key in `lockfileVersion: 3`); prevented JSON-object parsing in Pass 1 only — resolved via `Select-String` in Pass 2 (`PASS2_FAILED_CHECKS=0`).
  2. `rg` binary not found in Pass 1 — fell back to `Select-String -Encoding UTF8 -LiteralPath` on validated exact files (no search coverage lost for selected files).
  - Pass 2 & Pass 3: `0` failed checks.

Based on the recorded checkpoints above, Pass 1 exact protected-file before/after SHA-256 values matched baseline (`True` for all four files), and reported aggregate hash checks returned `MISMATCHES=0` across Passes 1–3 (`CHECKED=84`, `37`, `6`), with `GIT_STATUS_IDENTICAL=True` within each pass. **Limitation:** Exact protected-file before/after SHA-256 hashes for Passes 2 and 3 are **`UNAVAILABLE FROM REPOSITORY`** (`NOT INSPECTED / UNAVAILABLE`), so this report cannot independently verify exact Pass 2/3 protected-file hashes from the recorded table alone. Matching checkpoint hashes also establish equal contents at those checkpoints only (not that no transient edit was reverted between them), and ignored files remain outside Git-status coverage. Note also that `src/hooks/useAgentChat.ts` (`1887` lines), `src/lib/threadStorage.ts` (`2268` lines), `src/components/ThreadSwitcher.tsx` (`178` lines), and `scripts/verify-frontend.mts` (`56` direct `test()` calls + `1` async IIFE = `57` runtime tests; reconciled in §10) reflect a newer working tree than earlier conversation snapshots. Stage 1 inspection is **complete** with the blockers listed in Section 7; no implementation or live API calls were performed.

---

## 10. Evidence Reconciliation Addendum (Post-Stage-1 Independent Review)

This addendum records findings verified after Stage 1 without retroactively altering Stage 1's historical read-coverage log (§8) or integrity summary (§9).

### 10.1 Test-Count Reconciliation (`verify-frontend.mts` 56 vs. 57 & `verify-feature1.mjs`)
- **`scripts/verify-frontend.mts` (`5218` lines) — `56` vs. `57` RESOLVED from source:**
  - `function test(name: string, fn: () => void)` (`L87`–`91`) runs `fn()`, increments `passed += 1` (`L89`), and logs ``PASS [${passed}]: ${name}`` (`L90`).
  - There are **`56` direct, unindented `test(...)` calls** (`0` indented, `0` near loops/wrappers; the only other `\btest\s*\(` match is a regex `.test()` at `L767`). Immediately before `[42]` (`L3862`) are the `[L5]`–`[§12D]` tests (`L3697`–`L3838`); `[42]`–`[57]` are `16` consecutive bracketed calls (`L3862`–`L5182`).
  - **Plus `1` standalone async IIFE** (`await (async () => { ... })()`, **`L1780`–`1838`**) that increments `passed += 1` at `L1836` and prints ``PASS [${passed}]: F2: bounded hydration queue (max 2), halt on 429/503, and intentional close vs onerror`` at `L1837`.
  - **Exact total runtime tests: `56 + 1 = 57` (`PASS [1]`–`PASS [57]`).** *(Note: user-reported runtime `PASS [1]`–`[57]` output is not independently executed or stored as raw logs in this repository.)* `VERIFIED FROM EXISTING APPLICATION CODE`
  - Historical doc snapshots: `docs/phase-2-report.md` (`32/32`) and `docs/creova-feature-2-closeout-evidence.md` (`45`, `[1]`–`[41]` + `[42]`–`[45]`) record earlier working trees. `VERIFIED FROM AUTHORITATIVE LOCAL DOCUMENTATION`
- **`scripts/verify-feature1.mjs` (`3140` lines):** Contradicts Stage 1's `L168` note. Source defines `async function test(name, fn)` at `L84`–`88` (`passed += 1` at `L86`, ``PASS [${passed}]: ${name}`` at `L87`) with **`28` direct, unindented `test(...)` calls**. `VERIFIED FROM EXISTING APPLICATION CODE`

### 10.2 Post-Stage-1 SDK Findings (`@fal-ai/client@1.11.0-alpha.4`)
- **Queue retries (`node_modules/@fal-ai/client/src/queue.js`):** `QUEUE_RETRY_CONFIG` (`L33`–`38`) sets `maxRetries: 3, baseDelay: 1000, maxDelay: 60000, retryableStatusCodes: retry_1.DEFAULT_RETRYABLE_STATUS_CODES` — used by **`submit()` (`L66`)** and **`result()` (`L221`)**. `QUEUE_STATUS_RETRY_CONFIG` (`L40`–`45`) sets `maxRetries: 5, baseDelay: 1000, maxDelay: 30000, retryableStatusCodes: [...DEFAULT_RETRYABLE_STATUS_CODES, 500]` — used by `status()` (`L85`). `cancel()` (`L226`–`242`) passes no explicit `retry` override (inherits client `config.retry`). `queue.d.ts` has `0` hits for `idempotency`, `maxRetries`, or `retry`. `fal.subscribe()` (`client.js:63`–`70`) delegates to `queue.submit()`, `queue.subscribeToStatus()`, and `queue.result()`, inheriting `QUEUE_RETRY_CONFIG` (`maxRetries: 3`). `VERIFIED FROM INSTALLED SDK`
- **`photaOutput` (`node_modules/@fal-ai/client/src/types/endpoints.d.ts:36430`–`36435`):** `export type photaOutput = { images: Array<ImageFile>; };`. Exact 6 permitted model-ID hits in `endpoints.d.ts`: `fal-ai/flux/dev` (`L61135`), `fal-ai/flux/schnell` (`L61159`), `openai/gpt-image-2` (`L65015`), `openai/gpt-image-2/edit` (`L65019`); `google/nano-banana-2.1` and `google/nano-banana-2.1/edit` are `ABSENT`. `VERIFIED FROM INSTALLED SDK`
- **`storage.js` retries, header quirk & `Buffer` direct helpers:**
  - `storage.js:21` exports `OBJECT_LIFECYCYLE_PREFERENCE_HEADER = "x-fal-object-lifecycle-preference"` (note SDK spelling typo `LIFECYCYLE`), whereas `initiateUpload()` (`L139`) sets `"X-Fal-Object-Lifecycle"`.
  - `initiateUpload()` (`L141`–`151`) uses `dispatchRequest()` with no explicit `retry` option (inherits `config.retry`, `{ maxRetries: 0 }` in CREOVA). Single-shot `PUT` (`L276`–`282`) calls `fetch()` directly with no retry loop. Multipart `uploadPart()` (`L183`–`212`) retries via its own `for` loop (`maxAttempts`, default `3`), independent of `maxRetries: 0`.
  - Direct local helpers imported by `storage.js` (`request.js`, `utils.js`, `retry.js`, `response.js`, `config.js`) all show **`0` `\bBuffer\b` hits**. `VERIFIED FROM INSTALLED SDK`
- **Client runtime vs. remote guarantees:** Client SDK inspection does **not** prove account permissions, model availability, billing, remote cancellation behavior, or deployed runtime Node version (`REQUIRES LIVE API OR ACCOUNT-PERMISSION VERIFICATION` / `NOT INSPECTED / UNAVAILABLE`).

### 10.3 Source Citation, Idempotency, Reuse & `isMock` Clarifications
- **`server/idempotency.ts` (`100` lines, full read):** `AcceptedIdempotencyStore` stores `{ responseId, conversationId }` and `expiresAt` in a `Map<string, CacheEntry>` (`DEFAULT_TTL_MS = 10 min`, `DEFAULT_MAX_ENTRIES = 500`) with an `inFlight` `Map<string, Promise<AcceptedTask>>`; `runOnce()` accepts only `(key, factory)` and contains no payload-hash parameter, storage, or mismatch/`409` check. `VERIFIED FROM EXISTING APPLICATION CODE`
- **`server/validation.ts:39`–`63`:** `validateOpaqueId()` rejects `/` and `\`, so slash-containing model IDs require a separate strict allowlist. `VERIFIED FROM EXISTING APPLICATION CODE`
- **`server/index.ts:31`–`33` vs. `server/env.ts:21`–`27`:** Express registers `app.get("/api/health", ...)` in `server/index.ts:31`–`33`; `getHealthState()` lives in `server/env.ts:21`–`27`. `VERIFIED FROM EXISTING APPLICATION CODE`
- **`src/lib/threadStorage.ts`:** Cross-tab `rawNewValue === null` handling (`ignoredClear: true`) is at `L1480`–`1488` inside `mergeStorageEventUpdate()` (`L1448`–`1602`); `L1055` is `pruneOnceForQuota()` inside `savePersistedThreads()`. `evaluateAnswerSnapshotForCommit` lives at `threadStorage.ts:2144` (not `src/lib/answerState.ts`). `VERIFIED FROM EXISTING APPLICATION CODE`
- **`TurnItem.tsx` `isMock` provenance:** `TurnItem.tsx:104` uses `snapshot?.isMock || (!snapshot && turn.mode === "mock")` for badge display, while `L260` and `L312` pass `isMock={snapshot?.isMock ?? false}` to `MediaCard` (per-turn snapshot provenance, not global `health.mode`). When a turn has no snapshot and `turn.mode === "mock"`, the badge can indicate Mock Mode while `MediaCard` receives `false`; this could make the badge and media handling disagree, including for Mock-only SVG rendering. This is a potential inconsistency from the source paths, not a confirmed runtime failure. `MediaCard.tsx` (`L27`–`33`) renders `<img src={file.url}>` with no URL-scheme allowlist, `referrerPolicy`, or `crossOrigin`; `Save` link (`L53`–`62`) uses `px-2 py-1 text-[11px]`. `VERIFIED FROM EXISTING APPLICATION CODE`
- **Feature 1 regression tests needed before claiming reuse preserves guarantees:** Paused edit turn, `pending_submission` on edit, `409 input_uncertain`, cooldown/reconciliation gating, and cross-tab sequence arbitration on lineage-bearing turns. `INFERRED`

### 10.4 Historical Integrity Gaps & Status Reconciliation
- **Stage 1 Pass 2 & Pass 3 protected-file hashes:** Exact before/after SHA-256 values for Stage 1 Passes 2 and 3 are **`UNAVAILABLE FROM REPOSITORY`** (§9 records exact protected-file before/after SHA-256 for Pass 1 only). `NOT INSPECTED / UNAVAILABLE`
- **Status-count delta (`29` → `30`):** Stage 1 recorded `29` visible paths (`13 M`, `16 ??`). Current secret-excluded status has **`30` visible paths (`13 M`, `17 ??`)**; the single additional untracked entry is `docs/feature-3-architecture-inspection.md` (no timing or authorship inferred). `VERIFIED FROM EXISTING APPLICATION CODE`
- **Historical `server/routes/chat.ts` coverage label:** §8 retains Stage 1's historical `PARTIAL` label alongside its `"complete by combined ranges"` note rather than retroactively rewriting it to `FULL`. `VERIFIED FROM EXISTING APPLICATION CODE`
- **Still unavailable:** Runtime Node.js version, `.npmrc` (excluded by secret rules), all four live `fal.ai`/account permissions, remote cancellation/billing guarantees, and raw execution logs for prior test runs. `NOT INSPECTED / UNAVAILABLE` / `REQUIRES LIVE API OR ACCOUNT-PERMISSION VERIFICATION`
