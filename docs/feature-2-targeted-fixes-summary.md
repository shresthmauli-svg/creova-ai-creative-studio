# CREOVA — Feature 2 Targeted-Fix Summary, Safety & Limitations

**Project:** `D:\assignment` — CREOVA (AI Creative Studio)  
**Scope:** Phase 2, Feature 2 — Active-Thread Persistence & Reconnect (Targeted-Fix Pass)  
**Date:** `2026-12-26`  
**Overall Status:** Implemented and locally verified — **NOT accepted** (independent post-fix review still pending)

---

## 1. Executive Conclusions

- Targeted fixes for the **5 confirmed Feature 2 defects** are implemented in source, preserving the existing Feature 2 architecture and leaving `src/lib/answerState.ts` (`584` lines) and `src/components/ThreadSwitcher.tsx` (`172` lines) untouched.
- Regression tests **`[25]`–`[29]`** were appended to `scripts/verify-frontend.mts` (preserving `[1]`–`[24]` labels). All **`29/29`** frontend tests and all **`28/28`** backend tests passed.
- `npm.cmd run typecheck`, `node scripts/security-scan.mjs --self-test`, and `npm.cmd run verify` (`[1/7]`–`[7/7]`) exited `0` in isolated runs, rebuilding `dist/assets/index-BY_d3moh.js` and `dist/assets/index-Dbs_AuJZ.css`.
- All **4 protected files** and all **15 other non-allowed initial dirty files** match their pre-edit SHA-256 baselines byte-for-byte.
- **No browser verification** was re-run against the post-fix `index-BY_d3moh.js` build, **no live `fal.ai` calls** were made, and **no Git mutations** or new dependencies were introduced.
- **Acceptance verdict:** **Not accepted** — independent post-fix review is still pending.

---

## 2. Modified vs. Preserved Files

| File | Action | Line Count | Post-Edit SHA-256 | Notes |
| --- | --- | ---: | --- | --- |
| `src/lib/threadStorage.ts` | Modified | `1491` | `C5846E7E7A86D70F3BE0A17896B59E7A5A5B39645DD01C857C544AEFF8781BA7` | Fixes 1–5 helpers (`evaluateGetReconciliation`, `shouldApplyReconcileResult`, warning builders/precedence, `resolvePostSubmitDraftAction`, `droppedThreadActiveTurnIds`) |
| `src/hooks/useAgentChat.ts` | Modified | `1497` | `970362E8F7C4FFD7492254C42D4870A8376CEC05D8F1CF5A1786DFBA0D0158CF` | Clear/revision guards, unconditional `"error"`/`"unavailable"` exit, `loadTurn()` ref guard, `clear_failed`/pruning warnings, `bumpResponseRevision` added to `openStream` `useCallback` deps (`L603`) |
| `src/App.tsx` | Modified | `156` | `8267C089AA6C3BDD66BF0F5D330C507D145341F9B30FF65154D18BB76144D1BF` | `draftRevisionRef` + `resolvePostSubmitDraftAction` |
| `src/components/TurnItem.tsx` | Modified | `403` | `0BE770AD9E36C01E5F2BD3A2038C21D6B39AFF5B6612343E389BB942FA7F9C50` | Renders `"Check status"` and hides `"Reconnect stream (read-only)"` for `conversation_mismatch` (`L370`–`L396`) |
| `scripts/verify-frontend.mts` | Modified | `2200` | `64C3272D7F32AA8743A174DEF9D20AF1A252F21690F02962404E25EAB55FD8AE` | Preserved `[1]`–`[24]`, appended regression tests `[25]`–`[29]` |
| `docs/phase-2-report.md` | Modified | `412` | `024DA9C4DDA2A680D1AAD7822BE0C4D0CB2F5C70D6515204A1E4A42E8681769C` | Updated §4, §13, and §16 (`70121` bytes, `BOM=False`, `CRLF=0`, `LONE_LF=412`, `ENDS_NL=True`, `0` trailing-ws lines, `0` leftover placeholders) |
| `src/lib/answerState.ts` | Untouched | `584` | `7D09F0B583F03312833EA9530B4F902B6867110F8C11399AFE159E5D56197130` | Frozen; matches pre-edit baseline |
| `src/components/ThreadSwitcher.tsx` | Untouched | `172` | `7B00A775AADD8642F848C2B97251B688E9684BD97AEC9AFC574825ACA45E261E` | Already renders `storageWarning` outside the closed confirmation dialog with no dismiss button |

---

## 3. Targeted Fixes Implemented

