# CREOVA — One-Page Assignment Write-Up

*Draft from repo evidence; revised deadline **December 31, 2026** (owner-provided, unverified externally). Owner should review and explain all code on the review call.*

## Version 1 (Implemented — Image-only)
Video generation is **not** required or implemented in Version 1.
- **Tier 1:** Direct-to-workspace chat UI, static `Model: Auto`, populate-only chips, `@fal-ai/client@1.11.0-alpha.4` (`retry: { maxRetries: 0 }`), `POST /api/chat` (`202`) → SSE, explicit `MOCK_AGENT=true`, HTTP `503` if key missing, input caps, rate limiting.
- **Feature 1 — Questions & Approvals:** `waiting_for_input` flow (`POST /api/responses/:id/answer`, `AnswerStateStore`, `PendingInputCard.tsx`).
- **Feature 2 — Persistence & Reconnect:** Metadata-only `localStorage` (no prompts/payloads/URLs/credentials), bounded thread switcher, mode-safe hydration, mid-stream switch recovery, cross-tab sequence arbitration.
- **Feature 3 — Image Editing (Mock Mode):** `/api/edits` with fixed `openai/gpt-image-2/edit`, preserved `fileIndex`, **Check edit status**, pre-POST fail-closed guards (**Live Mode editing disabled**).
- **Feature 4 — Progress & Error Recovery:** Payload-/mode-bound `ChatIdempotencyStore` (500 slots, 10-min terminal retention, tombstones), `serverInstanceId` warning, RAM-only recovery banner (fresh-health gate + override).
- **Feature 5 & Phase 3 Polish:** Responsive image cards (`MediaCard.tsx`), expiry/load/reload states, linked Edit-form a11y, `aria-label="Image prompt"`, `role="alert"`/`role="status"`, polite `sr-only` status region.

## Version 2 (Prioritized Future Work — Not Implemented)
1. **Full durable conversation history:** Saves prompts and outputs across projects *(V1 stores metadata only)*.
2. **Advanced asset management:** Persistent cloud storage + gallery beyond expiring CDN URLs.
3. **User login & authentication:** Private workspaces, spend limits, safe multi-user deployment.
4. **Video uploads:** Edit and restyle existing footage.
5. **URL attachments:** Attach reference links directly.
6. **Saved reusable creative skills:** Consistent brand style across runs.
7. **OpenUI approval forms:** Visual step editors for faster review.
8. **Advanced model selection:** Manual quality/speed/cost control beyond Auto routing.
9. **Audio generation:** Voiceovers, music, and SFX in one studio.
10. **3D generation:** Product mockups and interactive 3D scenes.

## User Problem
Conversational AI image tools hide waiting states, lose context on dropped streams, expire asset links, and risk duplicate paid jobs on retries. CREOVA provides an image-first workspace where clarifications, edits, failures, and uncertain requests are surfaced honestly.

## Prioritization & Deferrals
V1 prioritizes an end-to-end journey (prompt → approval → image card → Mock edit), cost safety under limited credits (`MOCK_AGENT=true`, zero auto-retries, idempotency), and graceful recovery. Video, audio, 3D, uploads, Live editing, cloud storage, durable history, auth, lightbox, per-card Edit drafts, and extra lineage badges were deferred due to image-only V1 scope, credit/model-access limits, avoiding unauthenticated `FAL_KEY` exposure, and staying database-free.

## Key Trade-Offs
- **Explicit Mock Mode vs. silent fallback:** Missing `FAL_KEY` returns `503` so fixtures never pose as live output.
- **Fail-closed guards vs. auto-retry:** `retry: { maxRetries: 0 }` avoids duplicate jobs at the cost of manual checks/overrides.
- **Metadata-only `localStorage` vs. full storage:** Protects prompts/URLs locally; shows a placeholder after reload.
- **In-memory/RAM stores vs. DB:** Zero-dependency setup, but server state clears on restart and unresolved client keys clear on refresh.
- **Pinned `1.11.0-alpha.4`:** Retains `.agent` (absent in `1.11.0-alpha.6` at audit time).

## What Was Learned
- Verify installed SDK exports before coding; pinning `1.11.0-alpha.4` preserved `.agent`.
- Full-snapshot SSE requires state replacement with cross-tab sequence high-water arbitration.
- Ambiguous HTTP failures do not prove non-execution; payload-bound idempotency, tombstones, and fresh-health gates keep retries honest.
- Filtering UI artifacts must preserve original `artifact.files` indices, and separating Mock, historical Live (Test #12), and unverified items keeps claims accurate.
