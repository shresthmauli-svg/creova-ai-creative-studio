# CREOVA — AI Creative Studio

A conversational AI creative workspace built with React, Vite, TypeScript, Tailwind CSS, Express, and the official **fal Agent SDK** (`@fal-ai/client@1.11.0-alpha.4`).

> **Current status:** Phase 1 — **Tier 1 implemented** (all builds, type checks, error paths, mock SSE, and automated verification checks passed). **Live image generation test is currently `BLOCKED — Missing FAL_KEY`.** Developers must supply their own server-side `FAL_KEY`; no personal API keys are committed to this repository. Tier 2 has not been started.

---

## Product Scope

### Version 1 — Tier 1 (Implemented)
- Conversational chat workspace opening directly into the creative studio (no marketing landing page).
- Static informational **`Model: Auto`** label (no fake model picker).
- Starter prompt chips and contextual follow-up chips that **only populate the composer** (never auto-submit).
- Server-side integration with the official fal Agent SDK (`createFalClient().agent`) using `@fal-ai/client@1.11.0-alpha.4`.
- Two-step asynchronous request architecture: `POST /api/chat` (`202 Accepted`) → `GET /api/responses/:id/stream` (SSE full-snapshot streaming).
- Multi-turn frontend state array keyed by `responseId` so Turn 2 never overwrites Turn 1 messages or generated images.
- Honest generation status pills (`Queued`, `Running`, `Waiting for input`, `Completed`, `Failed`, `Cancelled`, `Incomplete`) and loading placeholder cards (no invented percentages).
- Non-interactive `waiting_for_input` display with clean stream closure and Tier 2 notice.
- Image card rendering with download action and broken/expired URL fallback.
- Server-side `FAL_KEY` handling, explicit `MOCK_AGENT=true` mode (never silent fallback), missing-key HTTP `503` handling, submit lock, bounded single-process idempotency store (caching `202` responses only), and basic rate limiting.

### Version 1 — Tier 2 (Planned — 7-hour timebox; realistic effort 5.5–8.5 hrs)
1. **Basic text-based agent questions & approvals** (`1.0 hr`) — interactive `responses.answer()` flow for `waiting_for_input`.
2. **Second generation modality (video or image)** (`1.0–1.5 hrs`) — video generation & playback via Agent intent routing.
3. **Active-thread persistence** (`0.5–1.0 hr`) — persist `conversationId` + `activeResponseId` in `localStorage` for refresh recovery.
4. **Image upload & image editing** (`1.0–1.5 hrs`) — MIME/size validated upload via `fal.storage.upload`, sending `input_image` (or reusing `fal.input_artifact`).
5. **Better generation progress & error recovery** (`0.5–1.0 hr`) — `responses.cancel()`, richer `fal.operation` labels, and explicit reconnect vs regenerate actions.
6. **Image-to-video workflow** (`1.0–1.5 hrs`) — **dependency note:** *uploaded-image-to-video* depends on image upload support (#4) and must be cut if #4 is cut; *animating an agent-generated image* via `fal.input_artifact` is separate and does not inherently depend on uploads.
7. **Polished image cards & video player** (`0.5–1.0 hr`) — refined aspect-ratio framing and metadata/expiry polish.

### Version 2 — Prioritised Roadmap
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

---

## Architecture Overview

```text
React + Vite + TypeScript (port 5173, proxies /api -> 3001 in dev)
  1. POST /api/chat { prompt, conversationId?, idempotencyKey }
        ──▶ 202 Accepted { responseId, conversationId, mode, deduplicated }
  2. GET  /api/responses/:id/stream (Server-Sent Events)
        ──▶ event: snapshot (full AgentResponseView snapshot; UI replaces state)
        ──▶ event: done (closes EventSource on terminal or waiting_for_input)
        ──▶ event: error_event (safe error payload; never leaks stack/keys)

Express + TypeScript (port 3001; serves dist/ in production)
  ├── GET /api/health  -> { ok: true, mode: "live" | "mock", falKeyConfigured }
  ├── server/agentClient.ts -> createFalClient({ credentials, retry: { maxRetries: 0 } }).agent
  ├── server/idempotency.ts -> bounded single-process Map (caches accepted 202 only)
  └── server/mockAgent.ts   -> 2 static fixtures when MOCK_AGENT=true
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
If `FAL_KEY` is missing in live mode, the server stays up, `/api/health` reports `falKeyConfigured: false`, and `POST /api/chat` returns HTTP `503`. It never silently falls back to mock mode.

### 5. Build, Type-Check, Verify & Production Start
```bash
npm run typecheck   # checks frontend (tsconfig.json) and backend (tsconfig.server.json)
npm run build       # builds dist/ and dist-server/
npm run verify      # runs zero-credit reproducible checks (no fal API calls)
npm start           # serves API + static dist/ from Express on PORT
```

---

## Known Limitations (Tier 1)
- **Single-process idempotency:** The in-memory map (`TTL 10 min`, `max 500 entries`) only deduplicates requests on the current Express process; it does not survive restarts or horizontal scaling.
- **No interactive replies yet:** When the Agent returns `waiting_for_input`, the UI shows the question and asks the user to try a more specific prompt (`responses.answer()` is Tier 2).
- **No persistence across page refreshes:** Conversation state is held in browser memory during Tier 1 (active-thread persistence is Tier 2).
- **No authentication:** Rate limiting (`30 req / 10 min / IP` on `POST /api/chat`), body caps (`256kb`), and prompt length limits (`2000 chars`) provide basic prototype safeguards only. Do not expose a live `FAL_KEY` publicly without a low fal balance/spend cap or access control.
- **Live smoke test status:** Pending developer-supplied `FAL_KEY`.

---

## Documentation
- [Technical Audit](docs/technical-audit.md)
- [Phase 1 Implementation & Verification Report](docs/phase-1-report.md)