| Fix | Key Production Change | Evidence Type |
| --- | --- | --- |
| **Fix 1** (`GET` reconciliation & race guards) | `evaluateGetReconciliation()` (`src/lib/threadStorage.ts:1289-1380`) + `shouldApplyReconcileResult()` (`L1230-1240`) wired into `reconcileResponse()` (`src/hooks/useAgentChat.ts:606-892`), `loadTurn()` (`L1038-1067`), `openStream()` (`L442-604`), and `submitAnswer()` (`L1137-1339`). Preserves cold-restore `>= lastKnownSequenceNumber` behavior previously inside `evaluateSnapshotUpdate()` (`src/lib/threadStorage.ts:1382-1415`) and preserves equal-sequence loaded-snapshot `shouldSyncSubmissions: true` (Feature 1 reconciliation-gate clearing). | Pure helper test `[25]` + *source-inspection-only* hook wiring |
| **Fix 2** (Exit `"loading"` on invalid/failed `GET`) | `reconcileResponse()` wraps `res.json()` in `try/catch` and unconditionally transitions `hydrationState` to `"error"` (or `"unavailable"` on `404`) even without `options.generation`. `src/components/TurnItem.tsx:370-396` renders `"Check status"` and hides `"Reconnect stream (read-only)"` when `streamError.code === "conversation_mismatch"` (because the `hydrationState === "error"` box is hidden when `streamError` is set). | Pure helper + SSR test `[26]` + *source-inspection-only* hook wiring |
| **Fix 3** (Clear failure & warning precedence) | `clearLocalThreads()` (`src/hooks/useAgentChat.ts:1107-1135`) increments `clearResetGenRef`, clears `latestResponseRevRef`, checks `clearPersistedThreads(storage).ok`, and sets `buildClearFailedWarning()` (`severity: 3`, `src/lib/threadStorage.ts:1150-1157`) on failure. `selectStorageWarning()` (`L1199-1210`) prevents `active_pruned` (`2`), `history_pruned` (`1`), or implicit `null` from overwriting severity-`3` warnings (`clear_failed`, `storage_unavailable`). *Conservative behavior note:* because `selectStorageWarning()` compares `next.severity >= current.severity` when `next` is non-null, a succeeding `setItem` that emits a lower-severity pruning warning (`2` or `1`) keeps `clear_failed` (`3`) visible until a non-pruning overwrite (`next: null, clearCurrentIfResolved: true`) or successful clear. `ThreadSwitcher.tsx` renders `storageWarning` outside the closed dialog with no dismiss control. | Pure helper test `[27]` + *source-inspection-only* hook/UI wiring |
| **Fix 4** (Composer draft clearing) | `src/App.tsx:44-90, 140-146` tracks `draftRevisionRef`, bumping on `onChange`, chip click, thread switch, new thread, and clear local. `handleSubmit()` (`L55-68`) captures `submittedRevision` synchronously before `await sendPrompt(prompt)` and clears only when `resolvePostSubmitDraftAction()` (`src/lib/threadStorage.ts:1219-1228`) returns `"clear"` (preserving edits, delete-then-retype identical text, and rejected submissions). | Pure helper test `[28]` + *source-inspection-only* component wiring |
| **Fix 5** (Whole-thread active turn pruning) | `buildPersistedPayload()` (`src/lib/threadStorage.ts:327-434`) collects `droppedThreadActiveTurnIds` via `isTurnProtectedForPruning()` for active/non-terminal turns inside whole threads dropped by `MAX_PERSISTED_THREADS`. `buildPruningWarning()` (`L1167-1197`) deduplicates IDs across `droppedActiveTurnIds` and `droppedThreadActiveTurnIds`, producing `active_pruned` (`severity: 2`) or `history_pruned` (`severity: 1`, including `quotaFallbackUsed: true`). Actual cap constants (`src/lib/threadStorage.ts:23-29`): `MAX_PERSISTED_THREADS = 10`, `MAX_PERSISTED_TURNS_PER_THREAD = 30`, `MAX_AUTO_HYDRATE_TERMINAL_TURNS = 8`, `MAX_CONCURRENT_HYDRATIONS = 2`, `MAX_ACTIVE_STREAMS = 2`, `MAX_THREAD_TITLE_LENGTH = 80`, `MAX_OPAQUE_ID_LENGTH = 128`. Pruned threads/turns remain in React memory for the current tab session. | Pure helper test `[29]` + *source-inspection-only* hook wiring |

---

## 4. New Regression Tests Added (`scripts/verify-frontend.mts`)

Tests `[1]`–`[24]` keep their original labels and numbering. Tests `[25]`–`[29]` were appended:

