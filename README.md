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

## Deploy on Vercel

The repository includes a Vercel Express entry point and a Vercel-specific Vite build. Vercel runs the Express API as a function and serves the generated frontend assets from `public/`; the Express app also uses that folder as its frontend fallback when the local `dist/` folder is absent. The live Vercel deployment (`https://creova-ai-creative-studio.vercel.app`) is currently verified running in **Mock Mode** (`MOCK_AGENT=true`, `/api/health` reports `"mode": "mock"`, `"mockEditEnabled": true`, `"liveEditEnabled": false`), because on December 31, 2026 the provided `FAL_KEY` began returning `HTTP 401 Unauthorized` (`invalid_credentials`) from fal's Agent API on both localhost and Vercel (after previously passing a live backend smoke test on December 24, 2026; see `docs/phase-1-report.md`).

1. In Vercel, choose **Add New → Project** and import `shresthmauli-svg/creova-ai-creative-studio`.
2. Keep the **Root Directory** at the repository root and use the **Express** framework preset with `npm run build:vercel` as the build command. Leave the Output Directory override disabled: the Express entry point is at the repository root, while the Vite build writes static files into `public/` for Vercel to serve.
3. Before deploying, add the environment variable `MOCK_AGENT` with value `true` for **Production**, **Preview**, and **Development**. Do not add `FAL_KEY` for this first deployment.
4. Click **Deploy**. After it finishes, open the deployment URL and visit `/api/health`. Confirm that the JSON reports `"mode": "mock"` and `"falKeyConfigured": false`, then try a Mock Mode prompt in the app.

For a later Live Mode deployment, first add authentication and appropriate usage/spend controls. Then add `FAL_KEY` as a server-side Vercel environment variable, set `MOCK_AGENT` to `false`, and redeploy. Never add the key to source code, a `VITE_*` variable, or a committed `.env` file. CREOVA currently has no authentication, so enabling Live Mode on a public deployment can expose paid generation to visitors.

Vercel's first deployment is a production deployment. Keep the initial environment in Mock Mode and verify `/api/health` before trying any live provider behavior. See [Vercel's Express deployment guide](https://vercel.com/docs/frameworks/backend/express) for the platform behavior used by this configuration.

## Known limitations

- Unresolved client operations are held in memory and are lost on page refresh.
- Server session and idempotency state is in process memory and is lost on restart.
- Live image editing is disabled; remote provider model routing is not independently verified.
- CREOVA has no login or per-user access control.
- Some image-download, offline-recovery, expiry, edit-status, and screen-reader scenarios remain unverified in a real browser.

See the [final handoff report](docs/final-handoff-report.md) for the full list and evidence boundaries.

## Documentation

Start with the [documentation index](docs/README.md) to find the assignment write-up, final handoff, and historical engineering reports.
