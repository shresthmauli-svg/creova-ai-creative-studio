# CREOVA — AI Creative Studio

CREOVA is a conversational workspace for generating and iterating on images. It combines a React interface with a server-side fal Agent SDK integration, streamed progress, and explicit Mock Mode for development without API credits.

> **Project status:** Version 1 is an image-only prototype. Features 1–5 and the Phase 3 recovery and accessibility polish are implemented. Live image editing is disabled, the app has no authentication, and some browser and Live Mode behavior remains unverified. See the [final handoff](docs/final-handoff-report.md) for the evidence and limitations.

## Product scope

### Version 1 — implemented

- Start a creative conversation and follow generation progress.
- Answer agent clarification questions and approve or reject proposed actions.
- Keep bounded thread metadata locally and resume supported streams.
- Edit existing images in Mock Mode and recover from uncertain requests.
- View responsive image cards with expiry information and accessible controls.

Version 1 is image-only. Video generation is not included.

### Version 2 — planned

1. Durable conversation history.
2. Persistent asset storage and a gallery.
3. User accounts and access controls.
4. Video uploads and additional creative workflows.
5. Reusable creative skills and richer approval forms.

The [assignment write-up](docs/assignment-writeup.md) explains the product choices, trade-offs, and deferred work.

## Quick start

### Requirements

- Node.js `>=22.22.0`
- npm

### Run without API credits

1. Install dependencies:

   ```bash
   npm install
   ```

2. Copy `.env.example` to `.env` and set `MOCK_AGENT=true`.
3. Start the app:

   ```bash
   npm run dev
   ```

4. Open [http://localhost:5173](http://localhost:5173).

Mock Mode uses clearly labeled fixtures and does not call fal. Prompts containing `ambiguous` or `clarify` can exercise the clarification flow.

### Run with fal

Set `FAL_KEY` on the server and set `MOCK_AGENT=false` (or leave it unset), then run `npm run dev`. Keep the key in your local, untracked `.env` file or in the hosting provider's server-side environment settings. Never put it in frontend code or commit it to Git.

The server does not silently switch to Mock Mode if the key is missing. Live image editing is disabled. CREOVA has no authentication, so do not expose a live deployment publicly without adding appropriate access and spend controls.

## How it is put together

```text
Browser (React + Vite) <-- HTTP + SSE --> Express API
                                           |-- Mock Mode --> deterministic fixtures
                                           |-- Live Mode --> fal Agent SDK

Shared TypeScript types define the browser/API contracts.
```

| Area | Location | Responsibility |
| --- | --- | --- |
| User interface | `src/` | Composer, threads, progress, image cards, and recovery controls |
| API and orchestration | `server/` | Chat, answers, edits, validation, snapshots, and in-memory state |
| Shared contracts | `shared/` | Types used by the browser and server |
| Verification | `scripts/` | Frontend, backend, security, and zero-credit checks |
| Project records | `docs/` | Assignment write-up, handoff, and historical reports |

## Useful commands

```bash
npm run typecheck   # check frontend and server TypeScript
npm run build       # build frontend and server output
npm run verify      # run the zero-credit verification suite
npm start           # start the built Express app
```

On Windows PowerShell, use `npm.cmd` if the shell blocks `npm` scripts.

## Deployment status

The current project has not yet been verified on Vercel. The Express app currently uses a local production static-file path, and Vercel needs a compatible function entry point and static-asset setup. Do not treat a GitHub import as a verified deployment. Deployment work should preserve the current Mock Mode and server-only credential boundaries.

## Known limitations

- Unresolved client operations are held in memory and are lost on page refresh.
- Server session and idempotency state is in process memory and is lost on restart.
- Live image editing is disabled; remote provider model routing is not independently verified.
- CREOVA has no login or per-user access control.
- Some image-download, offline-recovery, expiry, edit-status, and screen-reader scenarios remain unverified in a real browser.

See the [final handoff report](docs/final-handoff-report.md) for the full list and evidence boundaries.

## Documentation

Start with the [documentation index](docs/README.md) to find the assignment write-up, final handoff, and historical engineering reports.