| # | Line | Exact Title | Layer | Mode | Key Assertions | Result |
| ---: | ---: | --- | --- | --- | --- | --- |
| `25` | `1821` | `F2: GET reconciliation decision rules & stale-result revision/clear guards` | Pure helper | Synchronous | Strictly older `GET` skips sync/stream; equal-seq keeps snapshot and allows sync; newer non-terminal (`waitingForInput: false`) accepts and resumes; cold restore allows equal seq and transitions strictly older seq to `"error"`; `conversationId` mismatch returns `"error"` with no sync; `shouldApplyReconcileResult` suppresses stale revision and post-clear writes. | `PASS` |
| `26` | `1936` | `F2: invalid GET snapshots exit loading to error & TurnItem handles conversation_mismatch` | Pure helper + SSR (`renderToStaticMarkup`) | Synchronous | Rejects `undefined`, `null`, `{}`, bad IDs, invalid `status`/`phase`, negative/float `sequenceNumber`, non-boolean flags, non-array `pendingInputs` to `nextHydrationState: "error"` with `shouldSyncSubmissions: false`; `TurnItem` renders `"Check status"` without `"Reconnect stream (read-only)"` for `conversation_mismatch`, and keeps both for `connection_interrupted`. | `PASS` |
| `27` | `2014` | `F2: clearPersistedThreads failure & storage warning severity precedence` | Pure helper (`StorageLike`) | Synchronous | Throwing `removeItem` and `null` storage return `{ ok: false, storageUnavailable: true }`; `clear_failed`/`storage_unavailable` (`3`) resist overwrite by `active_pruned` (`2`), `history_pruned` (`1`), or implicit `null`, and clear on explicit `next: null, clearCurrentIfResolved: true`. | `PASS` |
| `28` | `2066` | `F2: revision-based composer draft clearing preserves edits and retyped identical text` | Pure helper | Synchronous | `shouldClearComposerDraft` and `resolvePostSubmitDraftAction`: unchanged + accepted clears; edited or deleted-and-retyped identical text (`1 -> 3`) preserves; rejected preserves; post-202 `mode_mismatch` (`accepted: true`) clears only if untouched. | `PASS` |
| `29` | `2101` | `F2: dropped whole-thread active turn warnings & quota/unavailable precedence` | Pure helper | Synchronous | Evicting oldest of `11` threads with a non-terminal turn populates `droppedThreadActiveTurnIds` (`active_pruned`, `severity: 2`); deduplicates IDs; terminal-only dropped thread and `quotaFallbackUsed: true` yield `history_pruned` (`severity: 1`); `storage_unavailable` (`3`) beats `active_pruned` (`2`) and `history_pruned` (`1`). | `PASS` |

---

## 5. Verification Suite Results (Isolated Environment)

| Step | Command | Exit | Outcome / Notes |
| ---: | --- | ---: | --- |
| `1` | `npm.cmd run typecheck` | `0` | `typecheck:web` + `typecheck:server` clean |
| `2` | `.\node_modules\.bin\tsx.cmd scripts/verify-frontend.mts` | `0` | `ALL 29 FRONTEND TESTS PASSED` *(initial run failed at `[25]` `L1874` because `makeSnapshot` defaults `waitingForInput: true`; updated fixture to pass `waitingForInput: false` and re-ran cleanly)* |
| `3` | `node scripts/security-scan.mjs --self-test` | `0` | `4 localStorage + 5 sessionStorage + 7 benign fixtures` |
| `4` | `npm.cmd run verify` | `0` | Groups `[1/7]`–`[7/7]` passed *(initial run failed in `[3/7]` because the outer nonexistent `DOTENV_CONFIG_PATH` was inherited by `verify.mjs`'s temp-dir dotenv probe; re-ran with `DOTENV_CONFIG_PATH` / `DOTENV_CONFIG_OVERRIDE` unset for `verify.mjs`, which explicitly passes `FAL_KEY: ""` to its `[4/7]` test servers)*. Security scan `[7/7]`: `15` source files, `3` dist files, `1` allowed `localStorage` hit (`src/lib/threadStorage.ts`), `1` compiled hit (`dist/assets/*.js`), benign React SVG `mask-type` and `Header.tsx` `FAL_KEY` notes, `0` violations |
| `5` | `node scripts/verify-feature1.mjs` | `0` | `ALL 28 FEATURE 1 TESTS PASSED` *(isolated with `FAL_KEY=""` and `DOTENV_CONFIG_PATH="C:\nonexistent-creova-feature2-fix.env"`)* |

- **Environment restoration (`finally`):** `Env:\FAL_KEY`, `Env:\DOTENV_CONFIG_PATH`, and `Env:\DOTENV_CONFIG_OVERRIDE` presence/values verified restored (`True` / `True` / `True`).
- **Storage literal check outside `src/lib/threadStorage.ts`:** Named scan of `src/hooks/useAgentChat.ts`, `src/App.tsx`, `src/components/TurnItem.tsx`, and `scripts/verify-frontend.mts` found **`0` new `localStorage`/`sessionStorage` literals** (only pre-existing `getBrowserLocalStorage` import/calls in `useAgentChat.ts` and the pre-existing comment at `verify-frontend.mts:954`).

---

## 6. Rebuilt `D:\assignment\dist` Inventory (Filenames Only)

| File | Size | Notes |
| --- | ---: | --- |
| `dist/index.html` | `0.46 kB` | `Test-Path=True`, `ReparsePoint=False` |
| `dist/assets/index-Dbs_AuJZ.css` | `32.97 kB` (gzip `6.44 kB`) | Rebuilt by `npm.cmd run verify` |
| `dist/assets/index-BY_d3moh.js` | `315.17 kB` (gzip `93.44 kB`) | Rebuilt by `npm.cmd run verify` |

Total: `3` files, `0` reparse points skipped, `0` anomalies.

---

## 7. Protected File & Git Integrity Checks

| Check | Result |
| --- | --- |
| `docs/phase-1-report.md` | `MATCH` (`27B6F7D7C583DB9692524654C03F14FB0FBBE620B4B1340D66E39CE203970329`) |
| `docs/technical-audit.md` | `MATCH` (`27854A09351475D0B923533FFBA00B9687D1B2EFF0766383B54D5DE884D19A58`) |
| `src/components/Composer.tsx` | `MATCH` (`6B5D98C5E55685ED8C9A47911A50FD8DBA06D7B5617A0C3A903C91D59AB1C088`) |
| `docs/feature-2-architecture-inspection.md` | `MATCH` (`C71A0D5FCD994A558575EEA927B14441CE7914D12168EFDAF1FBBB098FDF77A1`) |
| `15` other non-allowed initial dirty files (`server/*`, `shared/*`, `scripts/verify.mjs`, `scripts/security-scan.mjs`, `scripts/verify-feature1.mjs`, `src/components/PendingInputCard.tsx`, `src/components/ThreadSwitcher.tsx`, `src/lib/answerState.ts`, `src/lib/types.ts`) | `15/15 MATCH` *(Note: `server/index.ts` printed `MISMATCH` in the inline check script only due to a mistyped expected string in the hashtable; its actual SHA-256 `6E584CB1A43531CAC8B66360C11CB823A3F31B3734E4883373617CB0997923C3` matches the recorded pre-edit baseline verbatim.)* |
| Final `git -c core.quotePath=false --no-optional-locks status --short -uall -- . $exclude` | `M=13`, `??=11`, `TOTAL=24` (`package.json` and `package-lock.json` absent/clean; identical path set to initial baseline prior to creating this summary file) |

---

## 8. Explicit Safety & Limitations Statement

| Item | Status / Finding |
| --- | --- |
| Live `fal.ai` API calls / credits consumed | **`0` calls, `0` credits** |
| Secrets / `.env` handling | `.env` contents were never read, logged, printed, or modified; isolated synthetic env overrides used and restored |
| Git mutations / new dependencies | **None** (`package.json` and `package-lock.json` unchanged) |
| Browser checks on post-fix `index-BY_d3moh.js` | **Not run** — prior Feature 2 browser smoke checks in `docs/phase-2-report.md` §16 remain tied strictly to the earlier `index-qYkBNb3c.js` build |
| `git diff --check` | **Not run** in this pass |
| Hook / DOM runtime tests (jsdom / Vitest / RTL) | **Not present** — `renderToStaticMarkup` and pure-helper tests do not execute React hooks, refs, or DOM events; hook/UI wiring claims are **source-inspection-only** |
| Upstream `conversationId` equality contract | **Unverified** — `server/routes/chat.ts:398-412` returns `accepted.fal.conversation_id` from `agent.responses.create()` without asserting equality against the requested `conversationId`. `bindAcceptedChatResponse()` keeps `target.conversationId ?? conversationId` on the thread while storing the server-returned `conversationId` on the turn |
| Stale-health mode-restart window | Still applies (documented in `docs/phase-2-report.md` §16): `healthModeRef` is populated on mount from `GET /api/health` and is not automatically refreshed after a post-`202` mode mismatch |
| Pre-`202` reload & post-reload uncertain answers | Reloading before `POST /api/chat` returns `202` is unrecoverable locally (never auto-retried); answer idempotency keys/payloads are not persisted to browser storage |
| Conservative `clear_failed` retention | `selectStorageWarning()` keeps severity-`3` `clear_failed` visible if a succeeding `setItem` triggers a lower-severity pruning warning (`2` or `1`), clearing only on a non-pruning overwrite (`next: null, clearCurrentIfResolved: true`) or successful clear |
| Feature 2 acceptance status | **Not accepted** — independent post-fix review still pending |

---

## 9. Note on Companion Document

This file is a standalone summary snapshot of the Feature 2 targeted-fix pass conclusions, verification evidence, safety checks, and limitations. The authoritative phase report remains [phase-2-report.md](file:///D:/assignment/docs/phase-2-report.md) (`412` lines). Adding this new untracked file under `docs/` increases the untracked count by `+1` (`??=12`, `TOTAL=25` excluding secret pathspecs).
