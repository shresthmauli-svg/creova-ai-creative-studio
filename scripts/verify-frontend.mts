import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  EDIT_MODEL_ID,
  type AnswerPayload,
  type EditJobSnapshot,
  type PendingInputItem,
  type PendingInputQuestion,
  type ResponseSnapshot,
} from "../shared/types";
import { getEligibleImageFiles, isSafeDisplayImageUrl } from "../src/lib/mediaUrl";
import {
  advanceTurnStatusAnnouncements,
  classifyAnnounceableTurnState,
  createInitialAnnouncementState,
  formatTurnStatusAnnouncement,
} from "../src/lib/statusAnnouncements";
import { StatusPill } from "../src/components/StatusPill";
import {
  acquireClientEditIdempotencyKey,
  buildClientEditIdentityKey,
  clearClientEditKey,
  getAllUnresolvedEdits,
  getClientEditEntry,
  getUnresolvedEditsForSource,
  isEditStatusCheckTokenCurrent,
  markClientEditUncertain,
  registerEditStatusChecker,
  releaseEditStatusCheckToken,
  resetClientEditSessionState,
  tryAcquireEditStatusCheckToken,
} from "../src/lib/editClientState";
import { Composer } from "../src/components/Composer";
import {
  canOfferChatRetry,
  CHAT_CLIENT_RETENTION_WINDOW_MS,
  computeEffectiveBaseline,
  evaluateChatRetryGate,
  getPendingChat,
  getUnresolvedChats,
  markChatFreshHealthResult,
  markChatUncertain,
  normalizeInstanceId,
  registerPendingChat,
  resetChatClientSessionState,
} from "../src/lib/chatClientState";
import { ChatRecoveryBanner } from "../src/components/ChatRecoveryBanner";
import {
  executeChatSubmission,
  executeCheckEditStatus,
  executeCheckUnresolvedChatStatus,
  executeEditSubmission,
  executeRetryUnresolvedChat,
  executeVerifyChatRetrySafety,
} from "../src/hooks/useAgentChat";
import { ChatIdempotencyStore } from "../server/idempotency.js";
import { createApp } from "../server/index.js";
import { EditJobStore } from "../server/editService.js";
import { env } from "../server/env.js";
import {
  configureMockAgent,
  createPausedMockSessionForTest,
  resetMockState,
} from "../server/mockAgent.js";
import {
  applyImageLoadEvent,
  buildMediaAltText,
  buildMediaDownloadFilename,
  classifyUrlExpiry,
  createInitialImageLoadState,
  MediaCard,
} from "../src/components/MediaCard";
import {
  applyAnswerHttpOutcome,
  applyReconcileFailureToSubmission,
  buildClarificationPayload,
  canResumeStream,
  canRetrySubmission,
  clonePayload,
  mergeReconcileMetaOnFailure,
  mergeReconcileMetaOnSuccess,
  shouldReplaceSnapshotOnGet,
  shouldSubmitOnCardKeyDown,
  syncSubmissionEntryWithSnapshot,
} from "../src/lib/answerState";
import { answerSubmissionKey, type AnswerSubmissionState, type ConversationTurn, type LocalThread } from "../src/lib/types";
import {
  bindAcceptedChatResponse,
  bindAcceptedEditResponse,
  buildClearFailedWarning,
  buildPersistedPayload,
  buildPruningWarning,
  buildStorageUnavailableWarning,
  buildUnsupportedSchemaWarning,
  canOpenAdditionalStream,
  canOpenStreamForTurn,
  canStartHydrationRequest,
  checkThreadModeForSubmission,
  checkTurnModeForRead,
  checkUnboundDraftHealthMode,
  classifyStreamError,
  clearPersistedThreads,
  createDraftThread,
  editJobSnapshotToResponseSnapshot,
  isEditTurn,
  evaluateAnswerSnapshotForCommit,
  evaluateGetReconciliation,
  evaluateSnapshotUpdate,
  generateThreadTitle,
  hasUnsafeUrlScheme,
  invalidateStaleHydrationEntries,
  isSafeDisplayTitle,
  isValidOpaqueId,
  loadPersistedThreads,
  markStreamsClosedForThreadSwitch,
  MAX_AUTO_HYDRATE_TERMINAL_TURNS,
  MAX_CONCURRENT_HYDRATIONS,
  MAX_PERSISTED_THREADS,
  MAX_PERSISTED_TURNS_PER_THREAD,
  mergePersistedPayloads,
  mergeStorageEventUpdate,
  parsePersistedThreads,
  persistedThreadToLocal,
  planActiveThreadStreamResumes,
  planThreadHydration,
  PROMPT_NOT_SAVED_PLACEHOLDER,
  pruneThreadsForCap,
  pruneTurnsForCap,
  releaseReconcileEntry,
  resolvePostSubmitDraftAction,
  resolveRejectedGetMutation,
  runHydrationQueue,
  savePersistedThreads,
  selectStorageWarning,
  shouldApplyAnswerOutcome,
  shouldApplyReconcileResult,
  shouldClearComposerDraft,
  THREAD_STORAGE_KEY,
  validateAcceptedChatResponse,
  type InFlightReconcileEntry,
  type StorageLike,
} from "../src/lib/threadStorage";
import {
  CLEAR_LOCAL_THREADS_WARNING,
  ClearLocalThreadsNotice,
  ThreadSwitcher,
} from "../src/components/ThreadSwitcher";
import { PendingInputCard } from "../src/components/PendingInputCard";
import { TurnItem } from "../src/components/TurnItem";

let passed = 0;
function test(name: string, fn: () => void) {
  fn();
  passed += 1;
  console.log(`PASS [${passed}]: ${name}`);
}

function makeSnapshot(overrides: Partial<ResponseSnapshot> = {}): ResponseSnapshot {
  return {
    id: "resp_fe_1",
    conversationId: "conv_fe_1",
    status: "in_progress",
    phase: "waiting_for_input",
    sequenceNumber: 3,
    outputText: "Waiting",
    artifacts: [],
    operations: [],
    pendingInputs: [],
    pendingSubmission: null,
    error: null,
    isMock: false,
    terminal: false,
    waitingForInput: true,
    ...overrides,
  };
}

function makeSub(overrides: Partial<AnswerSubmissionState> = {}): AnswerSubmissionState {
  return {
    key: answerSubmissionKey("resp_fe_1", "inp_1"),
    responseId: "resp_fe_1",
    inputRequestId: "inp_1",
    idempotencyKey: "idem_fe_1",
    submittedPayload: { kind: "approval", decision: "approve" },
    status: "uncertain",
    errorCode: "input_uncertain",
    errorMessage: "Timed out waiting for confirmation.",
    retryAfterSeconds: 30,
    cooldownUntil: 1_030_000,
    reconciliationRequired: false,
    refreshRequired: true,
    lockRetained: true,
    pendingSubmission: null,
    editLocked: true,
    reconciliationMeta: null,
    mode: "live",
    ...overrides,
  };
}

console.log("=== Feature 1 Frontend Automated Suite (Pure Helpers + SSR Markup) ===\n");

// -----------------------------------------------------------------------------
// A. Pure production logic tests (src/lib/answerState.ts)
// -----------------------------------------------------------------------------
test("pure: shouldSubmitOnCardKeyDown (Enter, Shift+Enter, IME isComposing, textarea, multi-question, locked)", () => {
  assert.equal(
    shouldSubmitOnCardKeyDown({
      key: "Enter",
      shiftKey: false,
      isComposing: false,
      targetTagName: "INPUT",
      kind: "clarification",
      questionCount: 1,
      isLocked: false,
    }),
    true
  );
  // Shift+Enter never submits
  assert.equal(
    shouldSubmitOnCardKeyDown({
      key: "Enter",
      shiftKey: true,
      isComposing: false,
      targetTagName: "INPUT",
      kind: "clarification",
      questionCount: 1,
      isLocked: false,
    }),
    false
  );
  // IME composition never submits
  assert.equal(
    shouldSubmitOnCardKeyDown({
      key: "Enter",
      shiftKey: false,
      isComposing: true,
      targetTagName: "INPUT",
      kind: "clarification",
      questionCount: 1,
      isLocked: false,
    }),
    false
  );
  // Textarea / button / link never hijacked
  for (const tag of ["TEXTAREA", "BUTTON", "A"]) {
    assert.equal(
      shouldSubmitOnCardKeyDown({
        key: "Enter",
        shiftKey: false,
        isComposing: false,
        targetTagName: tag,
        kind: "clarification",
        questionCount: 1,
        isLocked: false,
      }),
      false
    );
  }
  // Multi-question & locked cards never submit on Enter
  assert.equal(
    shouldSubmitOnCardKeyDown({
      key: "Enter",
      shiftKey: false,
      isComposing: false,
      targetTagName: "INPUT",
      kind: "clarification",
      questionCount: 2,
      isLocked: false,
    }),
    false
  );
  assert.equal(
    shouldSubmitOnCardKeyDown({
      key: "Enter",
      shiftKey: false,
      isComposing: false,
      targetTagName: "INPUT",
      kind: "clarification",
      questionCount: 1,
      isLocked: true,
    }),
    false
  );
});

test("pure: buildClarificationPayload validates multi-question, empty, >1000 chars, unanswerable", () => {
  const qs: PendingInputQuestion[] = [
    {
      id: "q1",
      text: "Mood?",
      multiple: true,
      allowText: true,
      options: [{ id: "o1", label: "Warm" }],
    },
    {
      id: "q2",
      text: "Ratio?",
      multiple: false,
      allowText: false,
      options: [{ id: "sq", label: "1:1" }],
    },
  ];
  assert.equal(buildClarificationPayload(qs, {}).ok, false);
  assert.equal(
    buildClarificationPayload(qs, { q1: { selectedOptionIds: ["o1"], text: "" } }).ok,
    false
  );
  assert.equal(
    buildClarificationPayload(qs, {
      q1: { selectedOptionIds: [], text: "a".repeat(1001) },
      q2: { selectedOptionIds: ["sq"], text: "" },
    }).ok,
    false
  );
  const ok = buildClarificationPayload(qs, {
    q1: { selectedOptionIds: ["o1"], text: "  extra note  " },
    q2: { selectedOptionIds: ["sq"], text: "" },
  });
  assert.equal(ok.ok, true);
  if (ok.ok && ok.payload.kind === "answers") {
    assert.equal(ok.payload.answers[0].text, "extra note");
    assert.deepEqual(ok.payload.answers[0].selected_option_ids, ["o1"]);
  }
  // Unanswerable question blocked
  assert.equal(
    buildClarificationPayload(
      [{ id: "u1", text: "Broken", multiple: false, allowText: false, options: [] }],
      {}
    ).ok,
    false
  );
});

test("pure: clonePayload isolates submitted payload from subsequent draft mutations", () => {
  const original: AnswerPayload = {
    kind: "answers",
    answers: [{ question_id: "q1", selected_option_ids: ["o1"], text: "initial" }],
  };
  const cloned = clonePayload(original);
  if (original.kind === "answers") {
    original.answers[0].selected_option_ids.push("o2");
    original.answers[0].text = "edited";
  }
  assert.equal(cloned.kind, "answers");
  if (cloned.kind === "answers") {
    assert.deepEqual(cloned.answers[0].selected_option_ids, ["o1"]);
    assert.equal(cloned.answers[0].text, "initial");
  }
});

test("pure: applyAnswerHttpOutcome — 202 accepted keeps key, 202 pendingSubmission does not accept or resume SSE", () => {
  const acceptedSnap = makeSnapshot({
    status: "in_progress",
    phase: "running",
    waitingForInput: false,
    pendingInputs: [],
  });
  const resAcc = applyAnswerHttpOutcome({
    baseKey: "k",
    responseId: "resp_fe_1",
    inputRequestId: "inp_1",
    idempotencyKey: "idem_keep",
    submittedPayload: { kind: "approval", decision: "approve" },
    existing: undefined,
    defaultMode: "live",
    nowMs: 1_000,
    outcome: { kind: "accepted_202", mode: "live", snapshot: acceptedSnap },
  });
  assert.equal(resAcc.nextEntry.status, "accepted");
  assert.equal(resAcc.nextEntry.idempotencyKey, "idem_keep");
  assert.equal(resAcc.shouldResumeStream, true);

  const psSnap = makeSnapshot({
    pendingInputs: [{ id: "inp_1", kind: "approval", status: "pending", prompt: "p" }],
    pendingSubmission: {
      inputRequestId: "inp_1",
      action: "retry_input",
      error: { code: "sub_pending", message: "Upstream pending" },
    },
  });
  const resPs = applyAnswerHttpOutcome({
    baseKey: "k",
    responseId: "resp_fe_1",
    inputRequestId: "inp_1",
    idempotencyKey: "idem_ps",
    submittedPayload: { kind: "approval", decision: "approve" },
    existing: undefined,
    defaultMode: "live",
    nowMs: 1_000,
    outcome: { kind: "pending_submission_202", mode: "live", snapshot: psSnap },
  });
  assert.equal(resPs.nextEntry.status, "pending_submission");
  assert.equal(resPs.nextEntry.idempotencyKey, "idem_ps");
  assert.equal(resPs.nextEntry.lockRetained, true);
  assert.equal(resPs.shouldResumeStream, false);
  assert.equal(canResumeStream(psSnap), false);
});

test("pure: applyAnswerHttpOutcome — lockRetained true preserves key/payload; false clears key", () => {
  const payload: AnswerPayload = { kind: "approval", decision: "approve" };
  const retained = applyAnswerHttpOutcome({
    baseKey: "k",
    responseId: "resp_fe_1",
    inputRequestId: "inp_1",
    idempotencyKey: "idem_ret",
    submittedPayload: payload,
    existing: undefined,
    defaultMode: "live",
    nowMs: 2_000,
    outcome: {
      kind: "error_http",
      httpStatus: 429,
      code: "rate_limited",
      message: "Too many",
      retryAfterSeconds: null,
      reconciliationRequired: false,
      refreshRequired: false,
      lockRetained: true,
    },
  });
  assert.equal(retained.nextEntry.idempotencyKey, "idem_ret");
  assert.deepEqual(retained.nextEntry.submittedPayload, payload);
  assert.equal(retained.nextEntry.lockRetained, true);
  assert.equal(retained.nextEntry.editLocked, true);

  const released = applyAnswerHttpOutcome({
    baseKey: "k",
    responseId: "resp_fe_1",
    inputRequestId: "inp_1",
    idempotencyKey: "idem_drop",
    submittedPayload: payload,
    existing: undefined,
    defaultMode: "live",
    nowMs: 2_000,
    outcome: {
      kind: "error_http",
      httpStatus: 400,
      code: "invalid_request",
      message: "Bad choice",
      retryAfterSeconds: null,
      reconciliationRequired: false,
      refreshRequired: false,
      lockRetained: false,
    },
  });
  assert.equal(released.nextEntry.idempotencyKey, null);
  assert.equal(released.nextEntry.submittedPayload, null);
  assert.equal(released.nextEntry.lockRetained, false);
  assert.equal(released.nextEntry.editLocked, false);
});

test("pure: duplicate 200 triggers single autoReconcile; equal-sequence GET does not overwrite snapshot", () => {
  const dup = applyAnswerHttpOutcome({
    baseKey: "k",
    responseId: "resp_fe_1",
    inputRequestId: "inp_1",
    idempotencyKey: "idem_dup",
    submittedPayload: { kind: "approval", decision: "approve" },
    existing: undefined,
    defaultMode: "mock",
    nowMs: 1_000,
    outcome: { kind: "duplicate_200", mode: "mock" },
  });
  assert.equal(dup.autoReconcile, true);
  assert.equal(dup.updateTurnSnapshot, null);
  assert.equal(dup.shouldResumeStream, false);

  const cur = makeSnapshot({ sequenceNumber: 5 });
  assert.equal(shouldReplaceSnapshotOnGet(cur, makeSnapshot({ sequenceNumber: 5 })), false);
  assert.equal(shouldReplaceSnapshotOnGet(cur, makeSnapshot({ sequenceNumber: 4 })), false);
  assert.equal(shouldReplaceSnapshotOnGet(cur, makeSnapshot({ sequenceNumber: 6 })), true);
});

test("pure: failed GET (retrieve_timeout) preserves lastCheckedAt, key, lock, and reconciliationRequired", () => {
  const okMeta = mergeReconcileMetaOnSuccess(1_000_000, "unchanged");
  const failMeta = mergeReconcileMetaOnFailure(
    okMeta,
    1_015_000,
    "Timed out retrieving the response status. Please try again."
  );
  // Last successful check timestamp MUST NOT be overwritten!
  assert.equal(failMeta.lastCheckedAt, 1_000_000);
  assert.equal(failMeta.lastOutcome, "error");
  assert.equal(failMeta.lastErrorAt, 1_015_000);
  assert.match(failMeta.lastErrorMessage ?? "", /Timed out/);

  // Submission entry stays completely intact (no key deletion, no lock release, no bypass)
  const uncertain = makeSub({
    idempotencyKey: "idem_keep",
    lockRetained: true,
    reconciliationRequired: true,
    reconciliationMeta: okMeta,
  });
  const afterFail = applyReconcileFailureToSubmission(uncertain, failMeta);
  assert.equal(afterFail.idempotencyKey, "idem_keep");
  assert.equal(afterFail.lockRetained, true);
  assert.equal(afterFail.status, "uncertain");
  assert.equal(afterFail.reconciliationRequired, true);
  assert.equal(afterFail.reconciliationMeta?.lastCheckedAt, 1_000_000);

  // Syncing with an error meta never clears reconciliationRequired
  const afterSync = syncSubmissionEntryWithSnapshot(
    uncertain,
    makeSnapshot({ pendingInputs: [{ id: "inp_1", kind: "approval", status: "pending", prompt: "p" }] }),
    new Set(["inp_1"]),
    failMeta
  );
  assert.equal(afterSync.reconciliationRequired, true);
});

test("pure: idempotency_conflict / input_in_flight keep reconciliationRequired even after successful GET", () => {
  const okMeta = mergeReconcileMetaOnSuccess(2_000_000, "unchanged");
  for (const code of ["idempotency_conflict", "input_in_flight"]) {
    const entry = makeSub({
      status: "uncertain",
      errorCode: code,
      reconciliationRequired: true,
    });
    const synced = syncSubmissionEntryWithSnapshot(
      entry,
      makeSnapshot({ pendingInputs: [{ id: "inp_1", kind: "approval", status: "pending", prompt: "p" }] }),
      new Set(["inp_1"]),
      okMeta
    );
    assert.equal(synced.reconciliationRequired, true, `${code} must stay locked`);
  }
});

test("pure: canRetrySubmission enforces live block, mock cooldown, reconciliationRequired, and missing gates", () => {
  // Live pending_submission retry strictly disabled even with zero cooldown & no reconcile flag
  assert.equal(
    canRetrySubmission(
      makeSub({ status: "pending_submission", mode: "live", reconciliationRequired: false }),
      false,
      0
    ),
    false
  );
  // Active mock cooldown blocks retry
  assert.equal(
    canRetrySubmission(
      makeSub({ status: "pending_submission", mode: "mock", reconciliationRequired: false }),
      true,
      15
    ),
    false
  );
  // Reconciliation required blocks retry even after cooldown expires
  assert.equal(
    canRetrySubmission(
      makeSub({ status: "pending_submission", mode: "mock", reconciliationRequired: true }),
      true,
      0
    ),
    false
  );
  // Both gates satisfied permits mock retry
  assert.equal(
    canRetrySubmission(
      makeSub({ status: "pending_submission", mode: "mock", reconciliationRequired: false }),
      true,
      0
    ),
    true
  );
  // Uncertain blocked by cooldown or reconciliationRequired
  assert.equal(
    canRetrySubmission(makeSub({ status: "uncertain", reconciliationRequired: false }), true, 5),
    false
  );
  assert.equal(
    canRetrySubmission(makeSub({ status: "uncertain", reconciliationRequired: true }), true, 0),
    false
  );
  assert.equal(
    canRetrySubmission(makeSub({ status: "uncertain", reconciliationRequired: false }), true, 0),
    true
  );

  // Initial 202 pendingSubmission:true (omits gate fields) sets 30s cooldown & reconciliationRequired:true
  const psSnap = makeSnapshot({
    pendingInputs: [{ id: "inp_1", kind: "approval", status: "pending", prompt: "p" }],
    pendingSubmission: {
      inputRequestId: "inp_1",
      action: "retry_input",
      error: { code: "sub_pending", message: "Pending" },
    },
  });
  const init202 = applyAnswerHttpOutcome({
    baseKey: "k",
    responseId: "resp_fe_1",
    inputRequestId: "inp_1",
    idempotencyKey: "idem_ps_m",
    submittedPayload: { kind: "approval", decision: "approve" },
    existing: undefined,
    defaultMode: "mock",
    nowMs: 100_000,
    outcome: { kind: "pending_submission_202", mode: "mock", snapshot: psSnap },
  });
  assert.equal(init202.nextEntry.cooldownUntil, 130_000);
  assert.equal(init202.nextEntry.reconciliationRequired, true);
  assert.equal(canRetrySubmission(init202.nextEntry, true, 30), false);
  assert.equal(canRetrySubmission(init202.nextEntry, true, 0), false);

  // 409 pending_submission with retryAfterSeconds:20 & reconciliationRequired:false preserves cooldown & keeps reconcile gate
  const err409 = applyAnswerHttpOutcome({
    baseKey: "k",
    responseId: "resp_fe_1",
    inputRequestId: "inp_1",
    idempotencyKey: "idem_ps_m",
    submittedPayload: { kind: "approval", decision: "approve" },
    existing: init202.nextEntry,
    defaultMode: "mock",
    nowMs: 110_000,
    outcome: {
      kind: "error_http",
      httpStatus: 409,
      code: "pending_submission",
      message: "Wait",
      retryAfterSeconds: 20,
      reconciliationRequired: false,
      refreshRequired: true,
      lockRetained: true,
    },
  });
  assert.equal(err409.nextEntry.cooldownUntil, 130_000);
  assert.equal(err409.nextEntry.reconciliationRequired, true);

  // 409 pending_submission with missing gate fields preserves existing cooldown & reconciliationRequired
  const err409Missing = applyAnswerHttpOutcome({
    baseKey: "k",
    responseId: "resp_fe_1",
    inputRequestId: "inp_1",
    idempotencyKey: "idem_ps_m",
    submittedPayload: { kind: "approval", decision: "approve" },
    existing: init202.nextEntry,
    defaultMode: "mock",
    nowMs: 112_000,
    outcome: {
      kind: "error_http",
      httpStatus: 409,
      code: "pending_submission",
      message: "Blocked",
      retryAfterSeconds: null,
      reconciliationRequired: undefined,
      refreshRequired: true,
      lockRetained: true,
    },
  });
  assert.equal(err409Missing.nextEntry.cooldownUntil, 130_000);
  assert.equal(err409Missing.nextEntry.reconciliationRequired, true);

  // SSE frame (no reconciliationMeta) & failed GET never clear reconciliationRequired
  const afterSse = syncSubmissionEntryWithSnapshot(init202.nextEntry, psSnap, new Set(["inp_1"]));
  assert.equal(afterSse.reconciliationRequired, true);
  const afterFailedGet = syncSubmissionEntryWithSnapshot(
    init202.nextEntry,
    psSnap,
    new Set(["inp_1"]),
    mergeReconcileMetaOnFailure(null, 120_000, "timeout")
  );
  assert.equal(afterFailedGet.reconciliationRequired, true);

  // Successful mock GET clears reconciliationRequired (cooldown still respected!)
  const afterOkGet = syncSubmissionEntryWithSnapshot(
    init202.nextEntry,
    psSnap,
    new Set(["inp_1"]),
    mergeReconcileMetaOnSuccess(131_000, "unchanged")
  );
  assert.equal(afterOkGet.reconciliationRequired, false);
  assert.equal(canRetrySubmission(afterOkGet, true, 10), false);
  assert.equal(canRetrySubmission(afterOkGet, true, 0), true);

  // Live pending_submission stays non-retryable even after successful GET
  const livePs = makeSub({ status: "pending_submission", mode: "live", reconciliationRequired: true });
  const liveAfterGet = syncSubmissionEntryWithSnapshot(
    livePs,
    psSnap,
    new Set(["inp_1"]),
    mergeReconcileMetaOnSuccess(131_000, "unchanged")
  );
  assert.equal(liveAfterGet.reconciliationRequired, true);
  assert.equal(canRetrySubmission(liveAfterGet, false, 0), false);
});

// -----------------------------------------------------------------------------
// B. Check #5 reconcileMetaByResponse isolation proof
// -----------------------------------------------------------------------------
test("pure: reconcileMetaByResponse update for unsubmitted card leaves uncertain entry untouched", () => {
  const uncertainEntry = makeSub({
    idempotencyKey: "idem_u",
    reconciliationRequired: true,
    lockRetained: true,
    cooldownUntil: 9_999_999,
  });
  const submissionsMap = new Map<string, AnswerSubmissionState>([
    [uncertainEntry.key, uncertainEntry],
  ]);
  // Updating display-only per-response meta does NOT touch submissionsMap
  let reconcileMetaByResponse: Record<string, ReturnType<typeof mergeReconcileMetaOnSuccess>> = {};
  reconcileMetaByResponse = {
    ...reconcileMetaByResponse,
    resp_fe_1: mergeReconcileMetaOnSuccess(1_500_000, "unchanged"),
  };
  const after = submissionsMap.get(uncertainEntry.key)!;
  assert.equal(after, uncertainEntry);
  assert.equal(after.idempotencyKey, "idem_u");
  assert.equal(after.lockRetained, true);
  assert.equal(after.reconciliationRequired, true);
  assert.equal(after.cooldownUntil, 9_999_999);
});

// -----------------------------------------------------------------------------
// C. Real React SSR markup checks (renderToStaticMarkup — static props only)
// -----------------------------------------------------------------------------
const noopSubmit = async () => false;
const noop = () => {};

test("SSR markup: approval acceptedAnswers:[] and clarification options:[]+!allowText fallbacks", () => {
  const emptyApproval: PendingInputItem = {
    id: "ap_empty",
    kind: "approval",
    status: "pending",
    prompt: "No decisions",
    acceptedAnswers: [],
  };
  const htmlAp = renderToStaticMarkup(
    React.createElement(PendingInputCard, {
      responseId: "r1",
      item: emptyApproval,
      submission: undefined,
      isReconciling: false,
      isMock: false,
      onSubmitAnswer: noopSubmit,
      onReconcile: noop,
    })
  );
  assert.match(htmlAp, /lists no accepted decisions/i);
  assert.ok(!htmlAp.includes(">Approve<"));
  assert.ok(!htmlAp.includes(">Reject<"));

  const emptyClar: PendingInputItem = {
    id: "cl_empty",
    kind: "clarification",
    status: "pending",
    prompt: "Broken clar",
    questions: [{ id: "q0", text: "No inputs", multiple: false, allowText: false, options: [] }],
  };
  const htmlCl = renderToStaticMarkup(
    React.createElement(PendingInputCard, {
      responseId: "r1",
      item: emptyClar,
      submission: undefined,
      isReconciling: false,
      isMock: false,
      onSubmitAnswer: noopSubmit,
      onReconcile: noop,
    })
  );
  assert.match(htmlCl, /No answer choices or text input are available/i);
  assert.ok(!htmlCl.includes(">Submit answer<"));
});

test("SSR markup: waitingForInput with zero pendingInputs renders explicit fallback", () => {
  const html = renderToStaticMarkup(
    React.createElement(TurnItem, {
      turn: {
        responseId: "r_empty_wait",
        conversationId: "c1",
        mode: "live",
        userPrompt: "test",
        createdAt: 1,
        snapshot: makeSnapshot({ waitingForInput: true, pendingInputs: [] }),
        streamError: null,
        streamClosed: true,
      },
      submissions: {},
      isReconciling: false,
      onSubmitAnswer: noopSubmit,
      onReconcile: noop,
      onReconnect: noop,
    })
  );
  assert.match(html, /no question details were returned/i);
  assert.match(html, /Check status/);
});

test("SSR markup: past expiresAt does NOT block live approval buttons; honest uncertain/pending_submission copy; live retry disabled", () => {
  const pastApproval: PendingInputItem = {
    id: "ap_past",
    kind: "approval",
    status: "pending",
    prompt: "Past timestamp still rendered",
    expiresAt: "2020-01-01T00:00:00.000Z",
    acceptedAnswers: ["approve", "reject"],
    targetSummary: {
      itemId: "plan_1",
      revision: 2,
      resolved: false,
    },
  };
  const htmlPast = renderToStaticMarkup(
    React.createElement(PendingInputCard, {
      responseId: "r1",
      item: pastApproval,
      submission: undefined,
      isReconciling: false,
      isMock: false,
      onSubmitAnswer: noopSubmit,
      onReconcile: noop,
    })
  );
  assert.ok(htmlPast.includes(">Approve<"));
  assert.ok(htmlPast.includes(">Reject<"));
  assert.match(htmlPast, /could not be matched in the current response output/i);

  // Uncertain honest copy
  const htmlUnc = renderToStaticMarkup(
    React.createElement(PendingInputCard, {
      responseId: "r1",
      item: pastApproval,
      submission: makeSub({ status: "uncertain", mode: "live" }),
      isReconciling: false,
      isMock: false,
      onSubmitAnswer: noopSubmit,
      onReconcile: noop,
    })
  );
  assert.match(htmlUnc, /Delivery status is not confirmed/i);
  assert.ok(!/safe to send again|confirmed not received|definitely failed/i.test(htmlUnc));

  // Live pending_submission disables retry completely
  const htmlLivePs = renderToStaticMarkup(
    React.createElement(PendingInputCard, {
      responseId: "r1",
      item: pastApproval,
      submission: makeSub({ status: "pending_submission", mode: "live" }),
      isReconciling: false,
      isMock: false,
      onSubmitAnswer: noopSubmit,
      onReconcile: noop,
    })
  );
  assert.match(htmlLivePs, /Live retry is disabled/i);
  assert.ok(!htmlLivePs.includes("Retry same submission"));

  // Mock pending_submission during cooldown: hides Retry button, shows Retry wait
  const htmlMockPsCool = renderToStaticMarkup(
    React.createElement(PendingInputCard, {
      responseId: "r1",
      item: pastApproval,
      submission: makeSub({
        status: "pending_submission",
        mode: "mock",
        cooldownUntil: Date.now() + 20_000,
        reconciliationRequired: true,
      }),
      isReconciling: false,
      isMock: true,
      onSubmitAnswer: noopSubmit,
      onReconcile: noop,
    })
  );
  assert.ok(!htmlMockPsCool.includes("Retry same submission"));
  assert.match(htmlMockPsCool, /Retry wait:/);

  // Mock pending_submission cooldown expired, reconciliation still required: hides Retry, shows hint
  const htmlMockPsNeedGet = renderToStaticMarkup(
    React.createElement(PendingInputCard, {
      responseId: "r1",
      item: pastApproval,
      submission: makeSub({
        status: "pending_submission",
        mode: "mock",
        cooldownUntil: Date.now() - 1_000,
        reconciliationRequired: true,
      }),
      isReconciling: false,
      isMock: true,
      onSubmitAnswer: noopSubmit,
      onReconcile: noop,
    })
  );
  assert.ok(!htmlMockPsNeedGet.includes("Retry same submission"));
  assert.match(htmlMockPsNeedGet, /Check status before retrying this pending submission/i);

  // Mock pending_submission both gates satisfied: shows Retry button
  const htmlMockPsReady = renderToStaticMarkup(
    React.createElement(PendingInputCard, {
      responseId: "r1",
      item: pastApproval,
      submission: makeSub({
        status: "pending_submission",
        mode: "mock",
        cooldownUntil: Date.now() - 1_000,
        reconciliationRequired: false,
      }),
      isReconciling: false,
      isMock: true,
      onSubmitAnswer: noopSubmit,
      onReconcile: noop,
    })
  );
  assert.ok(htmlMockPsReady.includes("Retry same submission"));
});

test("SSR markup: failed check preserves last successful timestamp alongside error message", () => {
  const okMeta = mergeReconcileMetaOnSuccess(Date.UTC(2026, 11, 24, 12, 0, 0), "unchanged");
  const failMeta = mergeReconcileMetaOnFailure(
    okMeta,
    Date.UTC(2026, 11, 24, 12, 1, 0),
    "Timed out retrieving the response status. Please try again."
  );
  const item: PendingInputItem = {
    id: "ap_meta",
    kind: "approval",
    status: "pending",
    prompt: "Check meta",
    acceptedAnswers: ["approve"],
  };
  const html = renderToStaticMarkup(
    React.createElement(PendingInputCard, {
      responseId: "r1",
      item,
      submission: undefined,
      responseReconcileMeta: failMeta,
      isReconciling: false,
      isMock: true,
      onSubmitAnswer: noopSubmit,
      onReconcile: noop,
    })
  );
  assert.match(html, /Last status check:/);
  assert.match(html, /\(last successful check\)/);
  assert.match(html, /Status check failed: Timed out retrieving the response status/);
});

// -----------------------------------------------------------------------------
// D. Feature 2 — Active-Thread Persistence, Validation, Hydration & Reconnect
// -----------------------------------------------------------------------------
function createMemoryStorage(initial: Record<string, string> = {}): StorageLike & {
  map: Map<string, string>;
  setCalls: number;
  removeCalls: number;
  failGet?: Error;
  failSetQueue?: Array<Error | null>;
} {
  const map = new Map<string, string>(Object.entries(initial));
  const store = {
    map,
    setCalls: 0,
    removeCalls: 0,
    failGet: undefined as Error | undefined,
    failSetQueue: undefined as Array<Error | null> | undefined,
    getItem(key: string): string | null {
      if (store.failGet) throw store.failGet;
      return map.get(key) ?? null;
    },
    setItem(key: string, value: string): void {
      store.setCalls += 1;
      if (store.failSetQueue && store.failSetQueue.length > 0) {
        const nextErr = store.failSetQueue.shift();
        if (nextErr) throw nextErr;
      }
      map.set(key, value);
    },
    removeItem(key: string): void {
      store.removeCalls += 1;
      map.delete(key);
    },
  };
  return store;
}

function makeTurn(overrides: Partial<ConversationTurn> = {}): ConversationTurn {
  return {
    responseId: "resp_t1",
    conversationId: "conv_t1",
    mode: "mock",
    userPrompt: "Secret user prompt that must NEVER persist",
    createdAt: 1_000,
    snapshot: makeSnapshot({
      id: "resp_t1",
      conversationId: "conv_t1",
      status: "completed",
      phase: "finished",
      sequenceNumber: 4,
      outputText: "Sensitive output text",
      artifacts: [
        {
          id: "art_1",
          kind: "media",
          mediaType: "image",
          files: [
            {
              role: "primary",
              url: "https://cdn.example.invalid/signed?token=secret",
              mimeType: "image/png",
              urlExpiresAt: null,
            },
          ],
        },
      ],
      terminal: true,
      waitingForInput: false,
      isMock: true,
    }),
    streamError: null,
    streamClosed: true,
    ...overrides,
  };
}

test("F2: valid round-trip, schema v1, and prompt/payload/snapshot/URL omission", () => {
  const storage = createMemoryStorage();
  const draft: LocalThread = createDraftThread("lt_draft", 500);
  const bound: LocalThread = {
    localThreadId: "lt_1",
    conversationId: "conv_t1",
    title: "Thread · conv_t1",
    createdAt: 1_000,
    updatedAt: 2_000,
    turns: [makeTurn()],
  };

  const { payload } = buildPersistedPayload([draft, bound], draft.localThreadId);
  // Unbound draft is NOT persisted, and activeLocalThreadId is null (not pointing to missing draft).
  assert.equal(payload.schemaVersion, 1);
  assert.equal(payload.threads.length, 1);
  assert.equal(payload.activeLocalThreadId, null);

  const saved = savePersistedThreads(storage, payload);
  assert.equal(saved.ok, true);
  const raw = storage.getItem(THREAD_STORAGE_KEY)!;

  // Verify forbidden data NEVER appears in serialized localStorage string.
  for (const forbidden of [
    "Secret user prompt",
    "Sensitive output text",
    "cdn.example.invalid",
    "token=secret",
    "lt_draft",
    "artifacts",
    "snapshot",
    "idempotencyKey",
    "submittedPayload",
    "data:image",
  ]) {
    assert.ok(!raw.includes(forbidden), `Persisted JSON must omit ${forbidden}`);
  }

  const loaded = loadPersistedThreads(storage);
  assert.equal(loaded.parseError, null);
  assert.equal(loaded.storageUnavailable, false);
  assert.equal(loaded.data.threads.length, 1);
  const restored = persistedThreadToLocal(loaded.data.threads[0]);
  assert.equal(restored.turns[0].userPrompt, null);
  assert.equal(restored.turns[0].snapshot, null);
  assert.equal(restored.turns[0].mode, "mock");
  assert.equal(restored.turns[0].lastKnownSequenceNumber, 4);
  assert.equal(restored.turns[0].restored, true);
});

test("F2: strict validator rejects corrupt JSON, bad versions, unsafe IDs, unknown fields, bad numbers, invalid mode, prototype pollution & URL schemes", () => {
  assert.equal(parsePersistedThreads("{bad").ok, false);
  assert.equal(parsePersistedThreads("").ok, false);
  assert.equal(parsePersistedThreads("[]").ok, false);

  const validBase = {
    schemaVersion: 1,
    activeLocalThreadId: "lt_1",
    threads: [
      {
        localThreadId: "lt_1",
        conversationId: "conv_1",
        title: "Thread · conv_1",
        createdAt: 100,
        updatedAt: 200,
        turns: [
          {
            responseId: "resp_1",
            conversationId: "conv_1",
            createdAt: 150,
            mode: "live",
            status: "completed",
            phase: "finished",
            sequenceNumber: 3,
            terminal: true,
            waitingForInput: false,
            hasPendingSubmission: false,
          },
        ],
      },
    ],
  };

  assert.equal(parsePersistedThreads(JSON.stringify(validBase)).ok, true);
  // Unsupported schema version
  assert.equal(parsePersistedThreads(JSON.stringify({ ...validBase, schemaVersion: 2 })).ok, false);
  // Unknown field on root / thread / turn
  assert.equal(parsePersistedThreads(JSON.stringify({ ...validBase, extra: 1 })).ok, false);
  assert.equal(
    parsePersistedThreads(
      JSON.stringify({
        ...validBase,
        threads: [{ ...validBase.threads[0], prompt: "sneaky" }],
      })
    ).ok,
    false
  );
  assert.equal(
    parsePersistedThreads(
      JSON.stringify({
        ...validBase,
        threads: [
          {
            ...validBase.threads[0],
            turns: [{ ...validBase.threads[0].turns[0], url: "https://evil.test" }],
          },
        ],
      })
    ).ok,
    false
  );
  // Missing / invalid mode
  assert.equal(
    parsePersistedThreads(
      JSON.stringify({
        ...validBase,
        threads: [
          {
            ...validBase.threads[0],
            turns: [{ ...validBase.threads[0].turns[0], mode: undefined }],
          },
        ],
      })
    ).ok,
    false
  );
  assert.equal(
    parsePersistedThreads(
      JSON.stringify({
        ...validBase,
        threads: [
          {
            ...validBase.threads[0],
            turns: [{ ...validBase.threads[0].turns[0], mode: "sandbox" }],
          },
        ],
      })
    ).ok,
    false
  );
  // Unsafe IDs
  for (const badId of ["", "a/b", "a\\b", "a\nb", "..", "x%2Fy", "a".repeat(129)]) {
    assert.equal(isValidOpaqueId(badId), false);
    assert.equal(
      parsePersistedThreads(
        JSON.stringify({
          ...validBase,
          threads: [{ ...validBase.threads[0], conversationId: badId }],
        })
      ).ok,
      false
    );
  }
  // Invalid numbers (negative, float sequenceNumber, NaN serialized as null)
  assert.equal(
    parsePersistedThreads(
      JSON.stringify({
        ...validBase,
        threads: [
          {
            ...validBase.threads[0],
            turns: [{ ...validBase.threads[0].turns[0], sequenceNumber: 1.5 }],
          },
        ],
      })
    ).ok,
    false
  );
  assert.equal(
    parsePersistedThreads(
      JSON.stringify({
        ...validBase,
        threads: [
          {
            ...validBase.threads[0],
            turns: [{ ...validBase.threads[0].turns[0], createdAt: -1 }],
          },
        ],
      })
    ).ok,
    false
  );
  // Prototype pollution keys (__proto__, constructor, prototype)
  for (const key of ["__proto__", "constructor", "prototype"]) {
    const rawRoot = `{"schemaVersion":1,"activeLocalThreadId":null,"threads":[],"${key}":{}}`;
    assert.equal(parsePersistedThreads(rawRoot).ok, false, `Must reject root ${key}`);
    const rawThread = `{"schemaVersion":1,"activeLocalThreadId":null,"threads":[{"localThreadId":"lt_1","conversationId":"c1","title":"ok","createdAt":1,"updatedAt":1,"turns":[],"${key}":{}}]}`;
    assert.equal(parsePersistedThreads(rawThread).ok, false, `Must reject thread ${key}`);
    const rawTurn = `{"schemaVersion":1,"activeLocalThreadId":null,"threads":[{"localThreadId":"lt_1","conversationId":"c1","title":"ok","createdAt":1,"updatedAt":1,"turns":[{"responseId":"r1","conversationId":"c1","createdAt":1,"mode":"mock","status":"queued","phase":"queued","sequenceNumber":0,"terminal":false,"waitingForInput":false,"hasPendingSubmission":false,"${key}":{}}]}]}`;
    assert.equal(parsePersistedThreads(rawTurn).ok, false, `Must reject turn ${key}`);
  }
  // Unsafe URL schemes in title rejected
  for (const badTitle of [
    "javascript:alert(1)",
    "data:image/svg+xml,<svg/>",
    "https://evil.example/img.png",
    "http://evil.example",
    "blob:null/abc",
    "file:///etc/passwd",
  ]) {
    assert.equal(hasUnsafeUrlScheme(badTitle), true);
    assert.equal(
      parsePersistedThreads(
        JSON.stringify({
          ...validBase,
          threads: [{ ...validBase.threads[0], title: badTitle }],
        })
      ).ok,
      false
    );
  }
});

test("F2: thread/turn caps prune oldest terminal turns first and preserve active thread", () => {
  // Turn pruning: 30 active/paused/pending + 2 terminal = 32 -> MUST drop the 2 terminal turns!
  const turns = Array.from({ length: MAX_PERSISTED_TURNS_PER_THREAD }, (_, i) => ({
    responseId: `act_${i}`,
    conversationId: "c1",
    createdAt: 100 + i,
    mode: "mock" as const,
    status: "in_progress" as const,
    phase: i === 0 ? ("waiting_for_input" as const) : ("running" as const),
    sequenceNumber: 1,
    terminal: false,
    waitingForInput: i === 0,
    hasPendingSubmission: i === 1,
  }));
  // Add 2 newer terminal turns (timestamps 900, 901) — still MUST be evicted before non-terminal!
  turns.push(
    {
      responseId: "term_old",
      conversationId: "c1",
      createdAt: 900,
      mode: "mock",
      status: "completed",
      phase: "finished",
      sequenceNumber: 5,
      terminal: true,
      waitingForInput: false,
      hasPendingSubmission: false,
    },
    {
      responseId: "term_new",
      conversationId: "c1",
      createdAt: 901,
      mode: "mock",
      status: "completed",
      phase: "finished",
      sequenceNumber: 5,
      terminal: true,
      waitingForInput: false,
      hasPendingSubmission: false,
    }
  );
  const prunedTurns = pruneTurnsForCap(turns);
  assert.equal(prunedTurns.turns.length, MAX_PERSISTED_TURNS_PER_THREAD);
  assert.equal(prunedTurns.droppedActiveTurnIds.length, 0);
  assert.ok(!prunedTurns.turns.some((t) => t.responseId.startsWith("term_")));

  // All non-terminal exceeding cap -> oldest active dropped and reported!
  const overActive = [
    ...turns.slice(0, MAX_PERSISTED_TURNS_PER_THREAD),
    {
      responseId: "act_extra",
      conversationId: "c1",
      createdAt: 999,
      mode: "mock" as const,
      status: "queued" as const,
      phase: "queued" as const,
      sequenceNumber: 0,
      terminal: false,
      waitingForInput: false,
      hasPendingSubmission: false,
    },
  ];
  const prunedOver = pruneTurnsForCap(overActive);
  assert.equal(prunedOver.turns.length, MAX_PERSISTED_TURNS_PER_THREAD);
  assert.deepEqual(prunedOver.droppedActiveTurnIds, ["act_0"]);

  // Thread pruning: keeps active oldest thread, evicts oldest non-active thread
  const threads = Array.from({ length: MAX_PERSISTED_THREADS + 2 }, (_, i) => ({
    localThreadId: `lt_${i}`,
    conversationId: `c_${i}`,
    title: `Thread ${i}`,
    createdAt: 100 + i,
    updatedAt: 100 + i,
    turns: [],
  }));
  const prunedThreads = pruneThreadsForCap(threads, "lt_0");
  assert.equal(prunedThreads.threads.length, MAX_PERSISTED_THREADS);
  assert.ok(prunedThreads.threads.some((t) => t.localThreadId === "lt_0"));
  assert.equal(prunedThreads.activeLocalThreadId, "lt_0");
  assert.deepEqual(prunedThreads.droppedThreadIds, ["lt_1", "lt_2"]);
});

test("F2: SecurityError fallback, quota prune-and-retry once, then in-memory fallback, and clear/remove", () => {
  const secErr = Object.assign(new Error("denied"), { name: "SecurityError" });
  const secStore = createMemoryStorage();
  secStore.failGet = secErr;
  const loadedSec = loadPersistedThreads(secStore);
  assert.equal(loadedSec.storageUnavailable, true);
  assert.equal(loadedSec.data.threads.length, 0);

  const secWrite = createMemoryStorage();
  secWrite.failSetQueue = [secErr];
  const resSecWrite = savePersistedThreads(secWrite, {
    schemaVersion: 1,
    activeLocalThreadId: null,
    threads: [],
  });
  assert.equal(resSecWrite.ok, false);
  assert.equal(resSecWrite.storageUnavailable, true);

  // Quota error: prune once and succeed on retry
  const quotaErr = Object.assign(new Error("quota"), { name: "QuotaExceededError" });
  const twoThreadsPayload = {
    schemaVersion: 1 as const,
    activeLocalThreadId: "lt_2",
    threads: [
      {
        localThreadId: "lt_1",
        conversationId: "c1",
        title: "Old",
        createdAt: 1,
        updatedAt: 1,
        turns: [],
      },
      {
        localThreadId: "lt_2",
        conversationId: "c2",
        title: "Active",
        createdAt: 2,
        updatedAt: 2,
        turns: [],
      },
    ],
  };
  const qStoreOk = createMemoryStorage();
  qStoreOk.failSetQueue = [quotaErr, null];
  const qResOk = savePersistedThreads(qStoreOk, twoThreadsPayload);
  assert.equal(qResOk.ok, true);
  assert.equal(qResOk.quotaFallbackUsed, true);
  assert.equal(qStoreOk.setCalls, 2);
  assert.equal(qResOk.persistedPayload?.threads.length, 1);
  assert.equal(qResOk.persistedPayload?.threads[0].localThreadId, "lt_2");

  // Quota error on BOTH initial + retry -> fallback to memory (max 2 calls total)
  const qStoreFail = createMemoryStorage();
  qStoreFail.failSetQueue = [quotaErr, quotaErr];
  const qResFail = savePersistedThreads(qStoreFail, twoThreadsPayload);
  assert.equal(qResFail.ok, false);
  assert.equal(qResFail.quotaFallbackUsed, true);
  assert.equal(qResFail.storageUnavailable, true);
  assert.equal(qStoreFail.setCalls, 2);

  // Clear / remove
  const clearStore = createMemoryStorage({ [THREAD_STORAGE_KEY]: "{}" });
  assert.equal(clearPersistedThreads(clearStore).ok, true);
  assert.equal(clearStore.removeCalls, 1);
  assert.equal(clearStore.getItem(THREAD_STORAGE_KEY), null);
});

test("F2: pre-202 binding race attaches response strictly to originating localThreadId; storage event ignores clear", () => {
  const threadA = createDraftThread("lt_A", 1_000);
  const threadB = createDraftThread("lt_B", 1_100);

  // User starts POST on Thread A, then switches activeLocalThreadId to Thread B BEFORE 202 arrives!
  const bound = bindAcceptedChatResponse({
    threads: [threadA, threadB],
    activeLocalThreadId: "lt_B",
    originatingLocalThreadId: "lt_A",
    responseId: "resp_from_A",
    conversationId: "conv_from_A",
    mode: "mock",
    userPrompt: "Prompt for A",
    createdAt: 1_200,
  });
  assert.equal(bound.activeLocalThreadId, "lt_B");
  const afterA = bound.threads.find((t) => t.localThreadId === "lt_A")!;
  const afterB = bound.threads.find((t) => t.localThreadId === "lt_B")!;
  assert.equal(afterA.conversationId, "conv_from_A");
  assert.equal(afterA.turns.length, 1);
  assert.equal(afterA.turns[0].responseId, "resp_from_A");
  assert.equal(afterB.conversationId, null);
  assert.equal(afterB.turns.length, 0);

  // Cross-tab clear event (newValue: null) MUST keep unsaved draft and in-flight turns intact!
  const afterClear = mergeStorageEventUpdate({
    currentThreads: bound.threads,
    currentActiveLocalThreadId: "lt_B",
    rawNewValue: null,
  });
  assert.equal(afterClear.ignoredClear, true);
  assert.equal(afterClear.threads.length, 2);
  assert.equal(afterClear.threads[0].turns[0].responseId, "resp_from_A");

  // Cross-tab merge deduplicates by conversationId without overwriting in-memory userPrompt
  const remoteRaw = JSON.stringify({
    schemaVersion: 1,
    activeLocalThreadId: "lt_remote_alias",
    threads: [
      {
        localThreadId: "lt_remote_alias",
        conversationId: "conv_from_A",
        title: "Remote title",
        createdAt: 1_000,
        updatedAt: 2_000,
        turns: [
          {
            responseId: "resp_from_A",
            conversationId: "conv_from_A",
            createdAt: 1_200,
            mode: "mock",
            status: "completed",
            phase: "finished",
            sequenceNumber: 4,
            terminal: true,
            waitingForInput: false,
            hasPendingSubmission: false,
          },
          {
            responseId: "resp_second",
            conversationId: "conv_from_A",
            createdAt: 1_900,
            mode: "mock",
            status: "completed",
            phase: "finished",
            sequenceNumber: 4,
            terminal: true,
            waitingForInput: false,
            hasPendingSubmission: false,
          },
        ],
      },
    ],
  });
  const merged = mergeStorageEventUpdate({
    currentThreads: bound.threads,
    currentActiveLocalThreadId: "lt_A",
    rawNewValue: remoteRaw,
  });
  assert.equal(merged.threads.length, 2); // deduplicated!
  const mergedA = merged.threads.find((t) => t.localThreadId === "lt_A")!;
  assert.equal(mergedA.turns.length, 2);
  assert.equal(mergedA.turns[0].userPrompt, "Prompt for A"); // preserved in-memory prompt!
  assert.equal(mergedA.turns[1].userPrompt, null); // remote turn has no saved prompt!

  // Strengthened storage-event regression: lower-sequence AND equal-sequence non-terminal
  // incoming updates MUST NOT regress sequence, terminal flag, status, or phase!
  const terminalInMem: LocalThread = {
    localThreadId: "lt_term",
    conversationId: "conv_term",
    title: "Thread · term",
    createdAt: 1_000,
    updatedAt: 5_000,
    turns: [
      makeTurn({
        responseId: "resp_term",
        conversationId: "conv_term",
        mode: "mock",
        userPrompt: "Keep me",
        snapshot: makeSnapshot({
          id: "resp_term",
          conversationId: "conv_term",
          status: "completed",
          phase: "finished",
          sequenceNumber: 8,
          terminal: true,
          waitingForInput: false,
          isMock: true,
        }),
        lastKnownStatus: "completed",
        lastKnownPhase: "finished",
        lastKnownSequenceNumber: 8,
        lastKnownTerminal: true,
      }),
    ],
  };

  for (const badIncomingSeq of [5, 8]) {
    const rawStale = JSON.stringify({
      schemaVersion: 1,
      activeLocalThreadId: "lt_term",
      threads: [
        {
          localThreadId: "lt_term",
          conversationId: "conv_term",
          title: "Thread · term",
          createdAt: 1_000,
          updatedAt: 6_000,
          turns: [
            {
              responseId: "resp_term",
              conversationId: "conv_term",
              createdAt: 1_000,
              mode: "mock",
              status: "in_progress",
              phase: "running",
              sequenceNumber: badIncomingSeq,
              terminal: false,
              waitingForInput: false,
              hasPendingSubmission: false,
            },
          ],
        },
      ],
    });
    const afterStale = mergeStorageEventUpdate({
      currentThreads: [terminalInMem],
      currentActiveLocalThreadId: "lt_term",
      rawNewValue: rawStale,
    });
    const tAfter = afterStale.threads[0].turns[0];
    assert.equal(tAfter.lastKnownSequenceNumber, 8, `seq=${badIncomingSeq} must not regress`);
    assert.equal(tAfter.lastKnownTerminal, true, `seq=${badIncomingSeq} must not clear terminal`);
    assert.equal(tAfter.lastKnownStatus, "completed", `seq=${badIncomingSeq} must not regress status`);
    assert.equal(tAfter.lastKnownPhase, "finished", `seq=${badIncomingSeq} must not regress phase`);
    assert.equal(tAfter.snapshot?.sequenceNumber, 8);
    assert.equal(tAfter.snapshot?.terminal, true);
    assert.equal(tAfter.userPrompt, "Keep me");
  }
});

test("F2: checkThreadModeForSubmission enforces all 8 mode-safety cases and post-202 mismatch binding", () => {
  const mkThread = (conversationId: string | null, modes: Array<string>): LocalThread => ({
    localThreadId: "lt_mode",
    conversationId,
    title: conversationId ? "Bound" : "Draft",
    createdAt: 1,
    updatedAt: 2,
    turns: modes.map((mode, i) =>
      makeTurn({
        responseId: `rm_${i}`,
        conversationId: conversationId ?? "c_unused",
        mode: mode as "mock" | "live",
      })
    ),
  });

  // 1. Bound Mock -> Mock allowed
  assert.deepEqual(
    checkThreadModeForSubmission(mkThread("c1", ["mock"]), "mock"),
    { allowed: true, threadMode: "mock" }
  );

  // 2. Bound Live -> Live allowed
  assert.deepEqual(
    checkThreadModeForSubmission(mkThread("c2", ["live"]), "live"),
    { allowed: true, threadMode: "live" }
  );

  // 3. Bound Mock -> Live rejected
  const m2l = checkThreadModeForSubmission(mkThread("c3", ["mock"]), "live");
  assert.equal(m2l.allowed, false);
  if (!m2l.allowed) {
    assert.equal(m2l.reason, "mode_mismatch");
    assert.match(m2l.message, /new thread/i);
  }

  // 4. Bound Live -> Mock rejected
  const l2m = checkThreadModeForSubmission(mkThread("c4", ["live"]), "mock");
  assert.equal(l2m.allowed, false);
  if (!l2m.allowed) {
    assert.equal(l2m.reason, "mode_mismatch");
    assert.match(l2m.message, /new thread/i);
  }

  // 5. Bound thread with mixed turn modes rejected
  const mixed = checkThreadModeForSubmission(mkThread("c5", ["mock", "live"]), "live");
  assert.equal(mixed.allowed, false);
  if (!mixed.allowed) {
    assert.equal(mixed.reason, "thread_mode_mixed");
    assert.match(mixed.message, /new thread/i);
  }

  // 6. Bound thread with unknown/empty mode (including empty turns list) rejected
  const emptyTurns = checkThreadModeForSubmission(mkThread("c6", []), "mock");
  assert.equal(emptyTurns.allowed, false);
  if (!emptyTurns.allowed) assert.equal(emptyTurns.reason, "thread_mode_unknown");

  const unknownMode = checkThreadModeForSubmission(mkThread("c6b", [""]), "mock");
  assert.equal(unknownMode.allowed, false);
  if (!unknownMode.allowed) assert.equal(unknownMode.reason, "thread_mode_unknown");

  // 7. Bound thread when health mode is null / unavailable rejected
  const nullHealth = checkThreadModeForSubmission(mkThread("c7", ["mock"]), null);
  assert.equal(nullHealth.allowed, false);
  if (!nullHealth.allowed) assert.equal(nullHealth.reason, "health_unavailable");

  const undefHealth = checkThreadModeForSubmission(mkThread("c7b", ["live"]), undefined);
  assert.equal(undefHealth.allowed, false);
  if (!undefHealth.allowed) assert.equal(undefHealth.reason, "health_unavailable");

  // 8. Unbound draft remains allowed under existing gating (even if health is null or opposite)
  assert.deepEqual(
    checkThreadModeForSubmission(mkThread(null, []), null),
    { allowed: true, threadMode: null }
  );
  assert.deepEqual(
    checkThreadModeForSubmission(mkThread(null, []), "live"),
    { allowed: true, threadMode: null }
  );

  // Post-202 mode mismatch: still binds to originating thread using server mode, marks mismatched, closes stream
  const originA = createDraftThread("lt_origin", 1_000);
  const otherB = createDraftThread("lt_other", 1_100);
  const postMismatch = bindAcceptedChatResponse({
    threads: [originA, otherB],
    activeLocalThreadId: "lt_other",
    originatingLocalThreadId: "lt_origin",
    responseId: "resp_srv_live",
    conversationId: "conv_srv_live",
    mode: "live",
    expectedMode: "mock",
    userPrompt: "Started in mock",
    createdAt: 1_200,
  });
  assert.equal(postMismatch.modeMismatch, true);
  assert.equal(postMismatch.activeLocalThreadId, "lt_other");
  const boundA = postMismatch.threads.find((t) => t.localThreadId === "lt_origin")!;
  const untouchedB = postMismatch.threads.find((t) => t.localThreadId === "lt_other")!;
  assert.equal(boundA.conversationId, "conv_srv_live");
  assert.equal(boundA.turns[0].mode, "live");
  assert.equal(boundA.turns[0].hydrationState, "mode_mismatch");
  assert.equal(boundA.turns[0].streamClosed, true);
  assert.equal(boundA.turns[0].streamError?.code, "mode_mismatch");
  assert.equal(untouchedB.conversationId, null);
  assert.equal(untouchedB.turns.length, 0);
});

test("F2: GET & SSE conversationId mismatch rejection and sequence monotonicity rules", () => {
  const turn = makeTurn({
    responseId: "r_seq",
    conversationId: "conv_expected",
    snapshot: makeSnapshot({ id: "r_seq", conversationId: "conv_expected", sequenceNumber: 5 }),
  });

  // Mismatch rejected for BOTH GET and SSE
  assert.deepEqual(
    evaluateSnapshotUpdate({
      turn,
      snapshot: makeSnapshot({ id: "r_seq", conversationId: "conv_WRONG", sequenceNumber: 10 }),
      source: "get",
    }),
    { accept: false, reason: "conversation_mismatch" }
  );
  assert.deepEqual(
    evaluateSnapshotUpdate({
      turn,
      snapshot: makeSnapshot({ id: "r_seq", conversationId: "conv_WRONG", sequenceNumber: 10 }),
      source: "sse",
    }),
    { accept: false, reason: "conversation_mismatch" }
  );

  // Stale sequence rejected
  assert.deepEqual(
    evaluateSnapshotUpdate({
      turn,
      snapshot: makeSnapshot({ id: "r_seq", conversationId: "conv_expected", sequenceNumber: 4 }),
      source: "get",
    }),
    { accept: false, reason: "stale_sequence" }
  );
  assert.deepEqual(
    evaluateSnapshotUpdate({
      turn,
      snapshot: makeSnapshot({ id: "r_seq", conversationId: "conv_expected", sequenceNumber: 4 }),
      source: "sse",
    }),
    { accept: false, reason: "stale_sequence" }
  );

  // Equal sequence: GET rejects, SSE accepts
  assert.deepEqual(
    evaluateSnapshotUpdate({
      turn,
      snapshot: makeSnapshot({ id: "r_seq", conversationId: "conv_expected", sequenceNumber: 5 }),
      source: "get",
    }),
    { accept: false, reason: "stale_sequence" }
  );
  assert.deepEqual(
    evaluateSnapshotUpdate({
      turn,
      snapshot: makeSnapshot({ id: "r_seq", conversationId: "conv_expected", sequenceNumber: 5 }),
      source: "sse",
    }),
    { accept: true, reason: "accepted" }
  );
});

test("F2: mode-safe hydration plan, terminal cap (8), missing-key skip, and 2-stream cap", () => {
  const mixedTurns: ConversationTurn[] = [
    // Non-terminal matching mode -> MUST be prioritized first
    makeTurn({
      responseId: "active_1",
      conversationId: "c_mix",
      mode: "mock",
      createdAt: 10,
      snapshot: null,
      restored: true,
      lastKnownTerminal: false,
    }),
    // Mode mismatch -> MUST NOT enter autoQueue
    makeTurn({
      responseId: "live_mismatch",
      conversationId: "c_mix",
      mode: "live",
      createdAt: 999,
      snapshot: null,
      restored: true,
      lastKnownTerminal: false,
    }),
    // 10 terminal mock turns (createdAt 100..109) -> newest 8 auto-queued, oldest 2 deferred!
    ...Array.from({ length: 10 }, (_, i) =>
      makeTurn({
        responseId: `term_${i}`,
        conversationId: "c_mix",
        mode: "mock",
        createdAt: 100 + i,
        snapshot: null,
        restored: true,
        lastKnownTerminal: true,
      })
    ),
  ];
  const thread: LocalThread = {
    localThreadId: "lt_mix",
    conversationId: "c_mix",
    title: "Mix",
    createdAt: 1,
    updatedAt: 999,
    turns: mixedTurns,
  };

  // Health unavailable -> skips completely
  const noHealth = planThreadHydration(thread, null);
  assert.equal(noHealth.autoQueue.length, 0);
  assert.equal(noHealth.skippedReason, "health_unavailable");

  // Live mode missing FAL_KEY -> skips completely (zero guaranteed 503s)
  const noKey = planThreadHydration(thread, { ok: true, mode: "live", falKeyConfigured: false });
  assert.equal(noKey.autoQueue.length, 0);
  assert.equal(noKey.skippedReason, "missing_api_key");

  // Mock mode -> active_1 first, newest 8 terminal next, oldest 2 deferred, live_mismatch excluded
  const plan = planThreadHydration(thread, { ok: true, mode: "mock", falKeyConfigured: false });
  assert.equal(plan.skippedReason, null);
  assert.equal(MAX_CONCURRENT_HYDRATIONS, 2);
  assert.equal(MAX_AUTO_HYDRATE_TERMINAL_TURNS, 8);
  assert.deepEqual(plan.modeMismatchIds, ["live_mismatch"]);
  assert.equal(plan.autoQueue[0], "active_1");
  assert.equal(plan.autoQueue.length, 1 + MAX_AUTO_HYDRATE_TERMINAL_TURNS);
  assert.deepEqual(plan.deferredIds, ["term_1", "term_0"]);

  // Active stream cap: max 2 distinct streams; replacing an active stream allowed
  const active = new Set(["r1", "r2"]);
  assert.equal(canOpenAdditionalStream(active, "r1"), true);
  assert.equal(canOpenAdditionalStream(active, "r3"), false);
  assert.equal(canOpenAdditionalStream(new Set(["r1"]), "r3"), true);
});

test("F2: SSR markup for prompt-not-saved, unavailable turn, clear-local warning, and external pending_submission (null key)", () => {
  // Restored turn with prompt === null and unavailable (404) state
  const htmlUnavail = renderToStaticMarkup(
    React.createElement(TurnItem, {
      turn: makeTurn({
        userPrompt: null,
        snapshot: null,
        restored: true,
        hydrationState: "unavailable",
        hydrationError: "This response is no longer available on the server (404).",
        lastKnownStatus: "completed",
        lastKnownPhase: "finished",
      }),
      currentMode: "mock",
      submissions: {},
      isReconciling: false,
      onSubmitAnswer: noopSubmit,
      onReconcile: noop,
      onReconnect: noop,
    })
  );
  assert.ok(htmlUnavail.includes(PROMPT_NOT_SAVED_PLACEHOLDER));
  assert.match(htmlUnavail, /Response unavailable/i);
  assert.match(htmlUnavail, /404/);

  // Clear local threads confirmation warning
  const htmlClear = renderToStaticMarkup(
    React.createElement(ClearLocalThreadsNotice, {
      onConfirm: noop,
      onCancel: noop,
    })
  );
  assert.ok(htmlClear.includes(CLEAR_LOCAL_THREADS_WARNING));
  assert.match(htmlClear, /does not cancel remote work/i);
  assert.match(htmlClear, /release backend answer locks/i);

  // Externally discovered pending_submission with idempotencyKey: null disables retry honestly
  const extItem: PendingInputItem = {
    id: "ap_ext",
    kind: "approval",
    status: "pending",
    prompt: "External pending input",
    acceptedAnswers: ["approve", "reject"],
  };
  const htmlExtMock = renderToStaticMarkup(
    React.createElement(PendingInputCard, {
      responseId: "r_ext",
      item: extItem,
      submission: makeSub({
        idempotencyKey: null,
        submittedPayload: null,
        status: "pending_submission",
        mode: "mock",
        reconciliationRequired: false,
        cooldownUntil: null,
      }),
      isReconciling: false,
      isMock: true,
      onSubmitAnswer: noopSubmit,
      onReconcile: noop,
    })
  );
  assert.ok(!htmlExtMock.includes("Retry same submission"));
  assert.match(htmlExtMock, /original submission key is not stored/i);
});

await (async () => {
  // Async test: bounded hydration concurrency (max 2) and immediate stop on 429 / 503
  let inFlight = 0;
  let maxSeen = 0;
  const started: string[] = [];
  let remainingAfter429: string[] = [];

  const res429 = await runHydrationQueue({
    queue: ["q1", "q2", "q3", "q4", "q5"],
    maxConcurrency: 2,
    isAborted: () => false,
    worker: async (id) => {
      started.push(id);
      inFlight += 1;
      maxSeen = Math.max(maxSeen, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight -= 1;
      return { httpStatus: id === "q2" ? 429 : 200, aborted: false };
    },
    onRemainingIdle: (rem) => {
      remainingAfter429 = rem;
    },
  });
  assert.equal(maxSeen, 2, `Expected max concurrency 2, saw ${maxSeen}`);
  assert.equal(res429.haltedReason, "rate_limited");
  assert.ok(!started.includes("q4"));
  assert.ok(!started.includes("q5"));
  assert.ok(remainingAfter429.includes("q4"));

  const res503 = await runHydrationQueue({
    queue: ["s1", "s2", "s3", "s4"],
    maxConcurrency: 1,
    isAborted: () => false,
    worker: async (id) => ({ httpStatus: id === "s1" ? 503 : 200, aborted: false }),
  });
  assert.equal(res503.haltedReason, "service_unavailable");
  assert.deepEqual(res503.startedIds, ["s1"]);

  // Intentional stream close vs unexpected onerror
  assert.equal(
    classifyStreamError({ closedIntentionally: true, reachedTerminal: false, isCurrentSource: true }),
    "ignore"
  );
  assert.equal(
    classifyStreamError({ closedIntentionally: false, reachedTerminal: true, isCurrentSource: true }),
    "ignore"
  );
  assert.equal(
    classifyStreamError({ closedIntentionally: false, reachedTerminal: false, isCurrentSource: false }),
    "ignore"
  );
  assert.equal(
    classifyStreamError({ closedIntentionally: false, reachedTerminal: false, isCurrentSource: true }),
    "connection_interrupted"
  );

  passed += 1;
  console.log(`PASS [${passed}]: F2: bounded hydration queue (max 2), halt on 429/503, and intentional close vs onerror`);
})();

test("F2: GET reconciliation decision rules & stale-result revision/clear guards", () => {
  const loadedTurn = makeTurn({
    responseId: "r_rec",
    conversationId: "conv_rec",
    snapshot: makeSnapshot({
      id: "r_rec",
      conversationId: "conv_rec",
      status: "in_progress",
      phase: "running",
      sequenceNumber: 5,
      terminal: false,
      waitingForInput: false,
      isMock: true,
    }),
  });

  // Strictly older GET rejected without syncing submissions or starting streams
  const older = evaluateGetReconciliation({
    turn: loadedTurn,
    snapshot: makeSnapshot({ id: "r_rec", conversationId: "conv_rec", sequenceNumber: 4, terminal: false }),
  });
  assert.deepEqual(older, {
    acceptTurnSnapshot: false,
    shouldSyncSubmissions: false,
    shouldResumeStream: false,
    nextHydrationState: "hydrated",
    errorMessage: null,
    reason: "stale_sequence",
    outcome: "unchanged",
  });

  // Equal-sequence GET keeps loaded snapshot but permits submission sync (Feature 1 gate clearing)
  const equal = evaluateGetReconciliation({
    turn: loadedTurn,
    snapshot: makeSnapshot({ id: "r_rec", conversationId: "conv_rec", sequenceNumber: 5, terminal: false }),
  });
  assert.deepEqual(equal, {
    acceptTurnSnapshot: false,
    shouldSyncSubmissions: true,
    shouldResumeStream: false,
    nextHydrationState: "hydrated",
    errorMessage: null,
    reason: "equal_sequence",
    outcome: "unchanged",
  });

  // Newer non-terminal GET accepted and resumes stream
  const newer = evaluateGetReconciliation({
    turn: loadedTurn,
    snapshot: makeSnapshot({ id: "r_rec", conversationId: "conv_rec", status: "in_progress", phase: "running", sequenceNumber: 6, terminal: false, waitingForInput: false }),
  });
  assert.equal(newer.acceptTurnSnapshot, true);
  assert.equal(newer.shouldSyncSubmissions, true);
  assert.equal(newer.shouldResumeStream, true);
  assert.equal(newer.nextHydrationState, "hydrated");
  assert.equal(newer.reason, "accepted");
  assert.equal(newer.outcome, "updated");

  // Cold restore (snapshot === null): equal seq accepted, strictly older seq transitions to error
  const coldTurn = makeTurn({
    responseId: "r_cold",
    conversationId: "conv_cold",
    snapshot: null,
    restored: true,
    lastKnownSequenceNumber: 5,
    lastKnownTerminal: true,
  });
  const coldEq = evaluateGetReconciliation({
    turn: coldTurn,
    snapshot: makeSnapshot({ id: "r_cold", conversationId: "conv_cold", sequenceNumber: 5, terminal: true }),
  });
  assert.equal(coldEq.acceptTurnSnapshot, true);
  assert.equal(coldEq.shouldSyncSubmissions, true);
  assert.equal(coldEq.nextHydrationState, "hydrated");
  assert.equal(coldEq.reason, "accepted");

  const coldOld = evaluateGetReconciliation({
    turn: coldTurn,
    snapshot: makeSnapshot({ id: "r_cold", conversationId: "conv_cold", sequenceNumber: 4, terminal: true }),
  });
  assert.equal(coldOld.acceptTurnSnapshot, false);
  assert.equal(coldOld.shouldSyncSubmissions, false);
  assert.equal(coldOld.shouldResumeStream, false);
  assert.equal(coldOld.nextHydrationState, "error");
  assert.ok(coldOld.errorMessage && coldOld.errorMessage.length > 0);
  assert.equal(coldOld.reason, "stale_sequence");

  // Conversation ID mismatch rejected with error state & zero submission sync
  const mismatch = evaluateGetReconciliation({
    turn: loadedTurn,
    snapshot: makeSnapshot({ id: "r_rec", conversationId: "conv_OTHER", sequenceNumber: 9 }),
  });
  assert.equal(mismatch.acceptTurnSnapshot, false);
  assert.equal(mismatch.shouldSyncSubmissions, false);
  assert.equal(mismatch.shouldResumeStream, false);
  assert.equal(mismatch.nextHydrationState, "error");
  assert.ok(mismatch.errorMessage && mismatch.errorMessage.length > 0);
  assert.equal(mismatch.reason, "conversation_mismatch");
  assert.equal(mismatch.outcome, "error");

  // shouldApplyReconcileResult(): boolean rejection/positive-control checks only.
  // (Cannot identify which operation bumped a revision or prove hook side effects did not run.)
  // Positive controls: matching clearGen, getRev, answerRev, and snapshotRev allowed for both phases
  assert.equal(
    shouldApplyReconcileResult({
      requestClearGen: 1,
      currentClearGen: 1,
      requestGetRev: 3,
      latestGetRev: 3,
      requestAnswerRev: 2,
      latestAnswerRev: 2,
      requestSnapshotRev: 4,
      latestSnapshotRev: 4,
      phase: "success_200",
    }),
    true
  );
  assert.equal(
    shouldApplyReconcileResult({
      requestClearGen: 1,
      currentClearGen: 1,
      requestGetRev: 3,
      latestGetRev: 3,
      requestAnswerRev: 2,
      latestAnswerRev: 2,
      requestSnapshotRev: 4,
      latestSnapshotRev: 4,
      phase: "failure",
    }),
    true
  );
  // Older GET after a newer GET (getRev mismatch) returns false for both phases
  assert.equal(
    shouldApplyReconcileResult({
      requestClearGen: 1,
      currentClearGen: 1,
      requestGetRev: 2,
      latestGetRev: 4,
      requestAnswerRev: 2,
      latestAnswerRev: 2,
      requestSnapshotRev: 4,
      latestSnapshotRev: 4,
      phase: "success_200",
    }),
    false
  );
  // Older GET after a newer local answer attempt / POST outcome decision (answerRev mismatch) returns false
  assert.equal(
    shouldApplyReconcileResult({
      requestClearGen: 1,
      currentClearGen: 1,
      requestGetRev: 2,
      latestGetRev: 2,
      requestAnswerRev: 2,
      latestAnswerRev: 3,
      requestSnapshotRev: 4,
      latestSnapshotRev: 4,
      phase: "success_200",
    }),
    false
  );
  // Late failing GET after newer snapshotRev (SSE / POST snapshot / cross-tab metadata) returns false
  assert.equal(
    shouldApplyReconcileResult({
      requestClearGen: 2,
      currentClearGen: 2,
      requestGetRev: 5,
      latestGetRev: 5,
      requestAnswerRev: 1,
      latestAnswerRev: 1,
      requestSnapshotRev: 4,
      latestSnapshotRev: 6,
      phase: "failure",
    }),
    false
  );
  // Late failing GET after newer getRev or answerRev returns false
  assert.equal(
    shouldApplyReconcileResult({
      requestClearGen: 2,
      currentClearGen: 2,
      requestGetRev: 5,
      latestGetRev: 6,
      requestAnswerRev: 1,
      latestAnswerRev: 1,
      requestSnapshotRev: 4,
      latestSnapshotRev: 4,
      phase: "failure",
    }),
    false
  );
  assert.equal(
    shouldApplyReconcileResult({
      requestClearGen: 2,
      currentClearGen: 2,
      requestGetRev: 5,
      latestGetRev: 5,
      requestAnswerRev: 1,
      latestAnswerRev: 2,
      requestSnapshotRev: 4,
      latestSnapshotRev: 4,
      phase: "failure",
    }),
    false
  );
  // Post-clear GET (clearResetGen mismatch) returns false even when all revs match
  assert.equal(
    shouldApplyReconcileResult({
      requestClearGen: 0,
      currentClearGen: 1,
      requestGetRev: 9,
      latestGetRev: 9,
      requestAnswerRev: 1,
      latestAnswerRev: 1,
      requestSnapshotRev: 1,
      latestSnapshotRev: 1,
      phase: "success_200",
    }),
    false
  );

  // Separate pure metadata-helper check (complements Feature 1 test [7]):
  // failure preserves prior successful lastCheckedAt while recording error fields.
  const prevOkMeta = mergeReconcileMetaOnSuccess(10_000, "updated");
  const afterFailMeta = mergeReconcileMetaOnFailure(prevOkMeta, 12_500, "Timed out");
  assert.equal(afterFailMeta.lastCheckedAt, 10_000);
  assert.equal(afterFailMeta.lastOutcome, "error");
  assert.equal(afterFailMeta.lastErrorAt, 12_500);
  assert.equal(afterFailMeta.lastErrorMessage, "Timed out");
});

test("F2: invalid GET snapshots exit loading to error & TurnItem handles conversation_mismatch", () => {
  const turn = makeTurn({
    responseId: "r_bad",
    conversationId: "conv_bad",
    snapshot: null,
    restored: true,
    hydrationState: "loading",
  });
  const baseValid = makeSnapshot({ id: "r_bad", conversationId: "conv_bad", sequenceNumber: 2 });
  for (const invalidSnap of [
    undefined,
    null,
    {},
    { ...baseValid, id: "bad/id" },
    { ...baseValid, conversationId: "" },
    { ...baseValid, status: "unknown_status" },
    { ...baseValid, phase: "unknown_phase" },
    { ...baseValid, sequenceNumber: -1 },
    { ...baseValid, sequenceNumber: 1.2 },
    { ...baseValid, terminal: "yes" },
    { ...baseValid, waitingForInput: 1 },
    { ...baseValid, pendingInputs: "not-an-array" },
  ]) {
    const res = evaluateGetReconciliation({ turn, snapshot: invalidSnap });
    assert.equal(res.acceptTurnSnapshot, false);
    assert.equal(res.shouldSyncSubmissions, false);
    assert.equal(res.shouldResumeStream, false);
    assert.equal(res.nextHydrationState, "error");
    assert.equal(res.reason, "invalid_snapshot");
    assert.equal(res.outcome, "error");
    assert.ok(res.errorMessage && res.errorMessage.length > 0);
  }

  // TurnItem with streamError.code === "conversation_mismatch": Check status shown, Reconnect hidden
  const htmlMismatch = renderToStaticMarkup(
    React.createElement(TurnItem, {
      turn: makeTurn({
        responseId: "r_mm",
        conversationId: "conv_mm",
        snapshot: null,
        hydrationState: "error",
        hydrationError: "Mismatch",
        streamError: { code: "conversation_mismatch", message: "Conversation mismatch." },
        streamClosed: true,
      }),
      currentMode: "mock",
      submissions: {},
      isReconciling: false,
      onSubmitAnswer: noopSubmit,
      onReconcile: noop,
      onReconnect: noop,
    })
  );
  assert.ok(htmlMismatch.includes("Check status"));
  assert.ok(!htmlMismatch.includes("Reconnect stream (read-only)"));

  // Contrast: connection_interrupted keeps both Check status and Reconnect stream
  const htmlInterrupted = renderToStaticMarkup(
    React.createElement(TurnItem, {
      turn: makeTurn({
        responseId: "r_int",
        conversationId: "conv_int",
        snapshot: null,
        streamError: { code: "connection_interrupted", message: "Interrupted." },
        streamClosed: true,
      }),
      currentMode: "mock",
      submissions: {},
      isReconciling: false,
      onSubmitAnswer: noopSubmit,
      onReconcile: noop,
      onReconnect: noop,
    })
  );
  assert.ok(htmlInterrupted.includes("Check status"));
  assert.ok(htmlInterrupted.includes("Reconnect stream (read-only)"));
});

test("F2: clearPersistedThreads failure & storage warning severity precedence", () => {
  const failingRemoveStore: StorageLike = {
    getItem: () => "{}",
    setItem: () => {},
    removeItem: () => {
      throw Object.assign(new Error("blocked"), { name: "SecurityError" });
    },
  };
  assert.deepEqual(clearPersistedThreads(failingRemoveStore), {
    ok: false,
    storageUnavailable: true,
  });
  assert.deepEqual(clearPersistedThreads(null), {
    ok: false,
    storageUnavailable: true,
  });

  const clearFailed = buildClearFailedWarning();
  const storageUnavail = buildStorageUnavailableWarning("Unavailable");
  const activePruned = buildPruningWarning({
    droppedActiveTurnIds: ["a1"],
    droppedThreadActiveTurnIds: [],
    droppedThreadIds: [],
  })!;
  const historyPruned = buildPruningWarning({
    droppedActiveTurnIds: [],
    droppedThreadActiveTurnIds: [],
    droppedThreadIds: ["lt_old"],
  })!;
  assert.equal(clearFailed.kind, "clear_failed");
  assert.equal(clearFailed.severity, 3);
  assert.equal(storageUnavail.severity, 3);
  assert.equal(activePruned.severity, 2);
  assert.equal(historyPruned.severity, 1);

  // Severity 3 warnings are NOT overwritten by lower-severity warnings or implicit/false null
  assert.deepEqual(selectStorageWarning({ current: clearFailed, next: activePruned }), clearFailed);
  assert.deepEqual(selectStorageWarning({ current: clearFailed, next: historyPruned }), clearFailed);
  assert.deepEqual(selectStorageWarning({ current: clearFailed, next: activePruned, clearCurrentIfResolved: false }), clearFailed);
  assert.deepEqual(selectStorageWarning({ current: clearFailed, next: null }), clearFailed);
  assert.deepEqual(selectStorageWarning({ current: clearFailed, next: null, clearCurrentIfResolved: false }), clearFailed);
  assert.deepEqual(selectStorageWarning({ current: storageUnavail, next: activePruned }), storageUnavail);
  assert.deepEqual(selectStorageWarning({ current: storageUnavail, next: historyPruned }), storageUnavail);

  // Explicit resolution after a successful write replaces obsolete severity-3 warnings with next (including pruning or null)
  assert.equal(
    selectStorageWarning({ current: clearFailed, next: null, clearCurrentIfResolved: true }),
    null
  );
  assert.deepEqual(
    selectStorageWarning({ current: clearFailed, next: activePruned, clearCurrentIfResolved: true }),
    activePruned
  );
  assert.deepEqual(
    selectStorageWarning({ current: clearFailed, next: historyPruned, clearCurrentIfResolved: true }),
    historyPruned
  );
  assert.deepEqual(
    selectStorageWarning({ current: storageUnavail, next: activePruned, clearCurrentIfResolved: true }),
    activePruned
  );
  assert.deepEqual(
    selectStorageWarning({ current: storageUnavail, next: historyPruned, clearCurrentIfResolved: true }),
    historyPruned
  );
  // Higher-or-equal severity replaces current warning when unresolved
  assert.deepEqual(selectStorageWarning({ current: historyPruned, next: activePruned }), activePruned);
  assert.deepEqual(selectStorageWarning({ current: activePruned, next: storageUnavail }), storageUnavail);
});

test("F2: revision-based composer draft clearing preserves edits and retyped identical text", () => {
  assert.equal(shouldClearComposerDraft(5, 5), true);
  assert.equal(shouldClearComposerDraft(5, 6), false);

  // Accepted + unchanged -> clear
  assert.equal(
    resolvePostSubmitDraftAction({ accepted: true, submittedRevision: 5, currentRevision: 5 }),
    "clear"
  );
  // Accepted + edited while pending -> preserve
  assert.equal(
    resolvePostSubmitDraftAction({ accepted: true, submittedRevision: 5, currentRevision: 6 }),
    "preserve"
  );
  // Accepted + deleted and retyped identical text (revision 1 -> 3) -> preserve
  assert.equal(
    resolvePostSubmitDraftAction({ accepted: true, submittedRevision: 1, currentRevision: 3 }),
    "preserve"
  );
  // Rejected even when unchanged -> preserve
  assert.equal(
    resolvePostSubmitDraftAction({ accepted: false, submittedRevision: 5, currentRevision: 5 }),
    "preserve"
  );
  // Post-202 mode_mismatch returns accepted: true: clears only if untouched
  assert.equal(
    resolvePostSubmitDraftAction({ accepted: true, submittedRevision: 2, currentRevision: 2 }),
    "clear"
  );
  assert.equal(
    resolvePostSubmitDraftAction({ accepted: true, submittedRevision: 2, currentRevision: 4 }),
    "preserve"
  );
});

test("F2: dropped whole-thread active turn warnings & quota/unavailable precedence", () => {
  // Build 11 threads (cap = 10): oldest thread (lt_0) holds a non-terminal turn and is evicted
  const threadsWithActiveOld: LocalThread[] = Array.from(
    { length: MAX_PERSISTED_THREADS + 1 },
    (_, i) => ({
      localThreadId: `lt_${i}`,
      conversationId: `conv_${i}`,
      title: `Thread ${i}`,
      createdAt: 100 + i,
      updatedAt: 100 + i,
      turns: [
        makeTurn({
          responseId: `resp_${i}`,
          conversationId: `conv_${i}`,
          createdAt: 100 + i,
          snapshot:
            i === 0
              ? makeSnapshot({
                  id: `resp_${i}`,
                  conversationId: `conv_${i}`,
                  status: "in_progress",
                  phase: "waiting_for_input",
                  terminal: false,
                  waitingForInput: true,
                })
              : makeSnapshot({
                  id: `resp_${i}`,
                  conversationId: `conv_${i}`,
                  status: "completed",
                  phase: "finished",
                  terminal: true,
                  waitingForInput: false,
                }),
        }),
      ],
    })
  );

  const builtActive = buildPersistedPayload(threadsWithActiveOld, `lt_${MAX_PERSISTED_THREADS}`);
  assert.deepEqual(builtActive.droppedThreadIds, ["lt_0"]);
  assert.deepEqual(builtActive.droppedThreadActiveTurnIds, ["resp_0"]);
  const warnActive = buildPruningWarning({
    droppedActiveTurnIds: builtActive.droppedActiveTurnIds,
    droppedThreadActiveTurnIds: builtActive.droppedThreadActiveTurnIds,
    droppedThreadIds: builtActive.droppedThreadIds,
  });
  assert.equal(warnActive?.kind, "active_pruned");
  assert.equal(warnActive?.severity, 2);
  assert.match(warnActive?.message ?? "", /1 active or paused turn/);

  // Deduplicates identical IDs across droppedActiveTurnIds & droppedThreadActiveTurnIds
  const dedupWarn = buildPruningWarning({
    droppedActiveTurnIds: ["dup_1"],
    droppedThreadActiveTurnIds: ["dup_1", "dup_2"],
    droppedThreadIds: ["lt_0"],
  });
  assert.match(dedupWarn?.message ?? "", /2 active or paused turn/);

  // Terminal-only dropped whole thread -> history_pruned (severity 1)
  const threadsTerminalOnly: LocalThread[] = Array.from(
    { length: MAX_PERSISTED_THREADS + 1 },
    (_, i) => ({
      localThreadId: `lt_t_${i}`,
      conversationId: `conv_t_${i}`,
      title: `Thread ${i}`,
      createdAt: 100 + i,
      updatedAt: 100 + i,
      turns: [makeTurn({ responseId: `resp_t_${i}`, conversationId: `conv_t_${i}` })],
    })
  );
  const builtTerm = buildPersistedPayload(threadsTerminalOnly, `lt_t_${MAX_PERSISTED_THREADS}`);
  assert.deepEqual(builtTerm.droppedThreadIds, ["lt_t_0"]);
  assert.deepEqual(builtTerm.droppedThreadActiveTurnIds, []);
  const warnHist = buildPruningWarning({
    droppedActiveTurnIds: builtTerm.droppedActiveTurnIds,
    droppedThreadActiveTurnIds: builtTerm.droppedThreadActiveTurnIds,
    droppedThreadIds: builtTerm.droppedThreadIds,
  });
  assert.equal(warnHist?.kind, "history_pruned");
  assert.equal(warnHist?.severity, 1);

  // Quota fallback without active drops -> history_pruned (severity 1)
  const warnQuota = buildPruningWarning({
    droppedActiveTurnIds: [],
    droppedThreadActiveTurnIds: [],
    droppedThreadIds: [],
    quotaFallbackUsed: true,
  });
  assert.equal(warnQuota?.kind, "history_pruned");
  assert.equal(warnQuota?.severity, 1);
  assert.match(warnQuota?.message ?? "", /quota/i);

  // storage_unavailable (severity 3) beats active_pruned (2) and history_pruned (1)
  const warnUnavail = buildStorageUnavailableWarning("Storage unavailable");
  assert.deepEqual(selectStorageWarning({ current: warnActive, next: warnUnavail }), warnUnavail);
  assert.deepEqual(selectStorageWarning({ current: warnUnavail, next: warnActive }), warnUnavail);
  assert.deepEqual(selectStorageWarning({ current: warnUnavail, next: warnHist }), warnUnavail);
});

test("F2: quota retry active-turn warnings & token-scoped reconcile guard helpers", () => {
  const quotaErr = Object.assign(new Error("quota"), { name: "QuotaExceededError" });

  // 1. Quota retry dropping a whole thread containing a non-terminal turn -> active_pruned (severity 2)
  const twoThreadsActive = {
    schemaVersion: 1 as const,
    activeLocalThreadId: "lt_new",
    threads: [
      {
        localThreadId: "lt_old_active",
        conversationId: "c_old",
        title: "Old active",
        createdAt: 1,
        updatedAt: 1,
        turns: [
          {
            responseId: "r_old_active",
            conversationId: "c_old",
            createdAt: 1,
            mode: "mock" as const,
            status: "in_progress" as const,
            phase: "waiting_for_input" as const,
            sequenceNumber: 2,
            terminal: false,
            waitingForInput: true,
            hasPendingSubmission: false,
          },
        ],
      },
      {
        localThreadId: "lt_new",
        conversationId: "c_new",
        title: "New",
        createdAt: 2,
        updatedAt: 2,
        turns: [],
      },
    ],
  };
  const qActiveThreadStore = createMemoryStorage();
  qActiveThreadStore.failSetQueue = [quotaErr, null];
  const qActiveThreadRes = savePersistedThreads(qActiveThreadStore, twoThreadsActive);
  assert.equal(qActiveThreadRes.ok, true);
  assert.equal(qActiveThreadRes.quotaFallbackUsed, true);
  assert.deepEqual(qActiveThreadRes.quotaDroppedThreadIds, ["lt_old_active"]);
  assert.deepEqual(qActiveThreadRes.quotaDroppedThreadActiveTurnIds, ["r_old_active"]);
  assert.deepEqual(qActiveThreadRes.quotaDroppedActiveTurnIds, []);
  const qActiveThreadWarn = buildPruningWarning({
    droppedActiveTurnIds: qActiveThreadRes.quotaDroppedActiveTurnIds,
    droppedThreadActiveTurnIds: qActiveThreadRes.quotaDroppedThreadActiveTurnIds,
    droppedThreadIds: qActiveThreadRes.quotaDroppedThreadIds,
    quotaFallbackUsed: qActiveThreadRes.quotaFallbackUsed,
  });
  assert.equal(qActiveThreadWarn?.kind, "active_pruned");
  assert.equal(qActiveThreadWarn?.severity, 2);

  // 2. Quota retry dropping an active turn inside a single thread -> active_pruned (severity 2)
  const singleThreadActive = {
    schemaVersion: 1 as const,
    activeLocalThreadId: "lt_single",
    threads: [
      {
        localThreadId: "lt_single",
        conversationId: "c_s",
        title: "Single",
        createdAt: 1,
        updatedAt: 2,
        turns: [
          {
            responseId: "r_s1",
            conversationId: "c_s",
            createdAt: 1,
            mode: "mock" as const,
            status: "in_progress" as const,
            phase: "running" as const,
            sequenceNumber: 1,
            terminal: false,
            waitingForInput: false,
            hasPendingSubmission: false,
          },
          {
            responseId: "r_s2",
            conversationId: "c_s",
            createdAt: 2,
            mode: "mock" as const,
            status: "queued" as const,
            phase: "queued" as const,
            sequenceNumber: 0,
            terminal: false,
            waitingForInput: false,
            hasPendingSubmission: false,
          },
        ],
      },
    ],
  };
  const qSingleStore = createMemoryStorage();
  qSingleStore.failSetQueue = [quotaErr, null];
  const qSingleRes = savePersistedThreads(qSingleStore, singleThreadActive);
  assert.equal(qSingleRes.ok, true);
  assert.deepEqual(qSingleRes.quotaDroppedActiveTurnIds, ["r_s1"]);
  const qSingleWarn = buildPruningWarning({
    droppedActiveTurnIds: qSingleRes.quotaDroppedActiveTurnIds,
    droppedThreadActiveTurnIds: qSingleRes.quotaDroppedThreadActiveTurnIds,
    droppedThreadIds: qSingleRes.quotaDroppedThreadIds,
    quotaFallbackUsed: qSingleRes.quotaFallbackUsed,
  });
  assert.equal(qSingleWarn?.kind, "active_pruned");
  assert.equal(qSingleWarn?.severity, 2);

  // 3. Quota retry dropping only terminal history -> history_pruned (severity 1)
  const twoThreadsTerminal = {
    schemaVersion: 1 as const,
    activeLocalThreadId: "lt_new_t",
    threads: [
      {
        localThreadId: "lt_old_term",
        conversationId: "c_ot",
        title: "Old term",
        createdAt: 1,
        updatedAt: 1,
        turns: [
          {
            responseId: "r_ot",
            conversationId: "c_ot",
            createdAt: 1,
            mode: "mock" as const,
            status: "completed" as const,
            phase: "finished" as const,
            sequenceNumber: 5,
            terminal: true,
            waitingForInput: false,
            hasPendingSubmission: false,
          },
        ],
      },
      {
        localThreadId: "lt_new_t",
        conversationId: "c_nt",
        title: "New term",
        createdAt: 2,
        updatedAt: 2,
        turns: [],
      },
    ],
  };
  const qTermStore = createMemoryStorage();
  qTermStore.failSetQueue = [quotaErr, null];
  const qTermRes = savePersistedThreads(qTermStore, twoThreadsTerminal);
  assert.equal(qTermRes.ok, true);
  assert.deepEqual(qTermRes.quotaDroppedThreadActiveTurnIds, []);
  assert.deepEqual(qTermRes.quotaDroppedActiveTurnIds, []);
  const qTermWarn = buildPruningWarning({
    droppedActiveTurnIds: qTermRes.quotaDroppedActiveTurnIds,
    droppedThreadActiveTurnIds: qTermRes.quotaDroppedThreadActiveTurnIds,
    droppedThreadIds: qTermRes.quotaDroppedThreadIds,
    quotaFallbackUsed: qTermRes.quotaFallbackUsed,
  });
  assert.equal(qTermWarn?.kind, "history_pruned");
  assert.equal(qTermWarn?.severity, 1);

  // 4. Token-scoped in-flight reconcile guards & StrictMode generation invalidation
  const inFlight = new Map<string, InFlightReconcileEntry>();
  inFlight.set("r1", { token: 2, generation: 2 });
  // Stale request token 1 cannot delete token 2
  assert.equal(releaseReconcileEntry(inFlight, "r1", 1), false);
  assert.equal(inFlight.get("r1")?.token, 2);
  // Missing ID returns false
  assert.equal(releaseReconcileEntry(inFlight, "missing", 2), false);
  // Matching token releases cleanly
  assert.equal(releaseReconcileEntry(inFlight, "r1", 2), true);
  assert.equal(inFlight.has("r1"), false);

  inFlight.set("auto_old", { token: 10, generation: 1 });
  inFlight.set("auto_cur", { token: 11, generation: 2 });
  inFlight.set("manual", { token: 12 });
  const invalidated = invalidateStaleHydrationEntries(inFlight, 2);
  assert.deepEqual(invalidated, ["auto_old"]);
  assert.equal(inFlight.has("auto_old"), false);
  assert.equal(inFlight.has("auto_cur"), true);
  assert.equal(inFlight.has("manual"), true);
});

test("F2: GET/SSE arbitration, effectiveCurrentSeq, terminal monotonicity & non-promotion", () => {
  const TERMINAL_MSG =
    "Reconciliation returned a non-terminal snapshot for a turn previously recorded as terminal.";

  // 1. Equal-sequence GET after accepted SSE update (snapshotRev bumped; get/answer/clear match)
  assert.equal(
    shouldApplyReconcileResult({
      requestClearGen: 1,
      currentClearGen: 1,
      requestGetRev: 2,
      latestGetRev: 2,
      requestAnswerRev: 1,
      latestAnswerRev: 1,
      requestSnapshotRev: 3,
      latestSnapshotRev: 4,
      phase: "success_200",
    }),
    true
  );
  const eqLiveSnap = makeSnapshot({
    id: "r_eq",
    conversationId: "c_eq",
    sequenceNumber: 6,
    terminal: false,
    waitingForInput: true,
    pendingInputs: [{ id: "inp_1", kind: "approval", status: "pending", prompt: "Confirm" }],
    pendingSubmission: {
      inputRequestId: "inp_1",
      action: "retry_input",
      error: { code: "submission_pending", message: "Pending" },
    },
  });
  const eqTurn = makeTurn({
    responseId: "r_eq",
    conversationId: "c_eq",
    snapshot: eqLiveSnap,
    hydrationState: "hydrated",
  });
  const eqDecision = evaluateGetReconciliation({
    turn: eqTurn,
    snapshot: makeSnapshot({
      id: "r_eq",
      conversationId: "c_eq",
      sequenceNumber: 6,
      terminal: false,
      waitingForInput: true,
    }),
  });
  assert.equal(eqDecision.acceptTurnSnapshot, false);
  assert.equal(eqDecision.shouldSyncSubmissions, true);
  assert.equal(eqDecision.reason, "equal_sequence");

  // Pure helper syncSubmissionEntryWithSnapshot() with currentSnapshot + successful mock-GET meta
  const okGetMeta = mergeReconcileMetaOnSuccess(5_000, "unchanged");
  const mockPendingEntry = makeSub({
    responseId: "r_eq",
    inputRequestId: "inp_1",
    status: "pending_submission",
    mode: "mock",
    reconciliationRequired: true,
    cooldownUntil: null,
  });
  const clearedMock = syncSubmissionEntryWithSnapshot(
    mockPendingEntry,
    eqLiveSnap,
    new Set(["inp_1"]),
    okGetMeta
  );
  assert.equal(clearedMock.reconciliationRequired, false);

  // Live pending_submission retains gate
  const livePendingEntry = makeSub({
    responseId: "r_eq",
    inputRequestId: "inp_1",
    status: "pending_submission",
    mode: "live",
    reconciliationRequired: true,
  });
  assert.equal(
    syncSubmissionEntryWithSnapshot(livePendingEntry, eqLiveSnap, new Set(["inp_1"]), okGetMeta).reconciliationRequired,
    true
  );

  // 2. Equal-sequence terminal: false (current) vs terminal: true (GET) -> non-promotion policy
  const nonTerm8 = makeSnapshot({
    id: "r_np",
    conversationId: "c_np",
    status: "in_progress",
    phase: "running",
    sequenceNumber: 8,
    terminal: false,
    waitingForInput: false,
  });
  const term8 = makeSnapshot({
    id: "r_np",
    conversationId: "c_np",
    status: "completed",
    phase: "finished",
    sequenceNumber: 8,
    terminal: true,
    waitingForInput: false,
  });
  const npDec = evaluateGetReconciliation({
    turn: makeTurn({ responseId: "r_np", conversationId: "c_np", snapshot: nonTerm8, hydrationState: "hydrated" }),
    snapshot: term8,
  });
  assert.equal(npDec.acceptTurnSnapshot, false);
  assert.equal(npDec.shouldSyncSubmissions, true);
  assert.equal(npDec.reason, "equal_sequence");

  // 3. Valid GET older than cross-tab effective metadata (snapshot: 5, lastKnown: 8, GET: 6)
  for (const hState of ["hydrated", "mode_mismatch", "error"] as const) {
    const crossStaleTurn = makeTurn({
      responseId: "r_xs",
      conversationId: "c_xs",
      snapshot: makeSnapshot({ id: "r_xs", conversationId: "c_xs", sequenceNumber: 5, terminal: false }),
      lastKnownStatus: "completed",
      lastKnownPhase: "finished",
      lastKnownSequenceNumber: 8,
      lastKnownWaitingForInput: false,
      lastKnownHasPendingSubmission: false,
      lastKnownTerminal: true,
      hydrationState: hState,
    });
    const xsDec = evaluateGetReconciliation({
      turn: crossStaleTurn,
      snapshot: makeSnapshot({ id: "r_xs", conversationId: "c_xs", sequenceNumber: 6, terminal: true }),
    });
    assert.equal(xsDec.acceptTurnSnapshot, false);
    assert.equal(xsDec.shouldSyncSubmissions, false);
    assert.equal(xsDec.errorMessage, null);
    assert.equal(xsDec.reason, "stale_sequence");
    assert.equal(xsDec.nextHydrationState, hState);
  }

  // 4. Consistent catch-up (snapshot: 5 non-terminal OR null, lastKnown: 8 terminal, GET: 8 terminal)
  for (const curSnap of [
    makeSnapshot({ id: "r_cu", conversationId: "c_cu", sequenceNumber: 5, terminal: false }),
    null,
  ]) {
    const cuDec = evaluateGetReconciliation({
      turn: makeTurn({
        responseId: "r_cu",
        conversationId: "c_cu",
        snapshot: curSnap,
        lastKnownSequenceNumber: 8,
        lastKnownTerminal: true,
      }),
      snapshot: makeSnapshot({ id: "r_cu", conversationId: "c_cu", sequenceNumber: 8, terminal: true }),
    });
    assert.equal(cuDec.acceptTurnSnapshot, true);
    assert.equal(cuDec.shouldSyncSubmissions, true);
    assert.equal(cuDec.reason, "accepted");
  }

  // 5. Catch-up terminal conflict (snapshot: 5 non-terminal OR null, lastKnown: 8 terminal, GET: 8 non-terminal)
  for (const hState of ["hydrated", "mode_mismatch"] as const) {
    const ctcLoaded = evaluateGetReconciliation({
      turn: makeTurn({
        responseId: "r_ctc",
        conversationId: "c_ctc",
        snapshot: makeSnapshot({ id: "r_ctc", conversationId: "c_ctc", sequenceNumber: 5, terminal: false }),
        lastKnownSequenceNumber: 8,
        lastKnownTerminal: true,
        hydrationState: hState,
      }),
      snapshot: makeSnapshot({ id: "r_ctc", conversationId: "c_ctc", sequenceNumber: 8, terminal: false }),
    });
    assert.equal(ctcLoaded.acceptTurnSnapshot, false);
    assert.equal(ctcLoaded.shouldSyncSubmissions, false);
    assert.equal(ctcLoaded.reason, "terminal_regression");
    assert.equal(ctcLoaded.nextHydrationState, hState);
    assert.equal(ctcLoaded.errorMessage, null);
  }
  const ctcCold = evaluateGetReconciliation({
    turn: makeTurn({
      responseId: "r_ctc",
      conversationId: "c_ctc",
      snapshot: null,
      lastKnownSequenceNumber: 8,
      lastKnownTerminal: true,
    }),
    snapshot: makeSnapshot({ id: "r_ctc", conversationId: "c_ctc", sequenceNumber: 8, terminal: false }),
  });
  assert.equal(ctcCold.acceptTurnSnapshot, false);
  assert.equal(ctcCold.shouldSyncSubmissions, false);
  assert.equal(ctcCold.reason, "terminal_regression");
  assert.equal(ctcCold.nextHydrationState, "error");
  assert.equal(ctcCold.errorMessage, TERMINAL_MSG);

  // 6. Strictly newer terminal conflict (GET: 9 non-terminal vs effective terminal at 8)
  for (const turnVariant of [
    makeTurn({
      responseId: "r_ntc",
      conversationId: "c_ntc",
      snapshot: makeSnapshot({ id: "r_ntc", conversationId: "c_ntc", sequenceNumber: 5, terminal: false }),
      lastKnownSequenceNumber: 8,
      lastKnownTerminal: true,
      hydrationState: "mode_mismatch",
    }),
    makeTurn({
      responseId: "r_ntc",
      conversationId: "c_ntc",
      snapshot: makeSnapshot({ id: "r_ntc", conversationId: "c_ntc", sequenceNumber: 8, terminal: true }),
      hydrationState: "hydrated",
    }),
  ]) {
    const ntcDec = evaluateGetReconciliation({
      turn: turnVariant,
      snapshot: makeSnapshot({ id: "r_ntc", conversationId: "c_ntc", sequenceNumber: 9, terminal: false }),
    });
    assert.equal(ntcDec.acceptTurnSnapshot, false);
    assert.equal(ntcDec.shouldSyncSubmissions, false);
    assert.equal(ntcDec.reason, "terminal_regression");
    assert.equal(ntcDec.nextHydrationState, turnVariant.hydrationState);
    assert.equal(ntcDec.errorMessage, null);
  }
  const ntcCold = evaluateGetReconciliation({
    turn: makeTurn({
      responseId: "r_ntc",
      conversationId: "c_ntc",
      snapshot: null,
      lastKnownSequenceNumber: 8,
      lastKnownTerminal: true,
    }),
    snapshot: makeSnapshot({ id: "r_ntc", conversationId: "c_ntc", sequenceNumber: 9, terminal: false }),
  });
  assert.equal(ntcCold.acceptTurnSnapshot, false);
  assert.equal(ntcCold.shouldSyncSubmissions, false);
  assert.equal(ntcCold.reason, "terminal_regression");
  assert.equal(ntcCold.nextHydrationState, "error");
  assert.equal(ntcCold.errorMessage, TERMINAL_MSG);

  // 7. Equal-sequence terminal conflict (snapshot: 8 terminal, GET: 8 non-terminal)
  const eqTermConflict = evaluateGetReconciliation({
    turn: makeTurn({
      responseId: "r_etc",
      conversationId: "c_etc",
      snapshot: makeSnapshot({ id: "r_etc", conversationId: "c_etc", sequenceNumber: 8, terminal: true }),
      hydrationState: "hydrated",
    }),
    snapshot: makeSnapshot({ id: "r_etc", conversationId: "c_etc", sequenceNumber: 8, terminal: false }),
  });
  assert.equal(eqTermConflict.acceptTurnSnapshot, false);
  assert.equal(eqTermConflict.shouldSyncSubmissions, false);
  assert.equal(eqTermConflict.reason, "terminal_regression");
  assert.equal(eqTermConflict.nextHydrationState, "hydrated");
  assert.equal(eqTermConflict.errorMessage, null);

  // 8. Older GET after newer SSE snapshot preserves hydrationState and skips sync
  for (const hState of ["hydrated", "mode_mismatch"] as const) {
    const oldAfterSse = evaluateGetReconciliation({
      turn: makeTurn({
        responseId: "r_old_sse",
        conversationId: "c_old_sse",
        snapshot: makeSnapshot({ id: "r_old_sse", conversationId: "c_old_sse", sequenceNumber: 7, terminal: false }),
        hydrationState: hState,
      }),
      snapshot: makeSnapshot({ id: "r_old_sse", conversationId: "c_old_sse", sequenceNumber: 5, terminal: false }),
    });
    assert.equal(oldAfterSse.acceptTurnSnapshot, false);
    assert.equal(oldAfterSse.shouldSyncSubmissions, false);
    assert.equal(oldAfterSse.errorMessage, null);
    assert.equal(oldAfterSse.nextHydrationState, hState);
  }

  // 9. mergeStorageEventUpdate() reports changedResponseIds strictly for updated turns
  const baseThread: LocalThread = {
    localThreadId: "lt_m",
    conversationId: "c_m",
    title: "Thread",
    createdAt: 1,
    updatedAt: 1,
    turns: [
      makeTurn({
        responseId: "r_m1",
        conversationId: "c_m",
        snapshot: makeSnapshot({ id: "r_m1", conversationId: "c_m", sequenceNumber: 5, terminal: false }),
      }),
    ],
  };
  const mStale = mergeStorageEventUpdate({
    currentThreads: [baseThread],
    currentActiveLocalThreadId: "lt_m",
    rawNewValue: JSON.stringify({
      schemaVersion: 1,
      activeLocalThreadId: "lt_m",
      threads: [
        {
          localThreadId: "lt_m",
          conversationId: "c_m",
          title: "Thread",
          createdAt: 1,
          updatedAt: 2,
          turns: [
            {
              responseId: "r_m1",
              conversationId: "c_m",
              createdAt: 1_000,
              mode: "mock",
              status: "in_progress",
              phase: "running",
              sequenceNumber: 4,
              terminal: false,
              waitingForInput: false,
              hasPendingSubmission: false,
            },
          ],
        },
      ],
    }),
  });
  assert.deepEqual(mStale.changedResponseIds, []);
  const mNewer = mergeStorageEventUpdate({
    currentThreads: [baseThread],
    currentActiveLocalThreadId: "lt_m",
    rawNewValue: JSON.stringify({
      schemaVersion: 1,
      activeLocalThreadId: "lt_m",
      threads: [
        {
          localThreadId: "lt_m",
          conversationId: "c_m",
          title: "Thread",
          createdAt: 1,
          updatedAt: 3,
          turns: [
            {
              responseId: "r_m1",
              conversationId: "c_m",
              createdAt: 1_000,
              mode: "mock",
              status: "completed",
              phase: "finished",
              sequenceNumber: 8,
              terminal: true,
              waitingForInput: false,
              hasPendingSubmission: false,
            },
          ],
        },
      ],
    }),
  });
  assert.deepEqual(mNewer.changedResponseIds, ["r_m1"]);

  // 10. Withheld/omitted metadata preserves active cooldown, lock, gate & stored metadata
  const storedErrMeta = {
    lastCheckedAt: 10_000,
    lastOutcome: "error" as const,
    lastErrorAt: 12_000,
    lastErrorMessage: "Timed out",
  };
  const mockActiveCooldownEntry = makeSub({
    responseId: "r_eq",
    inputRequestId: "inp_1",
    status: "pending_submission",
    mode: "mock",
    reconciliationRequired: true,
    lockRetained: true,
    cooldownUntil: 50_000,
    reconciliationMeta: storedErrMeta,
  });
  const afterWithheldCooldown = syncSubmissionEntryWithSnapshot(
    mockActiveCooldownEntry,
    eqLiveSnap,
    new Set(["inp_1"])
  );
  assert.equal(afterWithheldCooldown.reconciliationRequired, true);
  assert.equal(afterWithheldCooldown.lockRetained, true);
  assert.equal(afterWithheldCooldown.cooldownUntil, 50_000);
  assert.deepEqual(afterWithheldCooldown.reconciliationMeta, storedErrMeta);

  // Non-cooldown entry with omitted metadata also retains stored fields & gate intact
  const mockNoCooldownEntry = makeSub({
    responseId: "r_eq",
    inputRequestId: "inp_1",
    status: "pending_submission",
    mode: "mock",
    reconciliationRequired: true,
    lockRetained: true,
    cooldownUntil: null,
    reconciliationMeta: storedErrMeta,
  });
  const afterWithheldNoCooldown = syncSubmissionEntryWithSnapshot(
    mockNoCooldownEntry,
    eqLiveSnap,
    new Set(["inp_1"])
  );
  assert.equal(afterWithheldNoCooldown.reconciliationRequired, true);
  assert.deepEqual(afterWithheldNoCooldown.reconciliationMeta, storedErrMeta);

  // 11. Strictly newer successful-GET metadata advances timestamp/outcome, clears lastError*, clears mock gate
  const newerOkMeta = mergeReconcileMetaOnSuccess(20_000, "updated");
  assert.deepEqual(newerOkMeta, { lastCheckedAt: 20_000, lastOutcome: "updated" });
  const eligibleMockEntry = makeSub({
    responseId: "r_eq",
    inputRequestId: "inp_1",
    status: "pending_submission",
    mode: "mock",
    reconciliationRequired: true,
    cooldownUntil: 10_000,
    reconciliationMeta: storedErrMeta,
  });
  const afterNewerOk = syncSubmissionEntryWithSnapshot(
    eligibleMockEntry,
    eqLiveSnap,
    new Set(["inp_1"]),
    newerOkMeta
  );
  assert.equal(afterNewerOk.reconciliationRequired, false);
  assert.equal(afterNewerOk.reconciliationMeta?.lastCheckedAt, 20_000);
  assert.equal(afterNewerOk.reconciliationMeta?.lastOutcome, "updated");
  assert.equal(afterNewerOk.reconciliationMeta?.lastErrorAt, undefined);
  assert.equal(afterNewerOk.reconciliationMeta?.lastErrorMessage, undefined);
});

test("F2: cross-tab sequence high-water arbitration (storage merge -> SSE -> persistence)", () => {
  // 1. Chained flow: live snapshot at seq 5, storage event brings lastKnown seq 8
  const liveSnap5 = makeSnapshot({
    id: "r_xtab",
    conversationId: "c_xtab",
    status: "in_progress",
    phase: "running",
    sequenceNumber: 5,
    terminal: false,
    waitingForInput: false,
    outputText: "live-at-5",
  });
  const initialThread: LocalThread = {
    localThreadId: "lt_xtab",
    conversationId: "c_xtab",
    title: "Thread · xtab",
    createdAt: 1_000,
    updatedAt: 2_000,
    turns: [
      makeTurn({
        responseId: "r_xtab",
        conversationId: "c_xtab",
        mode: "mock",
        userPrompt: "Keep in memory",
        snapshot: liveSnap5,
        lastKnownStatus: "in_progress",
        lastKnownPhase: "running",
        lastKnownSequenceNumber: 5,
        lastKnownTerminal: false,
        lastKnownWaitingForInput: false,
        lastKnownHasPendingSubmission: false,
        hydrationState: "hydrated",
      }),
    ],
  };

  const rawStorageSeq8 = JSON.stringify({
    schemaVersion: 1,
    activeLocalThreadId: "lt_xtab",
    threads: [
      {
        localThreadId: "lt_xtab",
        conversationId: "c_xtab",
        title: "Thread · xtab",
        createdAt: 1_000,
        updatedAt: 3_000,
        turns: [
          {
            responseId: "r_xtab",
            conversationId: "c_xtab",
            createdAt: 1_000,
            mode: "mock",
            status: "in_progress",
            phase: "running",
            sequenceNumber: 8,
            terminal: false,
            waitingForInput: false,
            hasPendingSubmission: false,
          },
        ],
      },
    ],
  });
  const afterMerge8 = mergeStorageEventUpdate({
    currentThreads: [initialThread],
    currentActiveLocalThreadId: "lt_xtab",
    rawNewValue: rawStorageSeq8,
  });
  assert.deepEqual(afterMerge8.changedResponseIds, ["r_xtab"]);
  const mergedTurn8 = afterMerge8.threads[0].turns[0];

  // Delayed SSE snapshot at seq 6 MUST be rejected against high-water mark 8 (even though 6 > live 5)
  const delayedSse6 = makeSnapshot({
    id: "r_xtab",
    conversationId: "c_xtab",
    status: "in_progress",
    phase: "running",
    sequenceNumber: 6,
    terminal: false,
    waitingForInput: false,
    outputText: "stale-at-6",
  });
  const reject6 = evaluateSnapshotUpdate({
    turn: mergedTurn8,
    snapshot: delayedSse6,
    source: "sse",
  });
  assert.deepEqual(reject6, { accept: false, reason: "stale_sequence" });

  // 2. Separate live-snapshot vs. persisted-metadata assertions after rejection
  assert.equal(mergedTurn8.snapshot?.sequenceNumber, 5);
  assert.equal(mergedTurn8.snapshot?.outputText, "live-at-5");
  assert.equal(mergedTurn8.snapshot?.terminal, false);
  assert.equal(mergedTurn8.snapshot?.status, "in_progress");
  assert.equal(mergedTurn8.snapshot?.phase, "running");
  assert.equal(mergedTurn8.lastKnownSequenceNumber, 8);
  assert.equal(mergedTurn8.userPrompt, "Keep in memory");

  const persistedAfterReject = buildPersistedPayload(afterMerge8.threads, "lt_xtab");
  const persistedTurn8 = persistedAfterReject.payload.threads[0].turns[0];
  assert.equal(persistedTurn8.sequenceNumber, 8);
  assert.equal(persistedTurn8.terminal, false);
  assert.equal("snapshot" in persistedTurn8, false);
  assert.equal("outputText" in persistedTurn8, false);

  // Subsequent stale storage event at seq 6 MUST NOT lower high-water mark 8
  const rawStorageSeq6 = JSON.stringify({
    schemaVersion: 1,
    activeLocalThreadId: "lt_xtab",
    threads: [
      {
        localThreadId: "lt_xtab",
        conversationId: "c_xtab",
        title: "Thread · xtab",
        createdAt: 1_000,
        updatedAt: 3_500,
        turns: [
          {
            responseId: "r_xtab",
            conversationId: "c_xtab",
            createdAt: 1_000,
            mode: "mock",
            status: "in_progress",
            phase: "running",
            sequenceNumber: 6,
            terminal: false,
            waitingForInput: false,
            hasPendingSubmission: false,
          },
        ],
      },
    ],
  });
  const afterStaleStorage6 = mergeStorageEventUpdate({
    currentThreads: afterMerge8.threads,
    currentActiveLocalThreadId: "lt_xtab",
    rawNewValue: rawStorageSeq6,
  });
  assert.deepEqual(afterStaleStorage6.changedResponseIds, []);
  assert.equal(afterStaleStorage6.threads[0].turns[0].lastKnownSequenceNumber, 8);
  assert.equal(afterStaleStorage6.threads[0].turns[0].snapshot?.sequenceNumber, 5);

  // 3. Boundary SSE cases on (live: 5, lastKnown: 8): equal-seq 8 and strictly newer seq 9
  const sse8NonTerm = makeSnapshot({
    id: "r_xtab",
    conversationId: "c_xtab",
    status: "in_progress",
    phase: "running",
    sequenceNumber: 8,
    terminal: false,
    waitingForInput: false,
    outputText: "sse-at-8",
  });
  assert.deepEqual(
    evaluateSnapshotUpdate({
      turn: mergedTurn8,
      snapshot: sse8NonTerm,
      source: "sse",
    }),
    { accept: true, reason: "accepted" }
  );

  const sse9 = makeSnapshot({
    id: "r_xtab",
    conversationId: "c_xtab",
    status: "in_progress",
    phase: "running",
    sequenceNumber: 9,
    terminal: false,
    waitingForInput: false,
    outputText: "sse-at-9",
  });
  const accept9 = evaluateSnapshotUpdate({
    turn: mergedTurn8,
    snapshot: sse9,
    source: "sse",
  });
  assert.deepEqual(accept9, { accept: true, reason: "accepted" });
  const updatedTo9: LocalThread = {
    ...afterMerge8.threads[0],
    turns: [
      {
        ...mergedTurn8,
        snapshot: sse9,
        lastKnownStatus: sse9.status,
        lastKnownPhase: sse9.phase,
        lastKnownSequenceNumber: sse9.sequenceNumber,
        lastKnownTerminal: sse9.terminal,
        lastKnownWaitingForInput: sse9.waitingForInput,
        lastKnownHasPendingSubmission: Boolean(sse9.pendingSubmission),
      },
    ],
  };
  assert.equal(updatedTo9.turns[0].snapshot?.sequenceNumber, 9);
  assert.equal(updatedTo9.turns[0].lastKnownSequenceNumber, 9);
  const persisted9 = buildPersistedPayload([updatedTo9], "lt_xtab").payload.threads[0].turns[0];
  assert.equal(persisted9.sequenceNumber, 9);
  assert.equal("snapshot" in persisted9, false);

  // Cold restore (snapshot: null, lastKnown: 8): SSE 6 rejected, SSE 8 accepted
  const coldTurn8 = makeTurn({
    responseId: "r_xtab",
    conversationId: "c_xtab",
    snapshot: null,
    lastKnownStatus: "in_progress",
    lastKnownPhase: "running",
    lastKnownSequenceNumber: 8,
    lastKnownTerminal: false,
  });
  assert.deepEqual(
    evaluateSnapshotUpdate({ turn: coldTurn8, snapshot: delayedSse6, source: "sse" }),
    { accept: false, reason: "stale_sequence" }
  );
  assert.deepEqual(
    evaluateSnapshotUpdate({ turn: coldTurn8, snapshot: sse8NonTerm, source: "sse" }),
    { accept: true, reason: "accepted" }
  );

  // 4. Equal-sequence terminal promotion via storage event + uniform terminal monotonicity
  const rawStorageSeq8Term = JSON.stringify({
    schemaVersion: 1,
    activeLocalThreadId: "lt_xtab",
    threads: [
      {
        localThreadId: "lt_xtab",
        conversationId: "c_xtab",
        title: "Thread · xtab",
        createdAt: 1_000,
        updatedAt: 4_000,
        turns: [
          {
            responseId: "r_xtab",
            conversationId: "c_xtab",
            createdAt: 1_000,
            mode: "mock",
            status: "completed",
            phase: "finished",
            sequenceNumber: 8,
            terminal: true,
            waitingForInput: false,
            hasPendingSubmission: false,
          },
        ],
      },
    ],
  });
  const afterTermMerge8 = mergeStorageEventUpdate({
    currentThreads: afterMerge8.threads,
    currentActiveLocalThreadId: "lt_xtab",
    rawNewValue: rawStorageSeq8Term,
  });
  assert.deepEqual(afterTermMerge8.changedResponseIds, ["r_xtab"]);
  const termTurn8 = afterTermMerge8.threads[0].turns[0];
  assert.equal(termTurn8.snapshot?.sequenceNumber, 5);
  assert.equal(termTurn8.snapshot?.terminal, false);
  assert.equal(termTurn8.lastKnownSequenceNumber, 8);
  assert.equal(termTurn8.lastKnownTerminal, true);
  assert.equal(termTurn8.lastKnownWaitingForInput, false);
  assert.equal(termTurn8.lastKnownStatus, "completed");
  assert.equal(termTurn8.lastKnownPhase, "finished");

  const persistedTerm8 = buildPersistedPayload(afterTermMerge8.threads, "lt_xtab").payload.threads[0].turns[0];
  assert.equal(persistedTerm8.sequenceNumber, 8);
  assert.equal(persistedTerm8.terminal, true);
  assert.equal(persistedTerm8.waitingForInput, false);
  assert.equal(persistedTerm8.status, "completed");
  assert.equal(persistedTerm8.phase, "finished");

  // Non-terminal SSE at seq 8 or seq 9 MUST NOT regress terminal metadata
  assert.deepEqual(
    evaluateSnapshotUpdate({ turn: termTurn8, snapshot: sse8NonTerm, source: "sse" }),
    { accept: false, reason: "stale_sequence" }
  );
  assert.deepEqual(
    evaluateSnapshotUpdate({ turn: termTurn8, snapshot: sse9, source: "sse" }),
    { accept: false, reason: "stale_sequence" }
  );
  const coldTermTurn8 = makeTurn({
    responseId: "r_xtab",
    conversationId: "c_xtab",
    snapshot: null,
    lastKnownStatus: "completed",
    lastKnownPhase: "finished",
    lastKnownSequenceNumber: 8,
    lastKnownTerminal: true,
  });
  assert.deepEqual(
    evaluateSnapshotUpdate({ turn: coldTermTurn8, snapshot: sse8NonTerm, source: "sse" }),
    { accept: false, reason: "stale_sequence" }
  );

  // Higher-seq non-terminal storage event MUST NOT regress terminal status/phase/terminal
  const termLive5: LocalThread = {
    localThreadId: "lt_t5",
    conversationId: "c_t5",
    title: "Thread · t5",
    createdAt: 1_000,
    updatedAt: 2_000,
    turns: [
      makeTurn({
        responseId: "r_t5",
        conversationId: "c_t5",
        snapshot: makeSnapshot({
          id: "r_t5",
          conversationId: "c_t5",
          status: "completed",
          phase: "finished",
          sequenceNumber: 5,
          terminal: true,
          waitingForInput: false,
        }),
      }),
    ],
  };
  const mergedNonTerm6 = mergeStorageEventUpdate({
    currentThreads: [termLive5],
    currentActiveLocalThreadId: "lt_t5",
    rawNewValue: JSON.stringify({
      schemaVersion: 1,
      activeLocalThreadId: "lt_t5",
      threads: [
        {
          localThreadId: "lt_t5",
          conversationId: "c_t5",
          title: "Thread · t5",
          createdAt: 1_000,
          updatedAt: 3_000,
          turns: [
            {
              responseId: "r_t5",
              conversationId: "c_t5",
              createdAt: 1_000,
              mode: "mock",
              status: "in_progress",
              phase: "running",
              sequenceNumber: 6,
              terminal: false,
              waitingForInput: true,
              hasPendingSubmission: false,
            },
          ],
        },
      ],
    }),
  });
  assert.equal(mergedNonTerm6.threads[0].turns[0].lastKnownSequenceNumber, 6);
  assert.equal(mergedNonTerm6.threads[0].turns[0].lastKnownTerminal, true);
  assert.equal(mergedNonTerm6.threads[0].turns[0].lastKnownWaitingForInput, false);
  assert.equal(mergedNonTerm6.threads[0].turns[0].lastKnownStatus, "completed");
  assert.equal(mergedNonTerm6.threads[0].turns[0].lastKnownPhase, "finished");

  // 5. Equal-sequence GET through evaluateGetReconciliation() + syncSubmissionEntryWithSnapshot()
  const eqGetSnap6 = makeSnapshot({
    id: "r_get_eq",
    conversationId: "c_get_eq",
    sequenceNumber: 6,
    terminal: false,
    waitingForInput: true,
    pendingInputs: [{ id: "inp_eq", kind: "approval", status: "pending", prompt: "Confirm" }],
    pendingSubmission: {
      inputRequestId: "inp_eq",
      action: "retry_input",
      error: { code: "submission_pending", message: "Pending" },
    },
  });
  const eqGetTurn = makeTurn({
    responseId: "r_get_eq",
    conversationId: "c_get_eq",
    snapshot: eqGetSnap6,
    hydrationState: "hydrated",
  });
  const getEqDecision = evaluateGetReconciliation({
    turn: eqGetTurn,
    snapshot: makeSnapshot({
      id: "r_get_eq",
      conversationId: "c_get_eq",
      sequenceNumber: 6,
      terminal: false,
      waitingForInput: true,
    }),
  });
  assert.equal(getEqDecision.acceptTurnSnapshot, false);
  assert.equal(getEqDecision.shouldSyncSubmissions, true);
  assert.equal(getEqDecision.reason, "equal_sequence");

  const syncSnapForGet = getEqDecision.acceptTurnSnapshot
    ? eqGetSnap6
    : eqGetTurn.snapshot!;
  const pendingIds = new Set(syncSnapForGet.pendingInputs.map((p) => p.id));
  const okMeta = mergeReconcileMetaOnSuccess(15_000, "unchanged");

  if (getEqDecision.shouldSyncSubmissions) {
    const eligibleMock = syncSubmissionEntryWithSnapshot(
      makeSub({
        responseId: "r_get_eq",
        inputRequestId: "inp_eq",
        status: "pending_submission",
        mode: "mock",
        reconciliationRequired: true,
        cooldownUntil: null,
      }),
      syncSnapForGet,
      pendingIds,
      okMeta
    );
    assert.equal(eligibleMock.reconciliationRequired, false);

    const liveEntry = syncSubmissionEntryWithSnapshot(
      makeSub({
        responseId: "r_get_eq",
        inputRequestId: "inp_eq",
        status: "pending_submission",
        mode: "live",
        reconciliationRequired: true,
      }),
      syncSnapForGet,
      pendingIds,
      okMeta
    );
    assert.equal(liveEntry.reconciliationRequired, true);

    const cooldownMock = syncSubmissionEntryWithSnapshot(
      makeSub({
        responseId: "r_get_eq",
        inputRequestId: "inp_eq",
        status: "pending_submission",
        mode: "mock",
        reconciliationRequired: true,
        lockRetained: true,
        cooldownUntil: 30_000,
      }),
      syncSnapForGet,
      pendingIds
    );
    assert.equal(cooldownMock.reconciliationRequired, true);
    assert.equal(cooldownMock.lockRetained, true);
    assert.equal(cooldownMock.cooldownUntil, 30_000);
  }
});

// -----------------------------------------------------------------------------
// E. Feature 2 Audit Remediation Regression Tests ([33]–[41])
// -----------------------------------------------------------------------------

test("F2 remediation [M1]: clearResetGenRef isolates in-flight submitAnswer outcomes (200/202/error/network)", () => {
  // Deterministic simulation of submitAnswer() lifecycle across clearLocalThreads().
  for (const outcomeKind of ["200", "202", "http_error", "network_error"] as const) {
    let clearResetGen = 1;
    const submissions = new Map<string, AnswerSubmissionState>();
    const inFlight = new Set<string>(["k_cleared"]);
    let answerRevBumps = 0;
    let snapshotSyncs = 0;
    let autoReconciles = 0;
    let streamOpens = 0;

    const reqClearGen = clearResetGen;
    // User confirms "Clear local" while POST /answer is pending.
    clearResetGen += 1;
    submissions.clear();
    inFlight.clear();
    // Simulate a brand-new post-clear submission reusing the same key (must not be deleted by stale finally).
    inFlight.add("k_cleared");

    const staleAfterClear = !shouldApplyAnswerOutcome({
      requestClearGen: reqClearGen,
      currentClearGen: clearResetGen,
    });
    assert.equal(staleAfterClear, true, `${outcomeKind} must be treated as stale after clear`);

    if (!staleAfterClear) {
      answerRevBumps += 1;
      submissions.set("k_cleared", makeSub({ key: "k_cleared" }));
      snapshotSyncs += 1;
      streamOpens += 1;
      inFlight.delete("k_cleared");
      autoReconciles += 1;
    }

    assert.equal(submissions.size, 0, `${outcomeKind} must not recreate cleared submission`);
    assert.equal(answerRevBumps, 0, `${outcomeKind} must not bump answerRev`);
    assert.equal(snapshotSyncs, 0, `${outcomeKind} must not sync snapshots`);
    assert.equal(streamOpens, 0, `${outcomeKind} must not open SSE stream`);
    assert.equal(autoReconciles, 0, `${outcomeKind} must not trigger auto-reconcile`);
    assert.equal(inFlight.has("k_cleared"), true, `${outcomeKind} finally must not delete new-gen lock`);
  }

  // Positive control: unchanged generation still commits normally.
  assert.equal(shouldApplyAnswerOutcome({ requestClearGen: 2, currentClearGen: 2 }), true);
});

test("F2 remediation [M2]: inactive threads cannot reopen SSE; Thread B keeps capacity; returning to A resumes", () => {
  const threadA: LocalThread = {
    localThreadId: "lt_A",
    conversationId: "c_A",
    title: "Thread A",
    createdAt: 1,
    updatedAt: 2,
    turns: [
      makeTurn({
        responseId: "r_A",
        conversationId: "c_A",
        mode: "mock",
        snapshot: makeSnapshot({
          id: "r_A",
          conversationId: "c_A",
          status: "in_progress",
          phase: "running",
          terminal: false,
          waitingForInput: false,
          pendingSubmission: null,
        }),
        streamClosed: true,
        streamError: null,
        hydrationState: "hydrated",
      }),
    ],
  };

  // User switched to Thread B before Thread A's GET / submitAnswer completed.
  assert.deepEqual(
    canOpenStreamForTurn({
      turn: threadA.turns[0],
      ownerLocalThreadId: threadA.localThreadId,
      activeLocalThreadId: "lt_B",
      healthMode: "mock",
    }),
    { allowed: false, reason: "inactive_thread" }
  );

  // Thread B retains both stream slots (MAX_ACTIVE_STREAMS = 2).
  const activeStreams = new Set<string>();
  assert.equal(canOpenAdditionalStream(activeStreams, "r_B1"), true);
  activeStreams.add("r_B1");
  assert.equal(canOpenAdditionalStream(activeStreams, "r_B2"), true);
  activeStreams.add("r_B2");
  assert.equal(canOpenAdditionalStream(activeStreams, "r_B3"), false);

  // Switching back to Thread A allows active-thread recovery to resume r_A.
  const health = { ok: true as const, mode: "mock" as const, falKeyConfigured: false };
  assert.deepEqual(planActiveThreadStreamResumes(threadA, health), ["r_A"]);

  // Does not auto-resume turns with streamError, terminal, waiting, or mismatched mode.
  const errTurn = makeTurn({
    responseId: "r_err",
    mode: "mock",
    snapshot: makeSnapshot({ id: "r_err", status: "in_progress", phase: "running", terminal: false, waitingForInput: false }),
    streamClosed: true,
    streamError: { code: "connection_interrupted", message: "dropped" },
  });
  assert.deepEqual(
    planActiveThreadStreamResumes({ ...threadA, turns: [errTurn] }, health),
    []
  );
  assert.deepEqual(
    planActiveThreadStreamResumes(threadA, { ok: true, mode: "live", falKeyConfigured: true }),
    []
  );
  assert.deepEqual(
    planActiveThreadStreamResumes(threadA, { ok: true, mode: "live", falKeyConfigured: false }),
    []
  );
});

test("F2 remediation [M3]: fail-closed read & stream mode validation across all 6 cases", () => {
  // checkTurnModeForRead fails closed when health mode is null or mismatched.
  assert.deepEqual(checkTurnModeForRead({ mode: "mock" }, null), {
    allowed: false,
    reason: "health_unavailable",
  });
  assert.deepEqual(checkTurnModeForRead({ mode: "live" }, undefined), {
    allowed: false,
    reason: "health_unavailable",
  });
  assert.deepEqual(checkTurnModeForRead({ mode: "mock" }, "live"), {
    allowed: false,
    reason: "mode_mismatch",
  });
  assert.deepEqual(checkTurnModeForRead({ mode: "live" }, "mock"), {
    allowed: false,
    reason: "mode_mismatch",
  });
  assert.deepEqual(checkTurnModeForRead({ mode: "mock" }, "mock"), { allowed: true });

  // All 6 canOpenStreamForTurn cases: only case 6 is allowed.
  assert.deepEqual(
    canOpenStreamForTurn({
      turn: { mode: "mock", hydrationState: "hydrated" },
      ownerLocalThreadId: "lt_1",
      activeLocalThreadId: "lt_1",
      healthMode: null,
    }),
    { allowed: false, reason: "health_unavailable" }
  );
  assert.deepEqual(
    canOpenStreamForTurn({
      turn: { mode: "mock", hydrationState: "hydrated" },
      ownerLocalThreadId: "lt_1",
      activeLocalThreadId: "lt_1",
      healthMode: "live",
    }),
    { allowed: false, reason: "mode_mismatch" }
  );
  assert.deepEqual(
    canOpenStreamForTurn({
      turn: { mode: "live", hydrationState: "hydrated" },
      ownerLocalThreadId: "lt_1",
      activeLocalThreadId: "lt_1",
      healthMode: "mock",
    }),
    { allowed: false, reason: "mode_mismatch" }
  );
  assert.deepEqual(
    canOpenStreamForTurn({
      turn: { mode: "mock", hydrationState: "mode_mismatch" },
      ownerLocalThreadId: "lt_1",
      activeLocalThreadId: "lt_1",
      healthMode: "mock",
    }),
    { allowed: false, reason: "mode_mismatch" }
  );
  assert.deepEqual(
    canOpenStreamForTurn({
      turn: { mode: "mock", hydrationState: "hydrated" },
      ownerLocalThreadId: "lt_A",
      activeLocalThreadId: "lt_B",
      healthMode: "mock",
    }),
    { allowed: false, reason: "inactive_thread" }
  );
  assert.deepEqual(
    canOpenStreamForTurn({
      turn: { mode: "mock", hydrationState: "hydrated" },
      ownerLocalThreadId: "lt_1",
      activeLocalThreadId: "lt_1",
      healthMode: "mock",
    }),
    { allowed: true }
  );
});

test("F2 remediation [M4]: resolveRejectedGetMutation guards stale_sequence & terminal_regression on cold GET", () => {
  // Cross-tab snapshotRev drift during cold GET: must NOT write error over newer state,
  // but if this request still owns "loading", reset loading -> idle so UI does not spin forever.
  const canFailDrift = shouldApplyReconcileResult({
    requestClearGen: 0,
    currentClearGen: 0,
    requestGetRev: 1,
    latestGetRev: 1,
    requestAnswerRev: 0,
    latestAnswerRev: 0,
    requestSnapshotRev: 1,
    latestSnapshotRev: 2,
    phase: "failure",
  });
  assert.equal(canFailDrift, false);

  for (const reason of ["stale_sequence", "terminal_regression"] as const) {
    const coldTurn = makeTurn({
      responseId: "r_cold_m4",
      conversationId: "c_m4",
      snapshot: null,
      lastKnownStatus: reason === "terminal_regression" ? "completed" : "in_progress",
      lastKnownPhase: reason === "terminal_regression" ? "finished" : "running",
      lastKnownSequenceNumber: 8,
      lastKnownTerminal: reason === "terminal_regression",
      hydrationState: "loading",
    });
    const decision = evaluateGetReconciliation({
      turn: coldTurn,
      snapshot: makeSnapshot({
        id: "r_cold_m4",
        conversationId: "c_m4",
        sequenceNumber: reason === "terminal_regression" ? 9 : 6,
        terminal: false,
      }),
    });
    assert.equal(decision.reason, reason);

    // Drifted snapshotRev with still-owned loading -> reset_loading_to_idle (no error overwrite).
    assert.equal(
      resolveRejectedGetMutation({
        hasLoadedSnapshot: false,
        canApplyFailure: canFailDrift,
        requestClearGen: 0,
        currentClearGen: 0,
        requestGetRev: 1,
        latestGetRev: 1,
        requestAnswerRev: 0,
        latestAnswerRev: 0,
        currentHydrationState: "loading",
      }),
      "reset_loading_to_idle"
    );

    // Superseded by newer GET -> ignore completely (must not steal newer request's spinner).
    assert.equal(
      resolveRejectedGetMutation({
        hasLoadedSnapshot: false,
        canApplyFailure: false,
        requestClearGen: 0,
        currentClearGen: 0,
        requestGetRev: 1,
        latestGetRev: 2,
        requestAnswerRev: 0,
        latestAnswerRev: 0,
        currentHydrationState: "loading",
      }),
      "ignore"
    );

    // Legitimate failure owned by current request -> write_error.
    assert.equal(
      resolveRejectedGetMutation({
        hasLoadedSnapshot: false,
        canApplyFailure: true,
        requestClearGen: 0,
        currentClearGen: 0,
        requestGetRev: 1,
        latestGetRev: 1,
        requestAnswerRev: 0,
        latestAnswerRev: 0,
        currentHydrationState: "loading",
      }),
      "write_error"
    );

    // Already-loaded snapshot -> ignore.
    assert.equal(
      resolveRejectedGetMutation({
        hasLoadedSnapshot: true,
        canApplyFailure: true,
        requestClearGen: 0,
        currentClearGen: 0,
        requestGetRev: 1,
        latestGetRev: 1,
        requestAnswerRev: 0,
        latestAnswerRev: 0,
        currentHydrationState: "hydrated",
      }),
      "ignore"
    );
  }
});

test("F2 remediation [L5]: clear_failed warning is not overwritten by storage_unavailable", () => {
  const clearFailed = buildClearFailedWarning();
  const storageUnavail = buildStorageUnavailableWarning("Local storage unavailable");
  const historyPruned = buildPruningWarning({
    droppedActiveTurnIds: [],
    droppedThreadActiveTurnIds: [],
    droppedThreadIds: ["lt_old"],
  })!;

  // clear_failed + storage_unavailable (unresolved) -> keeps clear_failed!
  assert.equal(
    selectStorageWarning({ current: clearFailed, next: storageUnavail }),
    clearFailed
  );
  // clear_failed + successful setItem -> clears/replaces with pruning warning or null.
  assert.equal(
    selectStorageWarning({ current: clearFailed, next: historyPruned, clearCurrentIfResolved: true }),
    historyPruned
  );
  assert.equal(
    selectStorageWarning({ current: clearFailed, next: null, clearCurrentIfResolved: true }),
    null
  );
  // Normal storage_unavailable still resists lower severity and upgrades to clear_failed.
  assert.equal(
    selectStorageWarning({ current: storageUnavail, next: historyPruned }),
    storageUnavail
  );
  assert.equal(
    selectStorageWarning({ current: storageUnavail, next: clearFailed }),
    clearFailed
  );
});

test("F2 remediation [L6]: canStartHydrationRequest enforces MAX_CONCURRENT_HYDRATIONS & thread-switch release", () => {
  const inFlight = new Map<string, InFlightReconcileEntry>();
  assert.equal(canStartHydrationRequest(inFlight, "r1", MAX_CONCURRENT_HYDRATIONS), true);
  inFlight.set("r1", { token: 1, generation: 1 });
  // Duplicate blocked
  assert.equal(canStartHydrationRequest(inFlight, "r1", MAX_CONCURRENT_HYDRATIONS), false);
  // Second slot allowed
  assert.equal(canStartHydrationRequest(inFlight, "r2", MAX_CONCURRENT_HYDRATIONS), true);
  inFlight.set("r2", { token: 2, generation: 1 });
  // Third slot blocked while 2 active
  assert.equal(canStartHydrationRequest(inFlight, "r3", MAX_CONCURRENT_HYDRATIONS), false);
  // Completion frees slot
  releaseReconcileEntry(inFlight, "r1", 1);
  assert.equal(canStartHydrationRequest(inFlight, "r3", MAX_CONCURRENT_HYDRATIONS), true);
  // Thread switch invalidating generation 1 releases auto-hydration capacity
  invalidateStaleHydrationEntries(inFlight, 2);
  assert.equal(inFlight.size, 0);
  assert.equal(canStartHydrationRequest(inFlight, "r4", MAX_CONCURRENT_HYDRATIONS), true);
});

test("F2 remediation [L7]: unbound draft requires health mode, strict accepted.mode validation & post-clear preservation", () => {
  // Health mode unknown blocks unbound draft
  assert.equal(checkUnboundDraftHealthMode(null).allowed, false);
  assert.equal(checkUnboundDraftHealthMode(undefined).allowed, false);
  assert.deepEqual(checkUnboundDraftHealthMode("mock"), { allowed: true, serverMode: "mock" });
  assert.deepEqual(checkUnboundDraftHealthMode("live"), { allowed: true, serverMode: "live" });

  // Strict 202 response validation: never defaults missing/invalid mode to "live".
  assert.equal(validateAcceptedChatResponse(null).ok, false);
  assert.equal(
    validateAcceptedChatResponse({ responseId: "r1", conversationId: "c1" }).ok,
    false
  );
  assert.equal(
    validateAcceptedChatResponse({ responseId: "r1", conversationId: "c1", mode: "staging" }).ok,
    false
  );
  assert.equal(
    validateAcceptedChatResponse({ responseId: "r1", conversationId: "c1", mode: "" }).ok,
    false
  );
  assert.equal(
    validateAcceptedChatResponse({ responseId: "../bad", conversationId: "c1", mode: "mock" }).ok,
    false
  );
  assert.deepEqual(
    validateAcceptedChatResponse({ responseId: "r1", conversationId: "c1", mode: "mock" }),
    { ok: true, responseId: "r1", conversationId: "c1", mode: "mock" }
  );
  assert.deepEqual(
    validateAcceptedChatResponse({ responseId: "r2", conversationId: "c2", mode: "live" }),
    { ok: true, responseId: "r2", conversationId: "c2", mode: "live" }
  );

  // Accepted 202 after originating thread was cleared recreates it separately without switching active thread.
  const freshDraft = createDraftThread("lt_fresh", 2_000);
  const recreated = bindAcceptedChatResponse({
    threads: [freshDraft],
    activeLocalThreadId: "lt_fresh",
    originatingLocalThreadId: "lt_cleared_origin",
    responseId: "r_after_clear",
    conversationId: "c_after_clear",
    mode: "mock",
    expectedMode: "mock",
    userPrompt: "Sent before clear",
    createdAt: 2_100,
  });
  assert.equal(recreated.activeLocalThreadId, "lt_fresh");
  assert.equal(recreated.threads.length, 2);
  assert.equal(recreated.threads.find((t) => t.localThreadId === "lt_fresh")?.turns.length, 0);
  assert.equal(
    recreated.threads.find((t) => t.localThreadId === "lt_cleared_origin")?.turns[0].responseId,
    "r_after_clear"
  );
});

test("F2 remediation [L8]: generateThreadTitle strips all/mixed/nested unsafe schemes and survives persist/reload", () => {
  const cases = [
    "javascript:alert1",
    "xhttp:data:1",
    "DaTa:HtTp:blob:xyz12345",
    "hthttp:tp:abc",
    "conv_normal_98765432",
  ];
  const storage = createMemoryStorage();
  for (const convId of cases) {
    const title = generateThreadTitle(convId);
    assert.equal(isSafeDisplayTitle(title), true, `Unsafe title generated for ${convId}: ${title}`);
    assert.equal(hasUnsafeUrlScheme(title), false, `Title still contains scheme for ${convId}: ${title}`);

    const thread: LocalThread = {
      localThreadId: "lt_title_rt",
      conversationId: convId,
      title,
      createdAt: 1_000,
      updatedAt: 1_000,
      turns: [makeTurn({ responseId: "r_rt", conversationId: convId })],
    };
    const { payload } = buildPersistedPayload([thread], "lt_title_rt");
    const saved = savePersistedThreads(storage, payload);
    assert.equal(saved.ok, true);
    const loaded = loadPersistedThreads(storage);
    assert.equal(loaded.parseError, null, `Reload failed for ${convId}`);
    assert.equal(loaded.data.threads.length, 1);
  }
});

test("F2 remediation [§12D]: ThreadSwitcher renders storageWarning with role=status when dialog is closed", () => {
  const html = renderToStaticMarkup(
    React.createElement(ThreadSwitcher, {
      threads: [createDraftThread("lt_s", 1)],
      activeLocalThreadId: "lt_s",
      storageWarning: "Saved browser metadata could not be removed and may reappear after reload.",
      hydrationPausedReason: null,
      onSelectThread: noop,
      onNewThread: noop,
      onClearLocalThreads: noop,
    })
  );
  assert.match(html, /role="status"/);
  assert.match(html, /aria-live="polite"/);
  assert.match(html, /may reappear after reload/);
  assert.ok(!html.includes('role="alertdialog"'));
});

// -----------------------------------------------------------------------------
// F. Feature 2 — Rejected POST Answer Snapshot Isolation ([42]–[45])
//    Note: Helper-level tests + static caller source inspection only; these
//    do NOT execute the submitAnswer() React hook end-to-end.
// -----------------------------------------------------------------------------

test("F2 answer snapshot [42]: lower-sequence POST snapshot rejected; direct HTTP outcome & trusted entry preserved without leakage", () => {
  const currentTurn = makeTurn({
    responseId: "resp_ans_stale",
    conversationId: "conv_trusted",
    mode: "mock",
    snapshot: makeSnapshot({
      id: "resp_ans_stale",
      conversationId: "conv_trusted",
      sequenceNumber: 6,
      status: "in_progress",
      phase: "waiting_for_input",
      terminal: false,
      waitingForInput: true,
      pendingInputs: [{ id: "inp_1", kind: "approval", status: "pending", prompt: "Trusted" }],
    }),
  });

  const staleRejectedSnap = makeSnapshot({
    id: "resp_ans_stale",
    conversationId: "conv_trusted",
    sequenceNumber: 4,
    status: "completed",
    phase: "finished",
    terminal: true,
    waitingForInput: false,
    pendingInputs: [{ id: "inp_evil", kind: "approval", status: "pending", prompt: "Leaked" }],
    pendingSubmission: {
      inputRequestId: "inp_evil",
      action: "retry_input",
      error: { code: "leaked_stale_code", message: "LEAKED STALE ERROR" },
    },
  });

  // Helper-level arbitration blocks turn update, snapshotRev bump, submission sync, and stream resume.
  assert.deepEqual(
    evaluateAnswerSnapshotForCommit({ turn: currentTurn, snapshot: staleRejectedSnap }),
    {
      acceptSnapshot: false,
      shouldUpdateTurn: false,
      shouldBumpSnapshotRevision: false,
      shouldSyncSubmissions: false,
      shouldConsiderResumeStream: false,
      reason: "stale_sequence",
    }
  );

  // Missing turn also blocks all snapshot-driven mutations.
  assert.deepEqual(
    evaluateAnswerSnapshotForCommit({ turn: null, snapshot: staleRejectedSnap }),
    {
      acceptSnapshot: false,
      shouldUpdateTurn: false,
      shouldBumpSnapshotRevision: false,
      shouldSyncSubmissions: false,
      shouldConsiderResumeStream: false,
      reason: "conversation_mismatch",
    }
  );

  // Absent snapshot (e.g. withheld after rejection) keeps all snapshot-driven flags false.
  assert.deepEqual(
    evaluateAnswerSnapshotForCommit({ turn: currentTurn, snapshot: null }),
    {
      acceptSnapshot: false,
      shouldUpdateTurn: false,
      shouldBumpSnapshotRevision: false,
      shouldSyncSubmissions: false,
      shouldConsiderResumeStream: false,
      reason: "no_snapshot",
    }
  );

  // Withholding rejected snapshot from applyAnswerHttpOutcome() on 202 pending_submission (no existing pendingSubmission)
  // preserves direct HTTP outcome gates and uses safe fallback (zero leaked fields).
  const noExistingRes = applyAnswerHttpOutcome({
    baseKey: answerSubmissionKey("resp_ans_stale", "inp_1"),
    responseId: "resp_ans_stale",
    inputRequestId: "inp_1",
    idempotencyKey: "idem_ps_stale",
    submittedPayload: { kind: "approval", decision: "approve" },
    existing: undefined,
    defaultMode: "mock",
    nowMs: 100_000,
    outcome: { kind: "pending_submission_202", mode: "mock" },
  });
  assert.equal(noExistingRes.nextEntry.status, "pending_submission");
  assert.equal(noExistingRes.nextEntry.lockRetained, true);
  assert.equal(noExistingRes.nextEntry.editLocked, true);
  assert.equal(noExistingRes.nextEntry.refreshRequired, true);
  assert.equal(noExistingRes.nextEntry.reconciliationRequired, true);
  assert.equal(noExistingRes.nextEntry.retryAfterSeconds, 30);
  assert.equal(noExistingRes.nextEntry.cooldownUntil, 130_000);
  assert.equal(noExistingRes.nextEntry.pendingSubmission, null);
  assert.equal(noExistingRes.nextEntry.errorCode, "pending_submission");
  assert.doesNotMatch(noExistingRes.nextEntry.errorMessage ?? "", /LEAKED STALE ERROR/);
  assert.equal(noExistingRes.updateTurnSnapshot, null);
  assert.equal(noExistingRes.shouldResumeStream, false);

  // When an existing trusted pendingSubmission is present, it is preserved verbatim without leakage.
  const trustedPs = {
    inputRequestId: "inp_1",
    action: "retry_input" as const,
    error: { code: "trusted_code", message: "Trusted pending submission message" },
  };
  const existingTrusted = makeSub({
    responseId: "resp_ans_stale",
    inputRequestId: "inp_1",
    status: "pending_submission",
    mode: "mock",
    pendingSubmission: trustedPs,
    errorCode: "trusted_code",
    errorMessage: "Trusted pending submission message",
  });
  const withTrustedRes = applyAnswerHttpOutcome({
    baseKey: answerSubmissionKey("resp_ans_stale", "inp_1"),
    responseId: "resp_ans_stale",
    inputRequestId: "inp_1",
    idempotencyKey: "idem_ps_stale",
    submittedPayload: { kind: "approval", decision: "approve" },
    existing: existingTrusted,
    defaultMode: "mock",
    nowMs: 200_000,
    outcome: { kind: "pending_submission_202", mode: "mock" },
  });
  assert.deepEqual(withTrustedRes.nextEntry.pendingSubmission, trustedPs);
  assert.equal(withTrustedRes.nextEntry.errorCode, "trusted_code");
  assert.equal(withTrustedRes.nextEntry.errorMessage, "Trusted pending submission message");
  assert.equal(withTrustedRes.nextEntry.cooldownUntil, 230_000);
  assert.equal(withTrustedRes.nextEntry.reconciliationRequired, true);
  assert.equal(withTrustedRes.updateTurnSnapshot, null);
  assert.equal(withTrustedRes.shouldResumeStream, false);
});

test("F2 answer snapshot [43]: conversationId-mismatched POST snapshot rejected for both accepted_202 and pending_submission_202", () => {
  const currentTurn = makeTurn({
    responseId: "resp_ans_mm",
    conversationId: "conv_expected",
    mode: "live",
    snapshot: makeSnapshot({
      id: "resp_ans_mm",
      conversationId: "conv_expected",
      sequenceNumber: 3,
      terminal: false,
      waitingForInput: true,
    }),
  });
  const mismatchedSnap = makeSnapshot({
    id: "resp_ans_mm",
    conversationId: "conv_OTHER",
    sequenceNumber: 12,
    status: "completed",
    phase: "finished",
    terminal: true,
    waitingForInput: false,
    pendingInputs: [],
    pendingSubmission: {
      inputRequestId: "inp_other",
      action: "retry_input",
      error: { code: "leaked_mm_code", message: "LEAKED MISMATCH ERROR" },
    },
  });

  assert.deepEqual(
    evaluateAnswerSnapshotForCommit({ turn: currentTurn, snapshot: mismatchedSnap }),
    {
      acceptSnapshot: false,
      shouldUpdateTurn: false,
      shouldBumpSnapshotRevision: false,
      shouldSyncSubmissions: false,
      shouldConsiderResumeStream: false,
      reason: "conversation_mismatch",
    }
  );

  // Live 202 pending_submission with mismatched snapshot withheld -> gates preserved, no leaked details.
  const livePsRes = applyAnswerHttpOutcome({
    baseKey: answerSubmissionKey("resp_ans_mm", "inp_1"),
    responseId: "resp_ans_mm",
    inputRequestId: "inp_1",
    idempotencyKey: "idem_mm_live",
    submittedPayload: { kind: "approval", decision: "approve" },
    existing: makeSub({
      responseId: "resp_ans_mm",
      inputRequestId: "inp_1",
      status: "uncertain",
      errorCode: "input_uncertain",
      pendingSubmission: null,
      mode: "live",
    }),
    defaultMode: "live",
    nowMs: 300_000,
    outcome: { kind: "pending_submission_202", mode: "live" },
  });
  assert.equal(livePsRes.nextEntry.status, "pending_submission");
  assert.equal(livePsRes.nextEntry.lockRetained, true);
  assert.equal(livePsRes.nextEntry.refreshRequired, true);
  assert.equal(livePsRes.nextEntry.reconciliationRequired, true);
  assert.equal(livePsRes.nextEntry.retryAfterSeconds, null);
  assert.equal(livePsRes.nextEntry.cooldownUntil, null);
  assert.equal(livePsRes.nextEntry.pendingSubmission, null);
  assert.equal(livePsRes.nextEntry.errorCode, "pending_submission");
  assert.doesNotMatch(livePsRes.nextEntry.errorMessage ?? "", /LEAKED MISMATCH ERROR/);
  assert.equal(livePsRes.updateTurnSnapshot, null);
  assert.equal(livePsRes.shouldResumeStream, false);

  // accepted_202 with mismatched snapshot withheld -> direct accepted entry kept, no stream resume or turn update.
  const accRes = applyAnswerHttpOutcome({
    baseKey: answerSubmissionKey("resp_ans_mm", "inp_1"),
    responseId: "resp_ans_mm",
    inputRequestId: "inp_1",
    idempotencyKey: "idem_mm_acc",
    submittedPayload: { kind: "approval", decision: "approve" },
    existing: undefined,
    defaultMode: "live",
    nowMs: 300_000,
    outcome: { kind: "accepted_202", mode: "live" },
  });
  assert.equal(accRes.nextEntry.status, "accepted");
  assert.equal(accRes.nextEntry.editLocked, true);
  assert.equal(accRes.updateTurnSnapshot, null);
  assert.equal(accRes.shouldResumeStream, false);
});

test("F2 answer snapshot [44]: accepted/equal-seq snapshots allowed (source:sse semantics) while terminal regression is rejected", () => {
  const nonTermTurn = makeTurn({
    responseId: "resp_ans_ok",
    conversationId: "conv_ok",
    mode: "mock",
    snapshot: makeSnapshot({
      id: "resp_ans_ok",
      conversationId: "conv_ok",
      sequenceNumber: 5,
      status: "in_progress",
      phase: "waiting_for_input",
      terminal: false,
      waitingForInput: true,
    }),
  });

  // Equal-sequence (source: "sse" semantics) is accepted.
  const eqSnap = makeSnapshot({
    id: "resp_ans_ok",
    conversationId: "conv_ok",
    sequenceNumber: 5,
    status: "in_progress",
    phase: "running",
    terminal: false,
    waitingForInput: false,
    pendingInputs: [],
  });
  assert.deepEqual(
    evaluateAnswerSnapshotForCommit({ turn: nonTermTurn, snapshot: eqSnap }),
    {
      acceptSnapshot: true,
      shouldUpdateTurn: true,
      shouldBumpSnapshotRevision: true,
      shouldSyncSubmissions: true,
      shouldConsiderResumeStream: true,
      reason: "accepted",
    }
  );
  const eqAccOutcome = applyAnswerHttpOutcome({
    baseKey: answerSubmissionKey("resp_ans_ok", "inp_1"),
    responseId: "resp_ans_ok",
    inputRequestId: "inp_1",
    idempotencyKey: "idem_ok_eq",
    submittedPayload: { kind: "approval", decision: "approve" },
    existing: undefined,
    defaultMode: "mock",
    nowMs: 400_000,
    outcome: { kind: "accepted_202", mode: "mock", snapshot: eqSnap },
  });
  assert.equal(eqAccOutcome.updateTurnSnapshot, eqSnap);
  assert.equal(eqAccOutcome.shouldResumeStream, true);

  // Accepted 202 pending_submission with valid snapshot still preserves snapshot details (Feature 1 contract).
  const okPs = {
    inputRequestId: "inp_1",
    action: "retry_input" as const,
    error: { code: "sub_pending_ok", message: "Accepted pending details" },
  };
  const okPsSnap = makeSnapshot({
    id: "resp_ans_ok",
    conversationId: "conv_ok",
    sequenceNumber: 6,
    terminal: false,
    waitingForInput: true,
    pendingSubmission: okPs,
  });
  assert.equal(
    evaluateAnswerSnapshotForCommit({ turn: nonTermTurn, snapshot: okPsSnap }).acceptSnapshot,
    true
  );
  const okPsOutcome = applyAnswerHttpOutcome({
    baseKey: answerSubmissionKey("resp_ans_ok", "inp_1"),
    responseId: "resp_ans_ok",
    inputRequestId: "inp_1",
    idempotencyKey: "idem_ok_ps",
    submittedPayload: { kind: "approval", decision: "approve" },
    existing: undefined,
    defaultMode: "mock",
    nowMs: 400_000,
    outcome: { kind: "pending_submission_202", mode: "mock", snapshot: okPsSnap },
  });
  assert.deepEqual(okPsOutcome.nextEntry.pendingSubmission, okPs);
  assert.equal(okPsOutcome.nextEntry.errorCode, "sub_pending_ok");
  assert.equal(okPsOutcome.nextEntry.reconciliationRequired, true);
  assert.equal(okPsOutcome.nextEntry.cooldownUntil, 430_000);
  assert.equal(okPsOutcome.updateTurnSnapshot, okPsSnap);
  assert.equal(okPsOutcome.shouldResumeStream, false);

  // Terminal protection: terminal: true -> false rejected even at higher sequence.
  const termTurn = makeTurn({
    responseId: "resp_ans_term",
    conversationId: "conv_term",
    snapshot: makeSnapshot({
      id: "resp_ans_term",
      conversationId: "conv_term",
      sequenceNumber: 7,
      status: "completed",
      phase: "finished",
      terminal: true,
      waitingForInput: false,
    }),
  });
  const regressedSnap = makeSnapshot({
    id: "resp_ans_term",
    conversationId: "conv_term",
    sequenceNumber: 10,
    status: "in_progress",
    phase: "running",
    terminal: false,
    waitingForInput: false,
  });
  assert.deepEqual(
    evaluateAnswerSnapshotForCommit({ turn: termTurn, snapshot: regressedSnap }),
    {
      acceptSnapshot: false,
      shouldUpdateTurn: false,
      shouldBumpSnapshotRevision: false,
      shouldSyncSubmissions: false,
      shouldConsiderResumeStream: false,
      reason: "stale_sequence",
    }
  );
});

test("F2 answer snapshot [45]: static source inspection confirms commitOutcome() gates snapshot mutations", () => {
  // Static caller verification only — does NOT execute submitAnswer() React hook.
  const hookSrc = fs.readFileSync(path.resolve(process.cwd(), "src/hooks/useAgentChat.ts"), "utf8");
  const start = hookSrc.indexOf("const commitOutcome =");
  const end = hookSrc.indexOf("try {", start);
  assert.ok(start !== -1 && end > start, "commitOutcome() block must exist in useAgentChat.ts");
  const body = hookSrc.slice(start, end);

  const arbIdx = body.indexOf("evaluateAnswerSnapshotForCommit(");
  const applyIdx = body.indexOf("applyAnswerHttpOutcome(");
  assert.ok(arbIdx !== -1 && applyIdx !== -1 && arbIdx < applyIdx, "Snapshot arbitration must precede applyAnswerHttpOutcome()");
  assert.match(body, /candidateSnap && !snapArbitration\.acceptSnapshot/);
  assert.match(body, /outcome:\s*effectiveOutcome/);
  assert.match(body, /if\s*\(\s*snapArbitration\.acceptSnapshot &&[\s\S]*?foundBeforeOutcome &&[\s\S]*?result\.updateTurnSnapshot\s*\)/);
  assert.match(body, /if\s*\(snapArbitration\.shouldBumpSnapshotRevision\)\s*\{\s*bumpSnapshotRevision\(responseId\);/);
  assert.match(body, /if\s*\(snapArbitration\.shouldUpdateTurn\)\s*\{\s*updateTurn\(/);
  assert.match(body, /if\s*\(snapArbitration\.shouldSyncSubmissions\)\s*\{\s*syncSubmissionsWithSnapshot\(responseId, snap\);/);
  assert.match(body, /if\s*\(resume && snapArbitration\.shouldConsiderResumeStream\)\s*\{[\s\S]*?canOpenStreamForTurn\([\s\S]*?openStream\(responseId\);/);
  assert.match(body, /\}\s*else\s*\{\s*setSubmissionEntry\(result\.nextEntry\);/);

  // Confirm underlying evaluateSnapshotUpdate() call inside threadStorage.ts still uses source: "sse".
  const storageSrc = fs.readFileSync(path.resolve(process.cwd(), "src/lib/threadStorage.ts"), "utf8");
  const helperStart = storageSrc.indexOf("export function evaluateAnswerSnapshotForCommit(");
  const helperBody = storageSrc.slice(helperStart, helperStart + 1200);
  assert.match(helperBody, /source:\s*"sse"/);
});

// -----------------------------------------------------------------------------
// G. Feature 2 — Best-Effort Cross-Tab Read-Merge-Write ([46]–[52])
//    Note: Helper-level tests + static caller source inspection only; does
//    NOT execute useAgentChat.ts or provide atomic cross-tab locking.
// -----------------------------------------------------------------------------

function makePersistedTurnMeta(overrides: Partial<{
  responseId: string;
  conversationId: string;
  createdAt: number;
  mode: "mock" | "live";
  status: "queued" | "in_progress" | "completed" | "incomplete" | "failed" | "cancelled";
  phase: "queued" | "running" | "waiting_for_input" | "cancelling" | "finished";
  sequenceNumber: number;
  terminal: boolean;
  waitingForInput: boolean;
  hasPendingSubmission: boolean;
}> = {}) {
  return {
    responseId: "resp_m_1",
    conversationId: "conv_m_1",
    createdAt: 1_000,
    mode: "mock" as const,
    status: "completed" as const,
    phase: "finished" as const,
    sequenceNumber: 4,
    terminal: true,
    waitingForInput: false,
    hasPendingSubmission: false,
    ...overrides,
  };
}

test("F2 read-merge-write [46]: stale tab preserves another tab's thread (non-null and null activeLocalThreadId) without mutating caller input", () => {
  const storedTabB = {
    schemaVersion: 1 as const,
    activeLocalThreadId: "lt_tabB",
    threads: [
      {
        localThreadId: "lt_tabB",
        conversationId: "conv_tabB",
        title: "Thread · tabB",
        createdAt: 1_000,
        updatedAt: 2_000,
        turns: [
          makePersistedTurnMeta({
            responseId: "resp_tabB",
            conversationId: "conv_tabB",
            createdAt: 1_000,
          }),
        ],
      },
    ],
  };

  // Case A: caller has non-null activeLocalThreadId = "lt_tabA"
  const storeA = createMemoryStorage({
    [THREAD_STORAGE_KEY]: JSON.stringify(storedTabB),
  });
  const callerPayloadA = {
    schemaVersion: 1 as const,
    activeLocalThreadId: "lt_tabA",
    threads: [
      {
        localThreadId: "lt_tabA",
        conversationId: "conv_tabA",
        title: "Thread · tabA",
        createdAt: 1_500,
        updatedAt: 2_500,
        turns: [
          makePersistedTurnMeta({
            responseId: "resp_tabA",
            conversationId: "conv_tabA",
            createdAt: 1_500,
          }),
        ],
      },
    ],
  };
  const callerSnapshotA = JSON.stringify(callerPayloadA);
  const resA = savePersistedThreads(storeA, callerPayloadA);
  assert.equal(resA.ok, true);
  assert.equal(resA.unsupportedSchemaVersion, false);
  // Caller input payload must remain unmutated.
  assert.equal(JSON.stringify(callerPayloadA), callerSnapshotA);
  const rawA = storeA.getItem(THREAD_STORAGE_KEY)!;
  const loadedA = parsePersistedThreads(rawA);
  assert.equal(loadedA.ok, true);
  if (loadedA.ok) {
    assert.equal(loadedA.data.activeLocalThreadId, "lt_tabA");
    assert.deepEqual(
      loadedA.data.threads.map((t) => t.localThreadId).sort(),
      ["lt_tabA", "lt_tabB"]
    );
  }
  for (const forbidden of ["userPrompt", "snapshot", "outputText", "artifacts", "idempotencyKey", "submittedPayload", "data:image"]) {
    assert.ok(!rawA.includes(forbidden), `Merged JSON must omit ${forbidden}`);
  }

  // Case B: caller has activeLocalThreadId = null (active unsaved draft)
  const storeNull = createMemoryStorage({
    [THREAD_STORAGE_KEY]: JSON.stringify(storedTabB),
  });
  const callerNull = {
    schemaVersion: 1 as const,
    activeLocalThreadId: null,
    threads: [
      {
        localThreadId: "lt_tabA",
        conversationId: "conv_tabA",
        title: "Thread · tabA",
        createdAt: 1_500,
        updatedAt: 2_500,
        turns: [
          makePersistedTurnMeta({
            responseId: "resp_tabA",
            conversationId: "conv_tabA",
            createdAt: 1_500,
          }),
        ],
      },
    ],
  };
  const resNull = savePersistedThreads(storeNull, callerNull);
  assert.equal(resNull.ok, true);
  const loadedNull = parsePersistedThreads(storeNull.getItem(THREAD_STORAGE_KEY));
  assert.equal(loadedNull.ok, true);
  if (loadedNull.ok) {
    assert.equal(loadedNull.data.activeLocalThreadId, null);
    assert.deepEqual(
      loadedNull.data.threads.map((t) => t.localThreadId).sort(),
      ["lt_tabA", "lt_tabB"]
    );
  }
});

test("F2 read-merge-write [47]: post-merge caps enforce 10 threads & 30 turns/thread with accurate drop accounting", () => {
  // 1. Two 10-thread payloads -> merged union is 20 -> capped to 10 before first setItem();
  //    caller's active oldest thread is protected and active turns inside dropped threads are reported.
  const stored10 = {
    schemaVersion: 1 as const,
    activeLocalThreadId: "lt_s_0",
    threads: Array.from({ length: MAX_PERSISTED_THREADS }, (_, i) => ({
      localThreadId: `lt_s_${i}`,
      conversationId: `conv_s_${i}`,
      title: `Stored ${i}`,
      createdAt: 100 + i,
      updatedAt: 100 + i,
      turns: [
        makePersistedTurnMeta({
          responseId: `rs_${i}`,
          conversationId: `conv_s_${i}`,
          createdAt: 100 + i,
          terminal: i !== 0, // oldest stored thread carries an active turn
          status: i === 0 ? "in_progress" : "completed",
          phase: i === 0 ? "running" : "finished",
        }),
      ],
    })),
  };
  const caller10 = {
    schemaVersion: 1 as const,
    activeLocalThreadId: "lt_c_0",
    threads: Array.from({ length: MAX_PERSISTED_THREADS }, (_, i) => ({
      localThreadId: `lt_c_${i}`,
      conversationId: `conv_c_${i}`,
      title: `Caller ${i}`,
      createdAt: 200 + i,
      updatedAt: 200 + i,
      turns: [
        makePersistedTurnMeta({
          responseId: `rc_${i}`,
          conversationId: `conv_c_${i}`,
          createdAt: 200 + i,
        }),
      ],
    })),
  };
  const storeThreads = createMemoryStorage({
    [THREAD_STORAGE_KEY]: JSON.stringify(stored10),
  });
  const resThreads = savePersistedThreads(storeThreads, caller10);
  assert.equal(resThreads.ok, true);
  assert.equal(storeThreads.setCalls, 1);
  assert.equal(resThreads.persistedPayload?.threads.length, MAX_PERSISTED_THREADS);
  assert.equal(resThreads.persistedPayload?.activeLocalThreadId, "lt_c_0");
  assert.ok(resThreads.persistedPayload?.threads.some((t) => t.localThreadId === "lt_c_0"));
  assert.equal(resThreads.mergedDroppedThreadIds.length, 10);
  assert.deepEqual(resThreads.mergedDroppedThreadActiveTurnIds, ["rs_0"]);

  // 2. Shared thread exceeding MAX_PERSISTED_TURNS_PER_THREAD (30) after merge:
  //    20 active caller turns + 15 active stored turns = 35 -> capped to 30, 5 active drops reported.
  const storedTurns = {
    schemaVersion: 1 as const,
    activeLocalThreadId: "lt_shared",
    threads: [
      {
        localThreadId: "lt_shared",
        conversationId: "conv_shared",
        title: "Shared",
        createdAt: 1,
        updatedAt: 500,
        turns: Array.from({ length: 15 }, (_, i) =>
          makePersistedTurnMeta({
            responseId: `ts_${i}`,
            conversationId: "conv_shared",
            createdAt: 10 + i,
            terminal: false,
            status: "in_progress",
            phase: "running",
          })
        ),
      },
    ],
  };
  const callerTurns = {
    schemaVersion: 1 as const,
    activeLocalThreadId: "lt_shared",
    threads: [
      {
        localThreadId: "lt_shared",
        conversationId: "conv_shared",
        title: "Shared",
        createdAt: 1,
        updatedAt: 400,
        turns: Array.from({ length: 20 }, (_, i) =>
          makePersistedTurnMeta({
            responseId: `tc_${i}`,
            conversationId: "conv_shared",
            createdAt: 100 + i,
            terminal: false,
            status: "in_progress",
            phase: "running",
          })
        ),
      },
    ],
  };
  const storeTurnCap = createMemoryStorage({
    [THREAD_STORAGE_KEY]: JSON.stringify(storedTurns),
  });
  const resTurnCap = savePersistedThreads(storeTurnCap, callerTurns);
  assert.equal(resTurnCap.ok, true);
  assert.equal(resTurnCap.persistedPayload?.threads[0].turns.length, MAX_PERSISTED_TURNS_PER_THREAD);
  assert.equal(resTurnCap.mergedDroppedActiveTurnIds.length, 5);
  assert.deepEqual(resTurnCap.mergedDroppedActiveTurnIds, ["ts_0", "ts_1", "ts_2", "ts_3", "ts_4"]);

  const warn = buildPruningWarning({
    droppedActiveTurnIds: resTurnCap.mergedDroppedActiveTurnIds,
    droppedThreadActiveTurnIds: resTurnCap.mergedDroppedThreadActiveTurnIds,
    droppedThreadIds: resTurnCap.mergedDroppedThreadIds,
  });
  assert.equal(warn?.kind, "active_pruned");
  assert.match(warn?.message ?? "", /5 active or paused turn/);

  // Verify direct mergePersistedPayloads() leaves both inputs unmutated.
  const snapBefore = JSON.stringify({ storedTurns, callerTurns });
  mergePersistedPayloads({ callerPayload: callerTurns, storedPayload: storedTurns });
  assert.equal(JSON.stringify({ storedTurns, callerTurns }), snapBefore);
});

test("F2 read-merge-write [48]: buildPersistedPayload() preserves live snapshot; savePersistedThreads() keeps higher stored metadata", () => {
  // 1. Live snapshot non-mutation in buildPersistedPayload()
  const liveSnap = makeSnapshot({
    id: "resp_live_5",
    conversationId: "conv_live",
    sequenceNumber: 5,
    status: "in_progress",
    phase: "running",
    terminal: false,
    waitingForInput: false,
    outputText: "live-original-5",
  });
  const liveThread: LocalThread = {
    localThreadId: "lt_live",
    conversationId: "conv_live",
    title: "Thread · live",
    createdAt: 100,
    updatedAt: 200,
    turns: [
      makeTurn({
        responseId: "resp_live_5",
        conversationId: "conv_live",
        snapshot: liveSnap,
        lastKnownSequenceNumber: 8,
        lastKnownTerminal: true,
        lastKnownStatus: "completed",
        lastKnownPhase: "finished",
        lastKnownWaitingForInput: false,
      }),
    ],
  };
  const built = buildPersistedPayload([liveThread], "lt_live");
  assert.equal(liveSnap.sequenceNumber, 5);
  assert.equal(liveSnap.terminal, false);
  assert.equal(liveSnap.outputText, "live-original-5");
  const emittedTurn = built.payload.threads[0].turns[0];
  assert.equal(emittedTurn.sequenceNumber, 8);
  assert.equal(emittedTurn.terminal, true);
  assert.equal("snapshot" in (emittedTurn as unknown as Record<string, unknown>), false);

  // 2. Monotonic metadata merge in savePersistedThreads()
  const storedHigh = {
    schemaVersion: 1 as const,
    activeLocalThreadId: "lt_shared_m",
    threads: [
      {
        localThreadId: "lt_shared_m",
        conversationId: "conv_shared_m",
        title: "Thread · m",
        createdAt: 100,
        updatedAt: 900,
        turns: [
          makePersistedTurnMeta({
            responseId: "resp_m",
            conversationId: "conv_shared_m",
            sequenceNumber: 8,
            status: "completed",
            phase: "finished",
            terminal: true,
            waitingForInput: false,
          }),
        ],
      },
    ],
  };
  const staleCaller = {
    schemaVersion: 1 as const,
    activeLocalThreadId: "lt_shared_m",
    threads: [
      {
        localThreadId: "lt_shared_m",
        conversationId: "conv_shared_m",
        title: "Thread · m",
        createdAt: 100,
        updatedAt: 500,
        turns: [
          makePersistedTurnMeta({
            responseId: "resp_m",
            conversationId: "conv_shared_m",
            sequenceNumber: 5,
            status: "in_progress",
            phase: "waiting_for_input",
            terminal: false,
            waitingForInput: true,
          }),
        ],
      },
    ],
  };
  const staleBefore = JSON.stringify(staleCaller);
  const storeMono = createMemoryStorage({
    [THREAD_STORAGE_KEY]: JSON.stringify(storedHigh),
  });
  const resMono = savePersistedThreads(storeMono, staleCaller);
  assert.equal(resMono.ok, true);
  assert.equal(JSON.stringify(staleCaller), staleBefore);
  const persistedTurn = resMono.persistedPayload!.threads[0].turns[0];
  assert.equal(persistedTurn.sequenceNumber, 8);
  assert.equal(persistedTurn.terminal, true);
  assert.equal(persistedTurn.waitingForInput, false);
  assert.equal(persistedTurn.status, "completed");
  assert.equal(persistedTurn.phase, "finished");
});

test("F2 read-merge-write [49]: getItem error, corrupt JSON, unsupported future schema v2, and warning precedence", () => {
  const samplePayload = {
    schemaVersion: 1 as const,
    activeLocalThreadId: "lt_ok",
    threads: [
      {
        localThreadId: "lt_ok",
        conversationId: "conv_ok",
        title: "Thread · ok",
        createdAt: 10,
        updatedAt: 20,
        turns: [makePersistedTurnMeta({ responseId: "r_ok", conversationId: "conv_ok" })],
      },
    ],
  };
  const sampleBefore = JSON.stringify(samplePayload);

  // 1. Throwing getItem() (SecurityError) -> safe storageUnavailable: true, never calls setItem().
  const secStore = createMemoryStorage();
  secStore.failGet = Object.assign(new Error("denied"), { name: "SecurityError" });
  const secRes = savePersistedThreads(secStore, samplePayload);
  assert.equal(secRes.ok, false);
  assert.equal(secRes.storageUnavailable, true);
  assert.equal(secRes.unsupportedSchemaVersion, false);
  assert.equal(secStore.setCalls, 0);
  assert.equal(JSON.stringify(samplePayload), sampleBefore);

  // 2. Corrupt JSON and invalid schema-v1 blobs are skipped; caller payload persists cleanly.
  for (const badRaw of [
    "{corrupt",
    "[]",
    '"just-a-string"',
    '{"schemaVersion":0,"activeLocalThreadId":null,"threads":[]}',
    '{"schemaVersion":"2","activeLocalThreadId":null,"threads":[]}',
  ]) {
    const badStore = createMemoryStorage({ [THREAD_STORAGE_KEY]: badRaw });
    const badRes = savePersistedThreads(badStore, samplePayload);
    assert.equal(badRes.ok, true, `Should persist over invalid blob: ${badRaw}`);
    assert.equal(badRes.unsupportedSchemaVersion, false);
    assert.equal(badStore.setCalls, 1);
    const parsed = parsePersistedThreads(badStore.getItem(THREAD_STORAGE_KEY));
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      assert.equal(parsed.data.threads[0].localThreadId, "lt_ok");
    }
  }

  // 3. Plain non-array JSON object with future schemaVersion: 2 -> NEVER overwritten on load or save.
  const futureRaw = JSON.stringify({
    schemaVersion: 2,
    futureField: "keep-me",
    threads: [],
  });
  const futureStore = createMemoryStorage({ [THREAD_STORAGE_KEY]: futureRaw });
  const loadedFuture = loadPersistedThreads(futureStore);
  assert.equal(loadedFuture.parseError !== null, true);
  assert.equal(futureStore.setCalls, 0);
  assert.equal(futureStore.removeCalls, 0);
  assert.equal(futureStore.getItem(THREAD_STORAGE_KEY), futureRaw);
  assert.equal(parsePersistedThreads(futureRaw).ok, false);

  const savedFuture = savePersistedThreads(futureStore, samplePayload);
  assert.equal(savedFuture.ok, false);
  assert.equal(savedFuture.storageUnavailable, false);
  assert.equal(savedFuture.unsupportedSchemaVersion, true);
  assert.equal(savedFuture.storedVersion, 2);
  assert.equal(futureStore.setCalls, 0);
  assert.equal(futureStore.getItem(THREAD_STORAGE_KEY), futureRaw);

  // 4. selectStorageWarning() explicit precedence:
  //    clear_failed > unsupported_schema_version > storage_unavailable > active_pruned > history_pruned
  const wClear = buildClearFailedWarning();
  const wFuture = buildUnsupportedSchemaWarning(2);
  const wUnavail = buildStorageUnavailableWarning("Unavailable");
  const wActive = buildPruningWarning({
    droppedActiveTurnIds: ["a1"],
    droppedThreadActiveTurnIds: [],
    droppedThreadIds: [],
  })!;
  const wHist = buildPruningWarning({
    droppedActiveTurnIds: [],
    droppedThreadActiveTurnIds: [],
    droppedThreadIds: ["t1"],
  })!;

  assert.equal(wFuture.kind, "unsupported_schema_version");
  assert.equal(wFuture.severity, 3);
  assert.match(wFuture.message, /v2/);
  assert.equal(selectStorageWarning({ current: wClear, next: wFuture }), wClear);
  assert.equal(selectStorageWarning({ current: wFuture, next: wClear }), wClear);
  assert.equal(selectStorageWarning({ current: wFuture, next: wUnavail }), wFuture);
  assert.equal(selectStorageWarning({ current: wUnavail, next: wFuture }), wFuture);
  assert.equal(selectStorageWarning({ current: wFuture, next: wActive }), wFuture);
  assert.equal(selectStorageWarning({ current: wFuture, next: wHist }), wFuture);
  assert.equal(
    selectStorageWarning({ current: wFuture, next: null, clearCurrentIfResolved: true }),
    null
  );
  assert.equal(
    selectStorageWarning({ current: wFuture, next: wHist, clearCurrentIfResolved: true }),
    wHist
  );
});

test("F2 read-merge-write [50]: quota retry reuses merged capped payload (getItem once, setItem twice)", () => {
  const quotaErr = Object.assign(new Error("quota"), { name: "QuotaExceededError" });
  const storedRaw = JSON.stringify({
    schemaVersion: 1,
    activeLocalThreadId: "lt_old",
    threads: [
      {
        localThreadId: "lt_old",
        conversationId: "conv_old",
        title: "Old",
        createdAt: 1,
        updatedAt: 1,
        turns: [
          makePersistedTurnMeta({
            responseId: "r_old_active",
            conversationId: "conv_old",
            createdAt: 1,
            terminal: false,
            status: "in_progress",
            phase: "running",
          }),
        ],
      },
    ],
  });
  let getCalls = 0;
  let setCalls = 0;
  let storedValue: string | null = storedRaw;
  const failQueue: Array<Error | null> = [quotaErr, null];
  const countingStore: StorageLike = {
    getItem() {
      getCalls += 1;
      return storedValue;
    },
    setItem(_k, v) {
      setCalls += 1;
      const err = failQueue.shift();
      if (err) throw err;
      storedValue = v;
    },
    removeItem() {
      storedValue = null;
    },
  };
  const caller = {
    schemaVersion: 1 as const,
    activeLocalThreadId: "lt_new",
    threads: [
      {
        localThreadId: "lt_new",
        conversationId: "conv_new",
        title: "New",
        createdAt: 2,
        updatedAt: 2,
        turns: [makePersistedTurnMeta({ responseId: "r_new", conversationId: "conv_new", createdAt: 2 })],
      },
    ],
  };
  const res = savePersistedThreads(countingStore, caller);
  assert.equal(res.ok, true);
  assert.equal(res.quotaFallbackUsed, true);
  assert.equal(getCalls, 1, "Must NOT reread storage on quota retry");
  assert.equal(setCalls, 2, "Must attempt initial write + single pruned retry");
  assert.deepEqual(res.quotaDroppedThreadIds, ["lt_old"]);
  assert.deepEqual(res.quotaDroppedThreadActiveTurnIds, ["r_old_active"]);
  assert.equal(res.persistedPayload?.threads.length, 1);
  assert.equal(res.persistedPayload?.threads[0].localThreadId, "lt_new");
});

test("F2 read-merge-write [51]: clear_failed guard blocks resurrection on both save and storage event", () => {
  const unclearedRaw = JSON.stringify({
    schemaVersion: 1,
    activeLocalThreadId: "lt_uncleared",
    threads: [
      {
        localThreadId: "lt_uncleared",
        conversationId: "conv_uncleared",
        title: "Uncleared",
        createdAt: 1,
        updatedAt: 10,
        turns: [makePersistedTurnMeta({ responseId: "r_uncleared", conversationId: "conv_uncleared" })],
      },
    ],
  });

  // 1. Storage-event path: while clear_failed is active, old uncleared threads must NOT merge into memory.
  const freshDraft = createDraftThread("lt_fresh_after_clear", 100);
  const eventAfterClearFail = mergeStorageEventUpdate({
    currentThreads: [freshDraft],
    currentActiveLocalThreadId: "lt_fresh_after_clear",
    rawNewValue: unclearedRaw,
    clearFailedActive: true,
  });
  assert.deepEqual(eventAfterClearFail.changedResponseIds, []);
  assert.equal(eventAfterClearFail.threads.length, 1);
  assert.equal(eventAfterClearFail.threads[0].localThreadId, "lt_fresh_after_clear");

  // 2. Write path: saving under clear_failed skips merging uncleared stored threads back in.
  const store = createMemoryStorage({ [THREAD_STORAGE_KEY]: unclearedRaw });
  const postClearBuilt = buildPersistedPayload(
    eventAfterClearFail.threads,
    "lt_fresh_after_clear"
  );
  const saveRes = savePersistedThreads(store, postClearBuilt.payload, {
    clearFailedActive: true,
  });
  assert.equal(saveRes.ok, true);
  assert.deepEqual(saveRes.persistedPayload?.threads, []);
  const reloaded = parsePersistedThreads(store.getItem(THREAD_STORAGE_KEY));
  assert.equal(reloaded.ok, true);
  if (reloaded.ok) {
    assert.deepEqual(reloaded.data.threads, []);
  }
  // Warning policy: clear_failed remains sticky until removeItem() succeeds (clearCurrentIfResolved: false).
  assert.equal(
    selectStorageWarning({
      current: buildClearFailedWarning(),
      next: null,
      clearCurrentIfResolved: false,
    })?.kind,
    "clear_failed"
  );
});

test("F2 read-merge-write [52]: static source inspection confirms persistThreads(), storage listener, and loadPersistedThreads()", () => {
  // Static caller verification only — does NOT execute useAgentChat.ts or prove atomic cross-tab writes.
  const hookSrc = fs.readFileSync(path.resolve(process.cwd(), "src/hooks/useAgentChat.ts"), "utf8");
  const storageSrc = fs.readFileSync(path.resolve(process.cwd(), "src/lib/threadStorage.ts"), "utf8");

  // persistThreads()
  const pStart = hookSrc.indexOf("const persistThreads =");
  const pEnd = hookSrc.indexOf("const commitThreads =", pStart);
  assert.ok(pStart !== -1 && pEnd > pStart);
  const pBody = hookSrc.slice(pStart, pEnd);
  assert.match(pBody, /storageWarningStateRef\.current\?\.kind === "clear_failed"/);
  assert.match(pBody, /savePersistedThreads\(storage, payload,\s*\{\s*clearFailedActive,?\s*\}\)/);
  assert.match(pBody, /if\s*\(saved\.unsupportedSchemaVersion\)\s*\{[\s\S]*?buildUnsupportedSchemaWarning\(/);
  assert.match(pBody, /\.\.\.saved\.mergedDroppedActiveTurnIds/);
  assert.match(pBody, /\.\.\.saved\.mergedDroppedThreadActiveTurnIds/);
  assert.match(pBody, /\.\.\.saved\.mergedDroppedThreadIds/);
  assert.match(pBody, /\.\.\.saved\.quotaDroppedActiveTurnIds/);
  assert.match(pBody, /if\s*\(clearFailedActive\)\s*\{\s*applyStorageWarning\(pruneWarning, false\);/);

  // storage-event listener reads live ref-backed clear_failed guard & keeps persist: false
  const sStart = hookSrc.indexOf("const onStorage =");
  const sEnd = hookSrc.indexOf('window.addEventListener("storage", onStorage);', sStart);
  assert.ok(sStart !== -1 && sEnd > sStart);
  const sBody = hookSrc.slice(sStart, sEnd);
  assert.match(sBody, /storageWarningStateRef\.current\?\.kind === "clear_failed"/);
  assert.match(sBody, /clearFailedActive,/);
  assert.match(sBody, /commitThreads\(merged\.threads,\s*\{\s*persist:\s*false\s*\}\)/);

  // loadPersistedThreads() never overwrites or removes future-schema blobs
  const lStart = storageSrc.indexOf("export function loadPersistedThreads(");
  const lEnd = storageSrc.indexOf("function pruneOnceForQuota(", lStart);
  assert.ok(lStart !== -1 && lEnd > lStart);
  const lBody = storageSrc.slice(lStart, lEnd);
  assert.ok(!lBody.includes("setItem("));
  assert.ok(!lBody.includes("removeItem("));
});

// -----------------------------------------------------------------------------
// H. Feature 2 — Unbound Draft Identity & Binding During Merge ([53]–[57])
//    Uses production helpers directly; notes schema-v1 constraint at
//    parsePersistedThreads() (src/lib/threadStorage.ts:539-541), which requires
//    isValidOpaqueId(item.conversationId) and rejects null.
// -----------------------------------------------------------------------------

test("F2 draft merge [53]: distinct unbound drafts stay separate (with and without turns) and inputs stay unmutated", () => {
  const callerDraftEmpty = {
    schemaVersion: 1 as const,
    activeLocalThreadId: "lt_draft_a",
    threads: [
      {
        localThreadId: "lt_draft_a",
        conversationId: null as unknown as string,
        title: "Draft A",
        createdAt: 100,
        updatedAt: 110,
        turns: [],
      },
    ],
  };
  const storedDraftEmpty = {
    schemaVersion: 1 as const,
    activeLocalThreadId: "lt_draft_b",
    threads: [
      {
        localThreadId: "lt_draft_b",
        conversationId: null as unknown as string,
        title: "Draft B",
        createdAt: 200,
        updatedAt: 210,
        turns: [],
      },
    ],
  };
  const emptyBefore = JSON.stringify({ callerDraftEmpty, storedDraftEmpty });
  const mergedEmpty = mergePersistedPayloads({
    callerPayload: callerDraftEmpty,
    storedPayload: storedDraftEmpty,
  });
  assert.equal(mergedEmpty.payload.threads.length, 2);
  assert.deepEqual(
    mergedEmpty.payload.threads.map((t) => t.localThreadId).sort(),
    ["lt_draft_a", "lt_draft_b"]
  );
  assert.equal(mergedEmpty.payload.activeLocalThreadId, "lt_draft_a");
  assert.equal(JSON.stringify({ callerDraftEmpty, storedDraftEmpty }), emptyBefore);

  // Also cover distinct unbound drafts carrying turns (runtime-cast null conversationId).
  // Note: parsePersistedThreads() (src/lib/threadStorage.ts:539-541) rejects null
  // conversationId under schema v1, so raw JSON round-trip assertions verify retention.
  const callerDraftTurns = {
    schemaVersion: 1 as const,
    activeLocalThreadId: "lt_draft_ta",
    threads: [
      {
        localThreadId: "lt_draft_ta",
        conversationId: null as unknown as string,
        title: "Draft Turns A",
        createdAt: 100,
        updatedAt: 120,
        turns: [
          makePersistedTurnMeta({
            responseId: "r_draft_a",
            conversationId: null as unknown as string,
            createdAt: 100,
          }),
        ],
      },
    ],
  };
  const storedDraftTurns = {
    schemaVersion: 1 as const,
    activeLocalThreadId: "lt_draft_tb",
    threads: [
      {
        localThreadId: "lt_draft_tb",
        conversationId: null as unknown as string,
        title: "Draft Turns B",
        createdAt: 200,
        updatedAt: 220,
        turns: [
          makePersistedTurnMeta({
            responseId: "r_draft_b",
            conversationId: null as unknown as string,
            createdAt: 200,
          }),
        ],
      },
    ],
  };
  const turnsBefore = JSON.stringify({ callerDraftTurns, storedDraftTurns });
  const mergedTurns = mergePersistedPayloads({
    callerPayload: callerDraftTurns,
    storedPayload: storedDraftTurns,
  });
  assert.equal(mergedTurns.payload.threads.length, 2);
  const ta = mergedTurns.payload.threads.find((t) => t.localThreadId === "lt_draft_ta")!;
  const tb = mergedTurns.payload.threads.find((t) => t.localThreadId === "lt_draft_tb")!;
  assert.deepEqual(ta.turns.map((t) => t.responseId), ["r_draft_a"]);
  assert.deepEqual(tb.turns.map((t) => t.responseId), ["r_draft_b"]);
  assert.equal(JSON.stringify({ callerDraftTurns, storedDraftTurns }), turnsBefore);

  // savePersistedThreads() skips merging invalid stored schema-v1 blobs (null conversationId),
  // and parsePersistedThreads() rejects them explicitly per src/lib/threadStorage.ts:539-541.
  assert.equal(parsePersistedThreads(JSON.stringify(storedDraftTurns)).ok, false);
  const saveStore = createMemoryStorage();
  const saveBoth = savePersistedThreads(saveStore, {
    schemaVersion: 1,
    activeLocalThreadId: "lt_draft_ta",
    threads: [...callerDraftTurns.threads, ...storedDraftTurns.threads],
  });
  assert.equal(saveBoth.ok, true);
  const rawSaved = JSON.parse(saveStore.getItem(THREAD_STORAGE_KEY)!) as {
    threads: Array<{ localThreadId: string; turns: Array<{ responseId: string }> }>;
  };
  assert.equal(rawSaved.threads.length, 2);
  assert.deepEqual(
    rawSaved.threads.map((t) => [t.localThreadId, t.turns.map((x) => x.responseId)]),
    [
      ["lt_draft_ta", ["r_draft_a"]],
      ["lt_draft_tb", ["r_draft_b"]],
    ]
  );
  assert.equal(parsePersistedThreads(saveStore.getItem(THREAD_STORAGE_KEY)).ok, false);
});

test("F2 draft merge [54]: same localThreadId unbound caller + bound stored preserves binding and stored metadata", () => {
  const boundStored = {
    schemaVersion: 1 as const,
    activeLocalThreadId: "lt_same",
    threads: [
      {
        localThreadId: "lt_same",
        conversationId: "conv_bound_1",
        title: "Thread · bound_1",
        createdAt: 100,
        updatedAt: 500,
        turns: [
          makePersistedTurnMeta({
            responseId: "r_bound_1",
            conversationId: "conv_bound_1",
            createdAt: 150,
            sequenceNumber: 6,
            status: "completed",
            phase: "finished",
            terminal: true,
          }),
        ],
      },
    ],
  };
  const unboundCaller = {
    schemaVersion: 1 as const,
    activeLocalThreadId: "lt_same",
    threads: [
      {
        localThreadId: "lt_same",
        conversationId: null as unknown as string,
        title: "New thread",
        createdAt: 200,
        updatedAt: 300,
        turns: [],
      },
    ],
  };
  const before = JSON.stringify({ boundStored, unboundCaller });
  const store = createMemoryStorage({
    [THREAD_STORAGE_KEY]: JSON.stringify(boundStored),
  });
  const saved = savePersistedThreads(store, unboundCaller);
  assert.equal(saved.ok, true);
  assert.equal(JSON.stringify({ boundStored, unboundCaller }), before);

  const parsed = parsePersistedThreads(store.getItem(THREAD_STORAGE_KEY));
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.equal(parsed.data.threads.length, 1);
    const th = parsed.data.threads[0];
    assert.equal(th.localThreadId, "lt_same");
    assert.equal(th.conversationId, "conv_bound_1");
    assert.equal(th.title, "Thread · bound_1");
    assert.equal(th.createdAt, 100);
    assert.equal(th.updatedAt, 500);
    assert.equal(th.turns.length, 1);
    assert.equal(th.turns[0].responseId, "r_bound_1");
    assert.equal(th.turns[0].sequenceNumber, 6);
    assert.equal(th.turns[0].terminal, true);
  }
});

test("F2 draft merge [55]: reverse order (bound caller + unbound stored) never downgrades to unbound", () => {
  const boundCaller = {
    schemaVersion: 1 as const,
    activeLocalThreadId: "lt_same_rev",
    threads: [
      {
        localThreadId: "lt_same_rev",
        conversationId: "conv_bound_rev",
        title: "Thread · bound_rv",
        createdAt: 100,
        updatedAt: 500,
        turns: [
          makePersistedTurnMeta({
            responseId: "r_bound_rev",
            conversationId: "conv_bound_rev",
            sequenceNumber: 4,
            status: "completed",
            phase: "finished",
            terminal: true,
          }),
        ],
      },
    ],
  };
  const unboundStored = {
    schemaVersion: 1 as const,
    activeLocalThreadId: "lt_same_rev",
    threads: [
      {
        localThreadId: "lt_same_rev",
        conversationId: null as unknown as string,
        title: "New thread",
        createdAt: 50,
        updatedAt: 600,
        turns: [
          makePersistedTurnMeta({
            responseId: "r_incompat",
            conversationId: null as unknown as string,
            sequenceNumber: 9,
          }),
        ],
      },
    ],
  };
  const before = JSON.stringify({ boundCaller, unboundStored });
  const merged = mergePersistedPayloads({
    callerPayload: boundCaller,
    storedPayload: unboundStored,
  });
  assert.equal(JSON.stringify({ boundCaller, unboundStored }), before);
  assert.equal(merged.payload.threads.length, 1);
  const th = merged.payload.threads[0];
  assert.equal(th.conversationId, "conv_bound_rev");
  assert.equal(th.title, "Thread · bound_rv");
  assert.deepEqual(th.turns.map((t) => t.responseId), ["r_bound_rev"]);
  assert.equal(parsePersistedThreads(JSON.stringify(merged.payload)).ok, true);
});

test("F2 draft merge [56]: different localThreadId values with same non-null conversationId still deduplicate", () => {
  const caller = {
    schemaVersion: 1 as const,
    activeLocalThreadId: "lt_alias_caller",
    threads: [
      {
        localThreadId: "lt_alias_caller",
        conversationId: "conv_shared_dedupe",
        title: "Thread · dedupe",
        createdAt: 100,
        updatedAt: 200,
        turns: [
          makePersistedTurnMeta({
            responseId: "r_dedupe_1",
            conversationId: "conv_shared_dedupe",
            sequenceNumber: 3,
            terminal: false,
            status: "in_progress",
            phase: "running",
          }),
        ],
      },
    ],
  };
  const stored = {
    schemaVersion: 1 as const,
    activeLocalThreadId: "lt_alias_stored",
    threads: [
      {
        localThreadId: "lt_alias_stored",
        conversationId: "conv_shared_dedupe",
        title: "Thread · dedupe_s",
        createdAt: 90,
        updatedAt: 400,
        turns: [
          makePersistedTurnMeta({
            responseId: "r_dedupe_1",
            conversationId: "conv_shared_dedupe",
            sequenceNumber: 5,
            terminal: true,
            status: "completed",
            phase: "finished",
          }),
          makePersistedTurnMeta({
            responseId: "r_dedupe_2",
            conversationId: "conv_shared_dedupe",
            sequenceNumber: 2,
          }),
        ],
      },
    ],
  };
  const before = JSON.stringify({ caller, stored });
  const merged = mergePersistedPayloads({ callerPayload: caller, storedPayload: stored });
  assert.equal(JSON.stringify({ caller, stored }), before);
  assert.equal(merged.payload.threads.length, 1);
  const th = merged.payload.threads[0];
  assert.equal(th.localThreadId, "lt_alias_caller");
  assert.equal(th.conversationId, "conv_shared_dedupe");
  assert.equal(merged.payload.activeLocalThreadId, "lt_alias_caller");
  assert.equal(th.turns.length, 2);
  assert.equal(th.turns.find((t) => t.responseId === "r_dedupe_1")?.sequenceNumber, 5);
  assert.equal(th.turns.find((t) => t.responseId === "r_dedupe_1")?.terminal, true);
  assert.equal(parsePersistedThreads(JSON.stringify(merged.payload)).ok, true);
});

test("F2 draft merge [57]: mergeStorageEventUpdate() keeps null-safe conversationId matching", () => {
  const localUnbound = createDraftThread("lt_local_unbound", 100);
  const incomingRaw = JSON.stringify({
    schemaVersion: 1,
    activeLocalThreadId: "lt_remote_bound",
    threads: [
      {
        localThreadId: "lt_remote_bound",
        conversationId: "conv_remote_only",
        title: "Thread · remote",
        createdAt: 100,
        updatedAt: 200,
        turns: [
          makePersistedTurnMeta({
            responseId: "r_remote",
            conversationId: "conv_remote_only",
          }),
        ],
      },
    ],
  });
  const res = mergeStorageEventUpdate({
    currentThreads: [localUnbound],
    currentActiveLocalThreadId: "lt_local_unbound",
    rawNewValue: incomingRaw,
  });
  assert.equal(res.parseError, null);
  assert.equal(res.threads.length, 2);
  const unboundAfter = res.threads.find((t) => t.localThreadId === "lt_local_unbound")!;
  const remoteAfter = res.threads.find((t) => t.localThreadId === "lt_remote_bound")!;
  assert.equal(unboundAfter.conversationId, null);
  assert.equal(unboundAfter.turns.length, 0);
  assert.equal(remoteAfter.conversationId, "conv_remote_only");
  assert.deepEqual(remoteAfter.turns.map((t) => t.responseId), ["r_remote"]);
});

// -----------------------------------------------------------------------------
// Feature 3 MVP Frontend Regression Tests
// -----------------------------------------------------------------------------

test("F3 [58]: safe display image URL policy (HTTPS, no creds/controls, no host allowlist, Mock-only SVG)", () => {
  assert.equal(isSafeDisplayImageUrl("https://any-host.example.test/image.png", false), true);
  assert.equal(isSafeDisplayImageUrl("http://any-host.example.test/image.png", false), false);
  assert.equal(isSafeDisplayImageUrl("https://user:pass@example.test/image.png", false), false);
  assert.equal(isSafeDisplayImageUrl("https://example.test/a\nb.png", false), false);
  assert.equal(isSafeDisplayImageUrl("javascript:alert(1)", true), false);
  assert.equal(isSafeDisplayImageUrl("blob:https://example.test/123", true), false);
  assert.equal(isSafeDisplayImageUrl("data:image/png;base64,AAAA", true), false);
  assert.equal(isSafeDisplayImageUrl("data:image/svg+xml;charset=utf-8,%3Csvg%2F%3E", false), false);
  assert.equal(isSafeDisplayImageUrl("data:image/svg+xml;charset=utf-8,%3Csvg%2F%3E", true), true);
});

test("F3 [59]: MediaCard URL policy & TurnItem no-snapshot Mock provenance edge", () => {
  const svgUrl = "data:image/svg+xml;charset=utf-8,%3Csvg%2F%3E";
  const mockSvgFile = { role: "output", url: svgUrl, mimeType: "image/svg+xml", urlExpiresAt: null };

  // With validated Mock provenance (isMock={true}), SVG renders with referrerPolicy="no-referrer".
  const okHtml = renderToStaticMarkup(
    React.createElement(MediaCard, { file: mockSvgFile, artifactId: "art_ok", isMock: true })
  );
  assert.ok(okHtml.includes("<img"));
  assert.ok(okHtml.includes('referrerPolicy="no-referrer"') || okHtml.includes('referrerpolicy="no-referrer"'));

  // Without validated Mock provenance (isMock={false}), SVG is blocked in BOTH <img> and <a>.
  const blockedHtml = renderToStaticMarkup(
    React.createElement(MediaCard, { file: mockSvgFile, artifactId: "art_blk", isMock: false })
  );
  assert.equal(blockedHtml.includes("<img"), false);
  assert.equal(blockedHtml.includes("<a "), false);
  assert.ok(blockedHtml.includes("Image blocked by URL safety policy"));

  // No-snapshot Mock edge: persisted turn.mode === "mock" may show badge,
  // MUST NOT authorize SVG rendering or pass isMock=true to MediaCard when snapshot is null.
  const noSnapTurn = makeTurn({
    responseId: "r_nosnap",
    conversationId: "conv_nosnap",
    mode: "mock",
    snapshot: null,
    restored: true,
    lastKnownStatus: "completed",
    lastKnownPhase: "finished",
    lastKnownTerminal: true,
  });
  const noSnapHtml = renderToStaticMarkup(
    React.createElement(TurnItem, {
      turn: noSnapTurn,
      currentMode: "mock",
      mockEditEnabled: true,
      submissions: {},
      isReconciling: false,
      onSubmitAnswer: async () => false,
      onReconcile: () => {},
      onReconnect: () => {},
    })
  );
  assert.ok(noSnapHtml.includes("Mock fixture"));
  assert.equal(noSnapHtml.includes("data:image/svg+xml"), false);
  assert.equal(noSnapHtml.includes("<img"), false);
});

test("F3 [60]: backward-compatible v1 persistence for optional turnKind & lineage; schemaVersion 2 still rejected", () => {
  // Legacy v1 turn WITHOUT turnKind or lineage fields remains valid.
  const legacyRaw = JSON.stringify({
    schemaVersion: 1,
    activeLocalThreadId: "lt_1",
    threads: [
      {
        localThreadId: "lt_1",
        conversationId: "conv_1",
        title: "Legacy",
        createdAt: 1000,
        updatedAt: 1000,
        turns: [
          {
            responseId: "r_legacy",
            conversationId: "conv_1",
            createdAt: 1000,
            mode: "mock",
            status: "completed",
            phase: "finished",
            sequenceNumber: 2,
            terminal: true,
            waitingForInput: false,
            hasPendingSubmission: false,
          },
        ],
      },
    ],
  });
  const legacyParsed = parsePersistedThreads(legacyRaw);
  assert.equal(legacyParsed.ok, true);
  if (legacyParsed.ok) {
    assert.equal(legacyParsed.data.threads[0].turns[0].turnKind, undefined);
    assert.equal(isEditTurn(persistedThreadToLocal(legacyParsed.data.threads[0]).turns[0]), false);
  }

  // Edit turn WITH turnKind + lineage round-trips under schemaVersion: 1.
  const editTurn: ConversationTurn = makeTurn({
    responseId: "edit_abc_1",
    conversationId: "conv_1",
    mode: "mock",
    turnKind: "edit",
    parentResponseId: "r_legacy",
    sourceArtifactId: "art_1",
    sourceFileIndex: 0,
    editModel: EDIT_MODEL_ID,
    lastKnownStatus: "completed",
    lastKnownPhase: "finished",
    lastKnownSequenceNumber: 3,
    lastKnownTerminal: true,
  });
  const thread: LocalThread = {
    localThreadId: "lt_1",
    conversationId: "conv_1",
    title: "With edit",
    createdAt: 1000,
    updatedAt: 2000,
    turns: [editTurn],
  };
  const built = buildPersistedPayload([thread], "lt_1");
  const parsed = parsePersistedThreads(JSON.stringify(built.payload));
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    const rt = parsed.data.threads[0].turns[0];
    assert.equal(rt.turnKind, "edit");
    assert.equal(rt.parentResponseId, "r_legacy");
    assert.equal(rt.sourceArtifactId, "art_1");
    assert.equal(rt.sourceFileIndex, 0);
    assert.equal(rt.editModel, EDIT_MODEL_ID);
    const localRt = persistedThreadToLocal(parsed.data.threads[0]).turns[0];
    assert.equal(isEditTurn(localRt), true);
  }

  // Invalid turnKind / editModel / sourceFileIndex rejected.
  const badEdit = JSON.parse(JSON.stringify(built.payload));
  badEdit.threads[0].turns[0].editModel = "invented/model";
  assert.equal(parsePersistedThreads(JSON.stringify(badEdit)).ok, false);

  // Future schemaVersion: 2 still rejected.
  const futurePayload = { ...built.payload, schemaVersion: 2 };
  assert.equal(parsePersistedThreads(JSON.stringify(futurePayload)).ok, false);
});

test("F3 [61]: bindAcceptedEditResponse attaches strictly to originatingLocalThreadId after thread switch", () => {
  const threadA: LocalThread = {
    localThreadId: "lt_origin",
    conversationId: "conv_origin",
    title: "Origin",
    createdAt: 1000,
    updatedAt: 1000,
    turns: [makeTurn({ responseId: "resp_src", conversationId: "conv_origin", mode: "mock" })],
  };
  const threadB: LocalThread = {
    localThreadId: "lt_other",
    conversationId: "conv_other",
    title: "Other",
    createdAt: 2000,
    updatedAt: 2000,
    turns: [makeTurn({ responseId: "resp_b", conversationId: "conv_other", mode: "mock" })],
  };

  const bound = bindAcceptedEditResponse({
    threads: [threadA, threadB],
    originatingLocalThreadId: "lt_origin",
    editId: "edit_child_1",
    conversationId: "conv_origin",
    source: { responseId: "resp_src", artifactId: "art_1", fileIndex: 0 },
    model: EDIT_MODEL_ID,
    mode: "mock",
    userPrompt: "Make it warmer",
    createdAt: 3000,
  });
  assert.equal(bound.attached, true);
  assert.deepEqual(
    bound.threads[0].turns.map((t) => t.responseId),
    ["resp_src", "edit_child_1"]
  );
  assert.equal(bound.threads[0].turns[1].turnKind, "edit");
  assert.equal(bound.threads[0].turns[1].parentResponseId, "resp_src");
  assert.deepEqual(bound.threads[1].turns.map((t) => t.responseId), ["resp_b"]);

  // Rejects mismatched conversationId.
  const mismatch = bindAcceptedEditResponse({
    threads: [threadA, threadB],
    originatingLocalThreadId: "lt_origin",
    editId: "edit_bad",
    conversationId: "conv_other",
    source: { responseId: "resp_src", artifactId: "art_1", fileIndex: 0 },
    model: EDIT_MODEL_ID,
    mode: "mock",
    userPrompt: "Bad bind",
    createdAt: 3500,
  });
  assert.equal(mismatch.attached, false);
});

test("F3 [62]: editJobSnapshotToResponseSnapshot isolates Feature 1 paths & TurnItem handles pruned source", () => {
  const editSnap: EditJobSnapshot = {
    id: "edit_iso_1",
    kind: "edit",
    conversationId: "conv_iso",
    source: { responseId: "resp_pruned", artifactId: "art_1", fileIndex: 0 },
    model: EDIT_MODEL_ID,
    status: "completed",
    phase: "finished",
    sequenceNumber: 3,
    outputText: "Mock image edit complete.",
    artifacts: [],
    error: null,
    isMock: true,
    terminal: true,
  };
  const uiSnap = editJobSnapshotToResponseSnapshot(editSnap);
  assert.deepEqual(uiSnap.pendingInputs, []);
  assert.equal(uiSnap.pendingSubmission, null);
  assert.equal(uiSnap.waitingForInput, false);
  assert.equal(uiSnap.isMock, true);

  const editTurn = makeTurn({
    responseId: "edit_iso_1",
    conversationId: "conv_iso",
    mode: "mock",
    turnKind: "edit",
    parentResponseId: "resp_pruned",
    sourceArtifactId: "art_1",
    sourceFileIndex: 0,
    editModel: EDIT_MODEL_ID,
    snapshot: uiSnap,
  });
  const html = renderToStaticMarkup(
    React.createElement(TurnItem, {
      turn: editTurn,
      currentMode: "mock",
      mockEditEnabled: true,
      availableResponseIds: new Set(["edit_iso_1"]), // parent pruned!
      submissions: {},
      isReconciling: false,
      onSubmitAnswer: async () => false,
      onReconcile: () => {},
      onReconnect: () => {},
    })
  );
  assert.ok(html.includes("Edited image (source turn unavailable)"));
});

test("F3 [63]: getEligibleImageFiles preserves original artifact.files fileIndex with non-image files before images", () => {
  const artifacts = [
    {
      id: "art_mixed",
      kind: "media" as const,
      mediaType: "image" as const,
      files: [
        { role: "meta", url: "https://cdn.example.test/info.json", mimeType: "application/json", urlExpiresAt: null },
        { role: "thumb", url: "https://cdn.example.test/clip.mp4", mimeType: "video/mp4", urlExpiresAt: null },
        { role: "output", url: "https://cdn.example.test/actual.png", mimeType: "image/png", urlExpiresAt: null },
      ],
    },
  ];
  const eligible = getEligibleImageFiles(artifacts);
  assert.equal(eligible.length, 1);
  assert.equal(eligible[0].artifactId, "art_mixed");
  assert.equal(eligible[0].fileIndex, 2); // MUST be original index 2, NOT filtered index 0!
  assert.equal(eligible[0].file.url, "https://cdn.example.test/actual.png");
});

test("F3 [64]: client edit idempotency key reused across rerenders/remounts/thread switches until resolved", () => {
  resetClientEditSessionState();
  let seq = 0;
  const nextKey = () => `k_${++seq}`;
  const idA = buildClientEditIdentityKey({
    source: { responseId: "resp_1", artifactId: "art_1", fileIndex: 2 },
    conversationId: "conv_1",
    prompt: "  exact prompt  ",
  });
  const idB = buildClientEditIdentityKey({
    source: { responseId: "resp_1", artifactId: "art_1", fileIndex: 2 },
    conversationId: "conv_1",
    prompt: "exact prompt",
  });
  assert.notEqual(idA, idB);

  const first = acquireClientEditIdempotencyKey(idA, "thread_orig", nextKey);
  assert.equal(first.reused, false);
  assert.equal(first.idempotencyKey, "k_1");
  assert.equal(first.originatingLocalThreadId, "thread_orig");

  // Simulate ambiguous / lost POST response -> mark uncertain; retry reuses SAME key AND original thread!
  markClientEditUncertain(idA, "edit_unc_1");
  assert.equal(getClientEditEntry(idA)?.status, "uncertain");
  assert.equal(getClientEditEntry(idA)?.originatingLocalThreadId, "thread_orig");
  const retry = acquireClientEditIdempotencyKey(idA, "thread_other", nextKey);
  assert.equal(retry.reused, true);
  assert.equal(retry.idempotencyKey, "k_1");
  assert.equal(retry.originatingLocalThreadId, "thread_orig");

  // Different payload gets a fresh key.
  const other = acquireClientEditIdempotencyKey(idB, "thread_other", nextKey);
  assert.equal(other.reused, false);
  assert.equal(other.idempotencyKey, "k_2");
  assert.equal(other.originatingLocalThreadId, "thread_other");

  // Once resolved/cleared, a later new attempt receives a new key and current thread.
  clearClientEditKey(idA);
  const freshAfterResolve = acquireClientEditIdempotencyKey(idA, "thread_other", nextKey);
  assert.equal(freshAfterResolve.reused, false);
  assert.equal(freshAfterResolve.idempotencyKey, "k_3");
  assert.equal(freshAfterResolve.originatingLocalThreadId, "thread_other");
  resetClientEditSessionState();
});

async function testAsync(name: string, fn: () => Promise<void>) {
  await fn();
  passed += 1;
  console.log(`PASS [${passed}]: ${name}`);
}

await testAsync(
  "F3 [65]: lost POST /api/edits response retries same key on originating thread with single dispatch",
  async () => {
    resetClientEditSessionState();
    resetMockState();
    configureMockAgent({ tickDelayMs: 20 });
    const prevMock = env.mockAgent;
    env.mockAgent = true;

    const editStore = new EditJobStore({ maxJobs: 4, retentionMs: 60_000 });
    let dispatchCount = 0; // Counts calls to mock dispatch adapter that create a job.

    const app = createApp(undefined, {
      store: editStore,
      mockTickDelayMs: 20,
      editRateLimitMax: 20,
      mockDispatchOverride: {
        async submitEdit() {
          dispatchCount += 1;
          return { requestId: `stub_lost_${dispatchCount}`, mode: "mock" };
        },
      },
    });
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const srcSession = createPausedMockSessionForTest("Lost response source", "image");
      assert.ok(srcSession && srcSession.artifacts.length > 0);
      // Put two non-image files before the image so original fileIndex is 2.
      srcSession.artifacts[0].files.unshift(
        {
          role: "meta",
          url: "https://cdn.example.test/meta.json",
          mimeType: "application/json",
          urlExpiresAt: null,
        },
        {
          role: "preview",
          url: "https://cdn.example.test/clip.mp4",
          mimeType: "video/mp4",
          urlExpiresAt: null,
        }
      );
      const eligible = getEligibleImageFiles(srcSession.artifacts);
      assert.equal(eligible.length, 1);
      assert.equal(eligible[0].fileIndex, 2);

      const srcArtifactId = eligible[0].artifactId;
      const srcFileIndex = eligible[0].fileIndex;
      const exactPrompt = "  make sky warmer  ";

      let threads: LocalThread[] = [
        {
          localThreadId: "thread_A",
          conversationId: srcSession.conversationId,
          title: "Thread A",
          createdAt: 1_000,
          updatedAt: 1_000,
          turns: [
            makeTurn({
              responseId: srcSession.responseId,
              conversationId: srcSession.conversationId,
              mode: "mock",
              snapshot: makeSnapshot({
                id: srcSession.responseId,
                conversationId: srcSession.conversationId,
                status: "completed",
                phase: "finished",
                terminal: true,
                artifacts: srcSession.artifacts,
              }),
            }),
          ],
        },
        {
          localThreadId: "thread_B",
          conversationId: "mock_conv_other_thread",
          title: "Thread B",
          createdAt: 1_500,
          updatedAt: 1_500,
          turns: [],
        },
      ];
      let activeLocalThreadId = "thread_A";
      const openedStreamIds: string[] = [];
      let keySeq = 0;

      interface CapturedReq {
        method: string;
        url: string;
        idempotencyKey: string | null;
        headers: Record<string, string>;
        bodyText: string;
        body: {
          conversationId: string;
          source: { responseId: string; artifactId: string; fileIndex: number };
          prompt: string;
          [k: string]: unknown;
        };
      }
      const capturedRequests: CapturedReq[] = [];
      let attempt1ServerStatus = 0;
      let attempt1ServerBody: Record<string, unknown> | null = null;
      let attempt2ServerStatus = 0;
      let attempt2ServerBody: Record<string, unknown> | null = null;

      const controlledFetch: typeof fetch = async (input, init) => {
        const urlStr = typeof input === "string" ? input : input.toString();
        const hdrs = new Headers(init?.headers);
        const hdrObj: Record<string, string> = {};
        hdrs.forEach((v, k) => {
          hdrObj[k.toLowerCase()] = v;
        });
        const bodyText = typeof init?.body === "string" ? init.body : "";
        const parsedBody = JSON.parse(bodyText) as CapturedReq["body"];
        capturedRequests.push({
          method: init?.method ?? "GET",
          url: urlStr,
          idempotencyKey: hdrs.get("Idempotency-Key"),
          headers: hdrObj,
          bodyText,
          body: parsedBody,
        });

        // Forward to the REAL production Express route.
        const realRes = await fetch(`${base}${urlStr}`, init);

        if (capturedRequests.length === 1) {
          // Confirm server accepted (202), then discard response so client sees a lost POST.
          attempt1ServerStatus = realRes.status;
          attempt1ServerBody = (await realRes.json()) as Record<string, unknown>;
          throw new TypeError("Simulated dropped connection after server accepted 202");
        }

        const cloned = realRes.clone();
        attempt2ServerStatus = cloned.status;
        attempt2ServerBody = (await cloned.json()) as Record<string, unknown>;
        return realRes;
      };

      const deps = {
        health: {
          ok: true,
          mode: "mock" as const,
          falKeyConfigured: false,
          liveEditEnabled: false,
          mockEditEnabled: true,
        },
        getActiveLocalThreadId: () => activeLocalThreadId,
        getClearResetGen: () => 0,
        getThreads: () => threads,
        commitThreads: (next: LocalThread[]) => {
          threads = next;
        },
        openStream: (responseId: string) => {
          openedStreamIds.push(responseId);
        },
        createIdempotencyKey: () => `lost_retry_key_${++keySeq}`,
        fetchImpl: controlledFetch,
        now: () => 2_000,
      };

      const editParams = {
        conversationId: srcSession.conversationId,
        source: {
          responseId: srcSession.responseId,
          artifactId: srcArtifactId,
          fileIndex: srcFileIndex,
        },
        prompt: exactPrompt,
      };

      // Attempt 1 on thread_A: reaches production route, route accepts 202, response is lost.
      const res1 = await executeEditSubmission(deps, editParams);
      assert.equal(res1.ok, false);
      assert.equal(attempt1ServerStatus, 202);
      assert.ok(attempt1ServerBody);
      assert.equal(attempt1ServerBody.deduplicated, false);
      const acceptedEditId = attempt1ServerBody.editId;
      assert.equal(typeof acceptedEditId, "string");
      assert.equal(dispatchCount, 1);

      const identityKey = buildClientEditIdentityKey(editParams);
      const heldEntry = getClientEditEntry(identityKey);
      assert.ok(heldEntry);
      assert.equal(heldEntry.status, "uncertain");
      assert.equal(heldEntry.idempotencyKey, "lost_retry_key_1");
      assert.equal(heldEntry.originatingLocalThreadId, "thread_A");
      assert.equal(threads[0].turns.length, 1);
      assert.equal(threads[1].turns.length, 0);
      assert.deepEqual(openedStreamIds, []);

      // Switch active UI thread to thread_B before retrying.
      activeLocalThreadId = "thread_B";

      // Attempt 2 from thread_B: because editId === null (ambiguous lost POST),
      // client fails closed BEFORE POST to prevent duplicate dispatch after
      // server retention expiry or restart (intentional recovery-remediation change).
      const res2 = await executeEditSubmission(deps, editParams);
      assert.equal(res2.ok, false);
      assert.match(res2.error ?? "", /may have run/i);
      assert.match(res2.error ?? "", /no edit ID was received/i);

      // Only Attempt 1 reached the route; NO second POST and NO replacement key.
      assert.equal(capturedRequests.length, 1);
      const [req1] = capturedRequests;
      assert.equal(req1.method, "POST");
      assert.equal(req1.url, "/api/edits");
      assert.equal(req1.idempotencyKey, "lost_retry_key_1");
      assert.equal(req1.body.source.fileIndex, 2);
      assert.equal(req1.body.prompt, exactPrompt);
      assert.equal("localThreadId" in req1.body, false);
      assert.equal("originatingLocalThreadId" in req1.body, false);
      assert.equal(req1.headers["x-local-thread-id"], undefined);

      // Dispatch adapter called EXACTLY ONCE; zero replacement keys minted.
      assert.equal(dispatchCount, 1);
      assert.equal(keySeq, 1);

      // Original unresolved entry stays intact on thread_A; thread_B untouched; no SSE opened.
      const stillHeld = getClientEditEntry(identityKey)!;
      assert.equal(stillHeld.status, "uncertain");
      assert.equal(stillHeld.editId, null);
      assert.equal(stillHeld.idempotencyKey, "lost_retry_key_1");
      assert.equal(stillHeld.originatingLocalThreadId, "thread_A");
      assert.equal(threads[0].turns.length, 1);
      assert.equal(threads[1].turns.length, 0);
      assert.deepEqual(openedStreamIds, []);
    } finally {
      env.mockAgent = prevMock;
      editStore.reset();
      resetMockState();
      resetClientEditSessionState();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
);

// -----------------------------------------------------------------------------
// Feature 4: Better Progress and Error Recovery — Frontend Verification Tests
// -----------------------------------------------------------------------------

test("F4 [66]: chatClientState normalizeInstanceId, computeEffectiveBaseline & evaluateChatRetryGate fail-closed rules", () => {
  assert.equal(normalizeInstanceId("  inst-1  "), "inst-1");
  assert.equal(normalizeInstanceId(""), null);
  assert.equal(normalizeInstanceId("   "), null);
  assert.equal(normalizeInstanceId(null), null);
  assert.equal(normalizeInstanceId(123), null);

  // No valid 202 received -> uses pre-POST baseline (null fails closed)
  assert.equal(
    computeEffectiveBaseline({
      acceptedResponseReceived: false,
      acceptedServerInstanceId: null,
      baselineInstanceId: "pre-1",
    }),
    "pre-1"
  );
  assert.equal(
    computeEffectiveBaseline({
      acceptedResponseReceived: false,
      acceptedServerInstanceId: null,
      baselineInstanceId: "   ",
    }),
    null
  );
  // Valid 202 received WITH valid serverInstanceId -> uses acceptedServerInstanceId
  assert.equal(
    computeEffectiveBaseline({
      acceptedResponseReceived: true,
      acceptedServerInstanceId: "acc-2",
      baselineInstanceId: "pre-1",
    }),
    "acc-2"
  );
  // Valid 202 received WITHOUT valid serverInstanceId -> MUST return null (never falls back to pre-1!)
  assert.equal(
    computeEffectiveBaseline({
      acceptedResponseReceived: true,
      acceptedServerInstanceId: "",
      baselineInstanceId: "pre-1",
    }),
    null
  );
  assert.equal(
    computeEffectiveBaseline({
      acceptedResponseReceived: true,
      acceptedServerInstanceId: null,
      baselineInstanceId: "pre-1",
    }),
    null
  );

  // Retry gate: passes ONLY when IDs match and 0 <= elapsedMonoMs < 600_000
  assert.equal(CHAT_CLIENT_RETENTION_WINDOW_MS, 600_000);
  assert.equal(
    evaluateChatRetryGate({
      effectiveBaseline: "inst-1",
      freshHealthServerInstanceId: "inst-1",
      elapsedMonoMs: 0,
    }),
    true
  );
  assert.equal(
    evaluateChatRetryGate({
      effectiveBaseline: "inst-1",
      freshHealthServerInstanceId: "inst-1",
      elapsedMonoMs: 599_999,
    }),
    true
  );
  // Failure cases: mismatch, missing ID, negative/NaN/Infinity/expired elapsedMonoMs
  for (const bad of [
    { effectiveBaseline: null, freshHealthServerInstanceId: "inst-1", elapsedMonoMs: 10 },
    { effectiveBaseline: "inst-1", freshHealthServerInstanceId: "", elapsedMonoMs: 10 },
    { effectiveBaseline: "inst-1", freshHealthServerInstanceId: "inst-2", elapsedMonoMs: 10 },
    { effectiveBaseline: "inst-1", freshHealthServerInstanceId: "inst-1", elapsedMonoMs: -1 },
    { effectiveBaseline: "inst-1", freshHealthServerInstanceId: "inst-1", elapsedMonoMs: Number.NaN },
    { effectiveBaseline: "inst-1", freshHealthServerInstanceId: "inst-1", elapsedMonoMs: Number.POSITIVE_INFINITY },
    { effectiveBaseline: "inst-1", freshHealthServerInstanceId: "inst-1", elapsedMonoMs: 600_000 },
  ]) {
    assert.equal(evaluateChatRetryGate(bad), false);
  }
});

await testAsync(
  "F4 [67]: executeChatSubmission + executeRetryUnresolvedChat lost-response retry through REAL POST /api/chat route",
  async () => {
    resetMockState();
    resetChatClientSessionState();
    configureMockAgent({ tickDelayMs: 150 });
    const prevMock = env.mockAgent;
    env.mockAgent = true;
    const chatStore = new ChatIdempotencyStore();
    const app = createApp({ chatStore });
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      let threads: LocalThread[] = [
        createDraftThread("thread_A", 1_000),
        createDraftThread("thread_B", 1_100),
      ];
      let activeLocalThreadId = "thread_A";
      let keySeq = 0;
      let mono = 1_000;
      const errors = new Map<string, string>();
      const openedStreams: string[] = [];
      let post1Status = 0;
      let post1ResponseId = "";
      let postCount = 0;
      let healthCalls = 0;
      const seenKeys: string[] = [];

      const initialHealthRes = await fetch(`${base}/api/health`);
      const initialHealth = (await initialHealthRes.json()) as {
        ok: true;
        mode: "mock";
        falKeyConfigured: false;
        serverInstanceId: string;
      };

      const controlledFetch: typeof fetch = async (input, init) => {
        const urlStr = typeof input === "string" ? input : input.toString();
        if (urlStr === "/api/health") {
          healthCalls += 1;
          return fetch(`${base}${urlStr}`, init);
        }
        postCount += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as { idempotencyKey?: string };
        if (body.idempotencyKey) seenKeys.push(body.idempotencyKey);
        const realRes = await fetch(`${base}${urlStr}`, init);
        if (postCount === 1) {
          post1Status = realRes.status;
          const j = (await realRes.json()) as { responseId: string };
          post1ResponseId = j.responseId;
          throw new TypeError("Simulated lost POST /api/chat response");
        }
        return realRes;
      };

      const deps = {
        getHealth: () => initialHealth,
        getHealthMode: () => "mock" as const,
        getActiveLocalThreadId: () => activeLocalThreadId,
        getThreads: () => threads,
        commitThreads: (next: LocalThread[]) => {
          threads = next;
        },
        openStream: (rid: string) => {
          openedStreams.push(rid);
        },
        setThreadSubmitError: (tid: string, msg: string) => {
          errors.set(tid, msg);
        },
        clearThreadSubmitError: (tid: string) => {
          errors.delete(tid);
        },
        createIdempotencyKey: () => `f4_chat_key_${++keySeq}`,
        fetchImpl: controlledFetch,
        now: () => 2_000,
        monoNow: () => mono,
      };

      // Attempt 1 on thread_A -> reaches real route (202), response discarded -> marked uncertain
      const ok1 = await executeChatSubmission(deps, "Draw a lighthouse");
      assert.equal(ok1, false);
      assert.equal(post1Status, 202);
      assert.ok(post1ResponseId.length > 0);
      assert.equal(chatStore.getStats().usedSlots, 1);
      const held = getPendingChat("f4_chat_key_1");
      assert.ok(held);
      assert.equal(held.status, "uncertain");
      assert.equal(held.originatingLocalThreadId, "thread_A");
      assert.equal(held.baselineInstanceId, initialHealth.serverInstanceId);

      // Switch to thread_B and try silent new send -> blocked!
      activeLocalThreadId = "thread_B";
      const blockedNew = await executeChatSubmission(deps, "Different prompt in thread B");
      assert.equal(blockedNew, false);
      assert.equal(postCount, 1);
      assert.ok(errors.get("thread_B")?.includes("uncertain outcome"));

      // Retry same request via fresh /api/health + executeRetryUnresolvedChat -> reuses key & binds to thread_A!
      mono += 15_000;
      const retryRes = await executeRetryUnresolvedChat(deps, "f4_chat_key_1");
      assert.equal(retryRes.ok, true);
      assert.equal(healthCalls, 1);
      assert.equal(postCount, 2);
      assert.deepEqual(seenKeys, ["f4_chat_key_1", "f4_chat_key_1"]);
      assert.equal(getUnresolvedChats().length, 0);
      assert.equal(threads[0].turns.length, 1);
      assert.equal(threads[0].turns[0].responseId, post1ResponseId);
      assert.equal(threads[1].turns.length, 0);
      // Still viewing thread_B -> SSE MUST NOT open!
      assert.deepEqual(openedStreams, []);
    } finally {
      env.mockAgent = prevMock;
      resetChatClientSessionState();
      resetMockState();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
);

await testAsync(
  "F4 [68]: overridePending mints new key keeping original uncertain; cleared thread re-created; pre-dispatch clears; timeout/malformed -> uncertain",
  async () => {
    resetChatClientSessionState();
    let threads: LocalThread[] = [createDraftThread("lt_orig", 1_000)];
    let activeId = "lt_orig";
    let keySeq = 0;
    let mono = 100;
    const errors = new Map<string, string>();
    const health = {
      ok: true as const,
      mode: "mock" as const,
      falKeyConfigured: false,
      serverInstanceId: "inst-override",
    };

    let fetchBehavior: "timeout" | "pre_dispatch_400" | "malformed_202" | "ok_202" = "timeout";
    const sentKeys: string[] = [];

    const deps = {
      getHealth: () => health,
      getHealthMode: () => "mock" as const,
      getActiveLocalThreadId: () => activeId,
      getThreads: () => threads,
      commitThreads: (next: LocalThread[]) => {
        threads = next;
      },
      openStream: noop,
      setThreadSubmitError: (tid: string, msg: string) => errors.set(tid, msg),
      clearThreadSubmitError: (tid: string) => errors.delete(tid),
      createIdempotencyKey: () => `ov_key_${++keySeq}`,
      now: () => 5_000,
      monoNow: () => mono,
      timeoutMs: 30,
      fetchImpl: (async (url, init) => {
        const u = typeof url === "string" ? url : url.toString();
        if (u === "/api/health") {
          return new Response(JSON.stringify(health), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        const b = JSON.parse(String(init?.body ?? "{}")) as { idempotencyKey: string };
        sentKeys.push(b.idempotencyKey);
        if (fetchBehavior === "timeout") {
          return await new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener("abort", () => {
              const e = new Error("Aborted");
              e.name = "AbortError";
              reject(e);
            });
          });
        }
        if (fetchBehavior === "pre_dispatch_400") {
          return new Response(
            JSON.stringify({
              error: "Prompt empty",
              code: "empty_prompt",
              dispatchInvoked: false,
              retryAllowed: true,
            }),
            { status: 400, headers: { "Content-Type": "application/json" } }
          );
        }
        if (fetchBehavior === "malformed_202") {
          return new Response("not-json-body", { status: 202 });
        }
        return new Response(
          JSON.stringify({
            responseId: `resp_${sentKeys.length}`,
            conversationId: `conv_${sentKeys.length}`,
            mode: "mock",
            deduplicated: false,
            serverInstanceId: "inst-override",
          }),
          { status: 202, headers: { "Content-Type": "application/json" } }
        );
      }) as typeof fetch,
    };

    // 1. AbortController timeout -> uncertain
    assert.equal(await executeChatSubmission(deps, "First attempt"), false);
    assert.equal(getPendingChat("ov_key_1")?.status, "uncertain");

    // 2. Explicit overridePending mints NEW key & leaves ov_key_1 unresolved!
    fetchBehavior = "ok_202";
    assert.equal(
      await executeChatSubmission(deps, "Override prompt", { overridePending: true }),
      true
    );
    assert.deepEqual(sentKeys, ["ov_key_1", "ov_key_2"]);
    assert.equal(getPendingChat("ov_key_1")?.status, "uncertain");
    assert.equal(getPendingChat("ov_key_2"), null);

    // 3. Cleared originating thread is re-created on successful retry of ov_key_1
    threads = [createDraftThread("lt_fresh", 6_000)];
    activeId = "lt_fresh";
    const retryCleared = await executeRetryUnresolvedChat(deps, "ov_key_1");
    assert.equal(retryCleared.ok, true);
    assert.equal(threads.length, 2);
    assert.equal(threads[0].localThreadId, "lt_fresh");
    assert.equal(threads[0].turns.length, 0);
    assert.equal(threads[1].localThreadId, "lt_orig");
    assert.equal(threads[1].turns.length, 1);

    // 4. Definite pre-dispatch 400 clears pending entry cleanly
    fetchBehavior = "pre_dispatch_400";
    assert.equal(await executeChatSubmission(deps, "Will fail 400"), false);
    assert.equal(getUnresolvedChats().length, 0);

    // 5. Malformed non-JSON 202 stays uncertain
    fetchBehavior = "malformed_202";
    assert.equal(await executeChatSubmission(deps, "Malformed 202"), false);
    assert.equal(getUnresolvedChats().length, 1);
    assert.equal(getUnresolvedChats()[0].status, "uncertain");

    resetChatClientSessionState();
  }
);

test("F4 [69]: TurnItem renders validated progressCompleted/progressTotal, post-stop op.errorMessage, and ARIA banner roles", () => {
  const runningSnap = makeSnapshot({
    id: "resp_f4_prog",
    status: "in_progress",
    phase: "running",
    terminal: false,
    waitingForInput: false,
    operations: [
      {
        id: "op_ok",
        kind: "image_gen",
        name: "Studio render",
        status: "in_progress",
        progressMessage: "Denoising",
        progressCompleted: 2,
        progressTotal: 5,
      },
      {
        id: "op_bad",
        kind: "image_gen",
        name: "Invalid progress",
        status: "in_progress",
      },
    ],
  });
  const htmlRun = renderToStaticMarkup(
    React.createElement(TurnItem, {
      turn: makeTurn({ responseId: "resp_f4_prog", snapshot: runningSnap }),
      currentMode: "mock",
      mockEditEnabled: false,
      submissions: {},
      isReconciling: false,
      onSubmitAnswer: async () => true,
      onReconcile: noop,
      onReconnect: noop,
      onLoadTurn: noop,
    })
  );
  assert.match(htmlRun, /2\s*\/\s*5/);
  assert.match(htmlRun, /width:40%/);

  // Post-stop operation errorMessage MUST render even when !isRunning
  const stoppedSnap = makeSnapshot({
    id: "resp_f4_err",
    status: "failed",
    phase: "finished",
    terminal: true,
    waitingForInput: false,
    operations: [
      {
        id: "op_fail",
        kind: "image_gen",
        name: "Final pass",
        status: "failed",
        errorMessage: "Provider aborted mid-render",
      },
    ],
    error: { code: "upstream_failed", message: "Generation stopped" },
  });
  const htmlStopped = renderToStaticMarkup(
    React.createElement(TurnItem, {
      turn: makeTurn({
        responseId: "resp_f4_err",
        snapshot: stoppedSnap,
        streamError: { code: "stream_drop", message: "SSE closed" },
      }),
      currentMode: "mock",
      mockEditEnabled: false,
      submissions: {},
      isReconciling: false,
      onSubmitAnswer: async () => true,
      onReconcile: noop,
      onReconnect: noop,
      onLoadTurn: noop,
    })
  );
  assert.match(htmlStopped, /Provider aborted mid-render/);
  assert.match(htmlStopped, /role="alert"/);

  // mode_mismatch banner uses role="status"
  const htmlMismatch = renderToStaticMarkup(
    React.createElement(TurnItem, {
      turn: makeTurn({
        responseId: "resp_f4_mm",
        mode: "live",
        snapshot: null,
        hydrationState: "mode_mismatch",
      }),
      currentMode: "mock",
      mockEditEnabled: false,
      submissions: {},
      isReconciling: false,
      onSubmitAnswer: async () => true,
      onReconcile: noop,
      onReconnect: noop,
      onLoadTurn: noop,
    })
  );
  assert.match(htmlMismatch, /role="status"/);
});

await testAsync(
  "F4 [70]: executeChatSubmission clears pending entry on 503 capacity_exceeded (dispatchInvoked:true, retryAllowed:true) and keeps uncertain when retryAllowed:false",
  async () => {
    resetChatClientSessionState();
    const threads: LocalThread[] = [createDraftThread("lt_cap", 1_000)];
    let keySeq = 0;
    const errors = new Map<string, string>();
    const health = {
      ok: true as const,
      mode: "mock" as const,
      falKeyConfigured: false,
      serverInstanceId: "inst-cap",
    };
    let mode: "cap_retryable" | "cap_not_retryable" = "cap_retryable";
    const deps = {
      getHealth: () => health,
      getHealthMode: () => "mock" as const,
      getActiveLocalThreadId: () => "lt_cap",
      getThreads: () => threads,
      commitThreads: noop,
      openStream: noop,
      setThreadSubmitError: (tid: string, msg: string) => errors.set(tid, msg),
      clearThreadSubmitError: (tid: string) => errors.delete(tid),
      createIdempotencyKey: () => `cap_key_${++keySeq}`,
      now: () => 2_000,
      monoNow: () => 100,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            error: "Mock session store is full",
            code: "capacity_exceeded",
            dispatchInvoked: true,
            retryAllowed: mode === "cap_retryable",
          }),
          { status: 503, headers: { "Content-Type": "application/json" } }
        )) as typeof fetch,
    };

    assert.equal(await executeChatSubmission(deps, "try 1"), false);
    assert.equal(getUnresolvedChats().length, 0);

    mode = "cap_not_retryable";
    assert.equal(await executeChatSubmission(deps, "try 2"), false);
    assert.equal(getUnresolvedChats().length, 1);
    assert.equal(getUnresolvedChats()[0].status, "uncertain");

    resetChatClientSessionState();
  }
);

test("F4 [71]: ChatRecoveryBanner SSR & canOfferChatRetry gate matrix (retryAllowed:false, status lookup, expired window, restart, missing health)", () => {
  resetChatClientSessionState();

  // 1. Before fresh /api/health check -> shows "Check retry safety" ONLY (NEVER "Retry same request"!)
  registerPendingChat({
    idempotencyKey: "k_ok",
    originatingLocalThreadId: "lt_1",
    normalizedPrompt: "Retryable lost prompt",
    normalizedConversationId: null,
    expectedMode: "mock",
    baselineInstanceId: "inst-match",
    attemptStartedMonoMs: 1_000,
  });
  const eBeforeFresh = markChatUncertain("k_ok", { error: "Network drop" })!;
  assert.deepEqual(canOfferChatRetry(eBeforeFresh, 10_000), {
    allowed: false,
    needsFreshHealth: true,
    reason: "Fresh /api/health check required before retry can be offered.",
  });
  const htmlBeforeFresh = renderToStaticMarkup(
    React.createElement(ChatRecoveryBanner, {
      unresolvedChats: [eBeforeFresh],
      nowMono: 10_000,
      isSubmitting: false,
      draft: "",
      confirmOverride: false,
      onToggleConfirmOverride: noop,
      onVerifyRetrySafety: noop,
      onRetry: noop,
      onCheckStatus: noop,
      onConfirmOverride: noop,
    })
  );
  assert.match(htmlBeforeFresh, /Check retry safety/);
  assert.doesNotMatch(htmlBeforeFresh, /Retry same request/);
  assert.doesNotMatch(htmlBeforeFresh, /Check status/);

  // 1b. After successful fresh /api/health matching baseline -> reveals "Retry same request"!
  const eOk = markChatFreshHealthResult("k_ok", "inst-match", 10_000)!;
  assert.equal(canOfferChatRetry(eOk, 10_000).allowed, true);
  const htmlOk = renderToStaticMarkup(
    React.createElement(ChatRecoveryBanner, {
      unresolvedChats: [eOk],
      nowMono: 10_000,
      isSubmitting: false,
      draft: "",
      confirmOverride: false,
      onToggleConfirmOverride: noop,
      onVerifyRetrySafety: noop,
      onRetry: noop,
      onCheckStatus: noop,
      onConfirmOverride: noop,
    })
  );
  assert.match(htmlOk, /Retry same request/);
  assert.doesNotMatch(htmlOk, /Check retry safety/);
  assert.doesNotMatch(htmlOk, /Check status/);

  // 2. chat_uncertain with responseId + statusLookupAvailable:true + retryAllowed:false -> Check status YES, Retry/Check-safety NO
  registerPendingChat({
    idempotencyKey: "k_disallowed_lookup",
    originatingLocalThreadId: "lt_1",
    normalizedPrompt: "Lookup only prompt",
    normalizedConversationId: null,
    expectedMode: "mock",
    baselineInstanceId: "inst-match",
    attemptStartedMonoMs: 1_000,
  });
  const eLookup = markChatUncertain("k_disallowed_lookup", {
    error: "Submission uncertain",
    responseId: "resp_lookup_42",
    statusLookupAvailable: true,
    retryAllowed: false,
  })!;
  // Sticky false: subsequent update with retryAllowed:true MUST NOT re-enable!
  const eStillFalse = markChatUncertain("k_disallowed_lookup", {
    error: "Still uncertain",
    retryAllowed: true,
  })!;
  assert.equal(eStillFalse.retryAllowed, false);
  assert.equal(canOfferChatRetry(eLookup, 10_000).allowed, false);
  assert.equal(canOfferChatRetry(eLookup, 10_000).needsFreshHealth, false);
  const htmlLookup = renderToStaticMarkup(
    React.createElement(ChatRecoveryBanner, {
      unresolvedChats: [{ ...eLookup, lastStatusCheckMessage: "Status check returned 404 — response was not found or is no longer retained." }],
      nowMono: 10_000,
      isSubmitting: false,
      draft: "new draft",
      confirmOverride: false,
      onToggleConfirmOverride: noop,
      onVerifyRetrySafety: noop,
      onRetry: noop,
      onCheckStatus: noop,
      onConfirmOverride: noop,
    })
  );
  assert.match(htmlLookup, /Check status/);
  assert.doesNotMatch(htmlLookup, /Retry same request/);
  assert.doesNotMatch(htmlLookup, /Check retry safety/);
  assert.match(htmlLookup, /disallowed retrying/i);
  assert.match(htmlLookup, /Status check returned 404/);

  // 3. chat_unavailable (retryAllowed:false, no responseId) -> no action buttons shown
  registerPendingChat({
    idempotencyKey: "k_unavail",
    originatingLocalThreadId: "lt_1",
    normalizedPrompt: "Tombstoned prompt",
    normalizedConversationId: null,
    expectedMode: "mock",
    baselineInstanceId: "inst-match",
    attemptStartedMonoMs: 1_000,
  });
  const eUnavail = markChatUncertain("k_unavail", {
    error: "No longer retained",
    retryAllowed: false,
  })!;
  const htmlUnavail = renderToStaticMarkup(
    React.createElement(ChatRecoveryBanner, {
      unresolvedChats: [eUnavail],
      nowMono: 10_000,
      isSubmitting: false,
      draft: "override draft",
      confirmOverride: false,
      onToggleConfirmOverride: noop,
      onVerifyRetrySafety: noop,
      onRetry: noop,
      onCheckStatus: noop,
      onConfirmOverride: noop,
    })
  );
  assert.doesNotMatch(htmlUnavail, /Retry same request/);
  assert.doesNotMatch(htmlUnavail, /Check retry safety/);
  assert.doesNotMatch(htmlUnavail, /Check status/);
  assert.match(htmlUnavail, /Send draft as new request \(override\)/);

  // 4. Retention window expired (even if previously fresh-health-verified) -> hides Retry same request
  const htmlExpired = renderToStaticMarkup(
    React.createElement(ChatRecoveryBanner, {
      unresolvedChats: [eOk],
      nowMono: 1_000 + CHAT_CLIENT_RETENTION_WINDOW_MS,
      isSubmitting: false,
      draft: "",
      confirmOverride: false,
      onToggleConfirmOverride: noop,
      onVerifyRetrySafety: noop,
      onRetry: noop,
      onCheckStatus: noop,
      onConfirmOverride: noop,
    })
  );
  assert.doesNotMatch(htmlExpired, /Retry same request/);
  assert.doesNotMatch(htmlExpired, /Check retry safety/);
  assert.match(htmlExpired, /10-minute/i);

  // 5. Fresh /api/health returned different serverInstanceId -> hides BOTH Retry & Check retry safety
  const eRestart = markChatFreshHealthResult("k_ok", "inst-restarted", 10_500)!;
  const htmlRestart = renderToStaticMarkup(
    React.createElement(ChatRecoveryBanner, {
      unresolvedChats: [eRestart],
      nowMono: 10_500,
      isSubmitting: false,
      draft: "",
      confirmOverride: false,
      onToggleConfirmOverride: noop,
      onVerifyRetrySafety: noop,
      onRetry: noop,
      onCheckStatus: noop,
      onConfirmOverride: noop,
    })
  );
  assert.doesNotMatch(htmlRestart, /Retry same request/);
  assert.doesNotMatch(htmlRestart, /Check retry safety/);
  assert.match(htmlRestart, /restarted/i);

  // 6. Fresh /api/health returned null/missing ID -> keeps "Check retry safety" (NEVER "Retry same request")
  const eMissingHealth = markChatFreshHealthResult("k_ok", null, 11_000)!;
  const htmlNoHealth = renderToStaticMarkup(
    React.createElement(ChatRecoveryBanner, {
      unresolvedChats: [eMissingHealth],
      nowMono: 11_000,
      isSubmitting: false,
      draft: "",
      confirmOverride: false,
      onToggleConfirmOverride: noop,
      onVerifyRetrySafety: noop,
      onRetry: noop,
      onCheckStatus: noop,
      onConfirmOverride: noop,
    })
  );
  assert.doesNotMatch(htmlNoHealth, /Retry same request/);
  assert.match(htmlNoHealth, /Check retry safety/);
  assert.match(htmlNoHealth, /failed or returned no instance ID/i);

  resetChatClientSessionState();
});

await testAsync(
  "F4 [72]: executeRetryUnresolvedChat blocks retryAllowed:false without network calls & executeCheckUnresolvedChatStatus handles 404/200 via real GET route",
  async () => {
    resetMockState();
    resetChatClientSessionState();
    configureMockAgent({ tickDelayMs: 500 });
    const prevMock = env.mockAgent;
    env.mockAgent = true;
    const chatStore = new ChatIdempotencyStore();
    const app = createApp({ chatStore });
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const addr = server.address() as { port: number };
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const liveMockSession = createPausedMockSessionForTest("Check status target", "waiting_for_input");
      assert.ok(liveMockSession);

      let threads: LocalThread[] = [
        createDraftThread("lt_origin", 1_000),
        createDraftThread("lt_other", 1_100),
      ];
      let activeId = "lt_origin";
      let healthCalls = 0;
      let postCalls = 0;
      let getCalls = 0;
      const openedStreams: string[] = [];
      const errors = new Map<string, string>();
      const health = {
        ok: true as const,
        mode: "mock" as const,
        falKeyConfigured: false,
        serverInstanceId: "inst-status",
      };
      let nextPostOverride: Response | null = null;

      const deps = {
        getHealth: () => health,
        getHealthMode: () => "mock" as const,
        getActiveLocalThreadId: () => activeId,
        getThreads: () => threads,
        commitThreads: (next: LocalThread[]) => {
          threads = next;
        },
        openStream: (rid: string) => openedStreams.push(rid),
        setThreadSubmitError: (tid: string, msg: string) => errors.set(tid, msg),
        clearThreadSubmitError: (tid: string) => errors.delete(tid),
        createIdempotencyKey: () => "k_status_test",
        now: () => 2_000,
        monoNow: () => 1_000,
        fetchImpl: (async (input, init) => {
          const urlStr = typeof input === "string" ? input : input.toString();
          if (urlStr === "/api/health") {
            healthCalls += 1;
            return new Response(JSON.stringify(health), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }
          if (urlStr === "/api/chat") {
            postCalls += 1;
            if (nextPostOverride) return nextPostOverride;
          }
          if (urlStr.startsWith("/api/responses/")) {
            getCalls += 1;
            return fetch(`${base}${urlStr}`, init);
          }
          throw new Error(`Unexpected fetch URL: ${urlStr}`);
        }) as typeof fetch,
      };

      // 1. Server returns 409 chat_uncertain (retryAllowed:false, statusLookupAvailable:true, responseId:missing)
      nextPostOverride = new Response(
        JSON.stringify({
          error: "Outcome uncertain",
          code: "chat_uncertain",
          outcome: "uncertain",
          dispatchInvoked: true,
          statusLookupAvailable: true,
          retryAllowed: false,
          responseId: "mock_resp_missing_404",
        }),
        { status: 409, headers: { "Content-Type": "application/json" } }
      );
      assert.equal(await executeChatSubmission(deps, "Uncertain 409"), false);
      const held = getPendingChat("k_status_test")!;
      assert.equal(held.retryAllowed, false);
      assert.equal(held.statusLookupAvailable, true);
      assert.equal(held.responseId, "mock_resp_missing_404");

      // Programmatic retry MUST refuse synchronously with ZERO /api/health or POST /api/chat calls!
      const retryBlocked = await executeRetryUnresolvedChat(deps, "k_status_test");
      assert.equal(retryBlocked.ok, false);
      assert.equal(healthCalls, 0);
      assert.equal(postCalls, 1);

      // 2. Check status against real GET route returning 404 -> keeps entry unresolved & records honest message!
      const check404 = await executeCheckUnresolvedChatStatus(deps, "k_status_test");
      assert.equal(check404.ok, false);
      assert.equal(check404.status, 404);
      assert.equal(getCalls, 1);
      assert.ok(getPendingChat("k_status_test") !== null);
      assert.match(getPendingChat("k_status_test")!.lastStatusCheckMessage ?? "", /404/);

      // 3. Check status against real GET route returning 200 (after switching to lt_other) -> binds to lt_origin & clears entry!
      resetChatClientSessionState();
      registerPendingChat({
        idempotencyKey: "k_found_200",
        originatingLocalThreadId: "lt_origin",
        normalizedPrompt: "Check status target",
        normalizedConversationId: null,
        expectedMode: "mock",
        baselineInstanceId: "inst-status",
        attemptStartedMonoMs: 1_000,
      });
      markChatUncertain("k_found_200", {
        error: "Uncertain",
        responseId: liveMockSession.responseId,
        statusLookupAvailable: true,
        retryAllowed: false,
      });
      activeId = "lt_other";
      const check200 = await executeCheckUnresolvedChatStatus(deps, "k_found_200");
      assert.equal(check200.ok, true);
      assert.equal(check200.status, 200);
      assert.equal(getPendingChat("k_found_200"), null);
      assert.equal(threads[0].turns.length, 1);
      assert.equal(threads[0].turns[0].responseId, liveMockSession.responseId);
      assert.ok(threads[0].turns[0].snapshot !== null);
      assert.equal(threads[1].turns.length, 0);
      assert.deepEqual(openedStreams, []);
    } finally {
      env.mockAgent = prevMock;
      chatStore.reset();
      resetChatClientSessionState();
      resetMockState();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
);

await testAsync(
  "F4 [73]: executeVerifyChatRetrySafety runs fresh GET /api/health before offering Retry & resets on new uncertain outcome",
  async () => {
    resetChatClientSessionState();
    let healthCalls = 0;
    let healthReply: { ok: boolean; id?: string } = { ok: false };
    let mono = 1_000;
    const errors = new Map<string, string>();
    const threads: LocalThread[] = [createDraftThread("lt_s", 1_000)];
    const deps = {
      getHealth: () => ({ ok: true as const, mode: "mock" as const, falKeyConfigured: false, serverInstanceId: "inst-1" }),
      getHealthMode: () => "mock" as const,
      getActiveLocalThreadId: () => "lt_s",
      getThreads: () => threads,
      commitThreads: noop,
      openStream: noop,
      setThreadSubmitError: (tid: string, msg: string) => errors.set(tid, msg),
      clearThreadSubmitError: (tid: string) => errors.delete(tid),
      now: () => 2_000,
      monoNow: () => mono,
      fetchImpl: (async (url) => {
        if (url === "/api/health") {
          healthCalls += 1;
          if (!healthReply.ok) return new Response("err", { status: 503 });
          return new Response(
            JSON.stringify({ ok: true, mode: "mock", falKeyConfigured: false, serverInstanceId: healthReply.id }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        throw new Error(`Unexpected URL ${String(url)}`);
      }) as typeof fetch,
    };

    registerPendingChat({
      idempotencyKey: "k_v",
      originatingLocalThreadId: "lt_s",
      normalizedPrompt: "Verify safety",
      normalizedConversationId: null,
      expectedMode: "mock",
      baselineInstanceId: "inst-1",
      attemptStartedMonoMs: 1_000,
    });
    markChatUncertain("k_v", { error: "Lost response" });
    assert.equal(getPendingChat("k_v")!.freshHealthVerified, false);

    // 1. Failed fresh health keeps needsFreshHealth:true and freshHealthVerified:false
    mono = 2_000;
    const rFail = await executeVerifyChatRetrySafety(deps, "k_v");
    assert.equal(rFail.ok, false);
    assert.equal(healthCalls, 1);
    assert.equal(canOfferChatRetry(getPendingChat("k_v")!, mono).allowed, false);
    assert.equal(canOfferChatRetry(getPendingChat("k_v")!, mono).needsFreshHealth, true);

    // 2. Matching fresh health sets freshHealthVerified:true -> Retry may now be offered!
    healthReply = { ok: true, id: "inst-1" };
    mono = 3_000;
    const rMatch = await executeVerifyChatRetrySafety(deps, "k_v");
    assert.equal(rMatch.ok, true);
    assert.equal(healthCalls, 2);
    assert.equal(canOfferChatRetry(getPendingChat("k_v")!, mono).allowed, true);

    // 3. Subsequent uncertain transition resets freshHealthVerified back to false!
    markChatUncertain("k_v", { error: "Retry dropped again" });
    assert.equal(getPendingChat("k_v")!.freshHealthVerified, false);
    assert.equal(canOfferChatRetry(getPendingChat("k_v")!, mono).allowed, false);
    assert.equal(canOfferChatRetry(getPendingChat("k_v")!, mono).needsFreshHealth, true);

    // 4. Mismatched fresh health blocks permanently (needsFreshHealth:false)
    healthReply = { ok: true, id: "inst-2" };
    mono = 4_000;
    const rMismatch = await executeVerifyChatRetrySafety(deps, "k_v");
    assert.equal(rMismatch.ok, false);
    assert.equal(healthCalls, 3);
    assert.equal(canOfferChatRetry(getPendingChat("k_v")!, mono).allowed, false);
    assert.equal(canOfferChatRetry(getPendingChat("k_v")!, mono).needsFreshHealth, false);

    // 5. retryAllowed:false skips /api/health completely (0 additional calls)
    markChatUncertain("k_v", { error: "Disallowed", retryAllowed: false });
    const rDisallowed = await executeVerifyChatRetrySafety(deps, "k_v");
    assert.equal(rDisallowed.ok, false);
    assert.equal(healthCalls, 3);

    resetChatClientSessionState();
  }
);

// -----------------------------------------------------------------------------
// Feature 5: Image Cards Regression Tests ([74]–[77])
// -----------------------------------------------------------------------------

test("F5 [74]: responsive single/multi-image layout, distinguishable alt & download filenames, and original fileIndex preservation", () => {
  const mkFile = (url: string, mimeType: string, role = "output") => ({
    role,
    url,
    mimeType,
    urlExpiresAt: null as string | null,
  });

  // Single image with two non-image files before it (original fileIndex === 2)
  const singleTurn = makeTurn({
    responseId: "resp_f5_single",
    conversationId: "conv_f5",
    mode: "mock",
    snapshot: makeSnapshot({
      id: "resp_f5_single",
      conversationId: "conv_f5",
      status: "completed",
      phase: "finished",
      terminal: true,
      waitingForInput: false,
      isMock: true,
      artifacts: [
        {
          id: "art_mixed",
          kind: "media",
          mediaType: "image",
          files: [
            mkFile("https://cdn.example.test/meta.json", "application/json", "meta"),
            mkFile("https://cdn.example.test/clip.mp4", "video/mp4", "video"),
            mkFile("https://cdn.example.test/hero.png", "image/png", "output"),
          ],
        },
      ],
    }),
  });
  const htmlSingle = renderToStaticMarkup(
    React.createElement(TurnItem, {
      turn: singleTurn,
      currentMode: "mock",
      mockEditEnabled: true,
      submissions: {},
      isReconciling: false,
      onSubmitAnswer: async () => false,
      onSubmitEdit: async () => ({ ok: true }),
      onReconcile: noop,
      onReconnect: noop,
    })
  );
  assert.match(htmlSingle, /grid max-w-lg grid-cols-1 gap-3/);
  assert.doesNotMatch(htmlSingle, /sm:grid-cols-2/);
  assert.doesNotMatch(htmlSingle, /Image 1 of 1/);
  assert.match(htmlSingle, /alt="Generated artwork art_mixed \(file 2\)"/);
  assert.match(htmlSingle, /download="creova-art_mixed-2"/);
  assert.match(htmlSingle, /href="https:\/\/cdn\.example\.test\/hero\.png"/);
  assert.match(htmlSingle, /target="_blank"/);
  assert.match(htmlSingle, /rel="noreferrer"/);
  assert.match(htmlSingle, /loading="lazy"/);
  assert.match(htmlSingle, /flex flex-wrap items-center justify-between gap-2/);

  // Multiple images (3 images with non-images at indices 0 and 2 -> original indices 1, 3, 4)
  const multiTurn = makeTurn({
    responseId: "resp_f5_multi",
    conversationId: "conv_f5",
    mode: "mock",
    snapshot: makeSnapshot({
      id: "resp_f5_multi",
      conversationId: "conv_f5",
      status: "completed",
      phase: "finished",
      terminal: true,
      waitingForInput: false,
      isMock: true,
      artifacts: [
        {
          id: "art_multi",
          kind: "media",
          mediaType: "image",
          files: [
            mkFile("https://cdn.example.test/info.json", "application/json", "meta"),
            mkFile("https://cdn.example.test/one.png", "image/png", "output"),
            mkFile("https://cdn.example.test/skip.mp4", "video/mp4", "video"),
            mkFile("https://cdn.example.test/two.png", "image/png", "variation"),
            mkFile("https://cdn.example.test/three.png", "image/png", "variation"),
          ],
        },
      ],
    }),
  });
  const eligible = getEligibleImageFiles(multiTurn.snapshot!.artifacts);
  assert.deepEqual(
    eligible.map((e) => e.fileIndex),
    [1, 3, 4]
  );

  const htmlMulti = renderToStaticMarkup(
    React.createElement(TurnItem, {
      turn: multiTurn,
      currentMode: "mock",
      mockEditEnabled: true,
      submissions: {},
      isReconciling: false,
      onSubmitAnswer: async () => false,
      onSubmitEdit: async () => ({ ok: true }),
      onReconcile: noop,
      onReconnect: noop,
    })
  );
  assert.match(htmlMulti, /grid max-w-3xl grid-cols-1 gap-3 sm:grid-cols-2/);
  assert.match(htmlMulti, /Image 1 of 3/);
  assert.match(htmlMulti, /Image 2 of 3/);
  assert.match(htmlMulti, /Image 3 of 3/);
  assert.match(htmlMulti, /download="creova-art_multi-1"/);
  assert.match(htmlMulti, /download="creova-art_multi-3"/);
  assert.match(htmlMulti, /download="creova-art_multi-4"/);
  assert.equal(
    buildMediaAltText({ artifactId: "art_multi", fileIndex: 1, displayIndex: 0, displayTotal: 3 }),
    "Generated artwork art_multi, image 1 of 3 (file 1)"
  );
  assert.equal(
    buildMediaAltText({ artifactId: "art_multi", fileIndex: 3, displayIndex: 1, displayTotal: 3 }),
    "Generated artwork art_multi, image 2 of 3 (file 3)"
  );
  assert.equal(buildMediaDownloadFilename("art_multi", 4), "creova-art_multi-4");
  assert.equal(buildMediaDownloadFilename("art_only"), "creova-art_only");

  // Unsafe URL still blocks Save link and renders role="status" notice
  const blockedHtml = renderToStaticMarkup(
    React.createElement(MediaCard, {
      artifactId: "art_unsafe",
      fileIndex: 0,
      file: mkFile("http://insecure.example.test/img.png", "image/png"),
      isMock: false,
      onEdit: noop,
    })
  );
  assert.match(blockedHtml, /role="status"/);
  assert.match(blockedHtml, /Image blocked by URL safety policy/);
  assert.doesNotMatch(blockedHtml, /<a /);
  assert.doesNotMatch(blockedHtml, /<img /);
});

test("F5 [75]: urlExpiresAt classification (future, expired, invalid, null) preserves Save and Edit eligibility", () => {
  const nowMs = Date.parse("2026-12-29T12:00:00.000Z");
  const futureIso = "2026-12-29T13:00:00.000Z";
  const pastIso = "2026-12-29T11:00:00.000Z";

  assert.equal(classifyUrlExpiry(null, nowMs).kind, "none");
  assert.equal(classifyUrlExpiry(undefined, nowMs).kind, "none");
  assert.equal(classifyUrlExpiry("   ", nowMs).kind, "none");
  assert.equal(classifyUrlExpiry("not-a-valid-date", nowMs).kind, "invalid");
  assert.equal(classifyUrlExpiry(futureIso, nowMs).kind, "future");
  assert.equal(classifyUrlExpiry(pastIso, nowMs).kind, "expired");
  // Exact boundary (expiresMs === nowMs) counts as expired
  assert.equal(classifyUrlExpiry("2026-12-29T12:00:00.000Z", nowMs).kind, "expired");

  const renderWithExpiry = (urlExpiresAt: string | null) =>
    renderToStaticMarkup(
      React.createElement(MediaCard, {
        artifactId: "art_exp",
        fileIndex: 0,
        file: {
          role: "output",
          url: "https://cdn.example.test/photo.png",
          mimeType: "image/png",
          urlExpiresAt,
        },
        nowMs,
        isMock: false,
        onEdit: noop,
        editDisabled: false,
      })
    );

  const htmlFuture = renderWithExpiry(futureIso);
  assert.match(htmlFuture, /Expires /);
  assert.doesNotMatch(htmlFuture, /Expired /);
  assert.doesNotMatch(htmlFuture, /Invalid Date/);
  assert.match(htmlFuture, />Save</);
  assert.match(htmlFuture, />Edit</);

  const htmlExpired = renderWithExpiry(pastIso);
  assert.match(htmlExpired, /Expired /);
  assert.doesNotMatch(htmlExpired, /Invalid Date/);
  // Existing Save and Edit eligibility MUST remain unchanged by expiry metadata!
  assert.match(htmlExpired, /href="https:\/\/cdn\.example\.test\/photo\.png"/);
  assert.match(htmlExpired, />Save</);
  assert.match(htmlExpired, />Edit</);

  const htmlInvalid = renderWithExpiry("not-a-valid-date");
  assert.match(htmlInvalid, /Expiry unavailable/);
  assert.doesNotMatch(htmlInvalid, /Invalid Date/);
  assert.match(htmlInvalid, />Save</);
  assert.match(htmlInvalid, />Edit</);

  const htmlNull = renderWithExpiry(null);
  assert.doesNotMatch(htmlNull, /Expires /);
  assert.doesNotMatch(htmlNull, /Expired /);
  assert.doesNotMatch(htmlNull, /Expiry unavailable/);
  assert.match(htmlNull, />Save</);
  assert.match(htmlNull, />Edit</);
});

test("F5 [76]: image load state machine handles loading, failure, URL replacement, stale events, manual reload & independent cards", () => {
  // Initial SSR markup keeps <img> visible/lazy with non-live loading overlay
  const htmlInitial = renderToStaticMarkup(
    React.createElement(MediaCard, {
      artifactId: "art_load",
      fileIndex: 0,
      file: {
        role: "output",
        url: "https://cdn.example.test/initial.png",
        mimeType: "image/png",
        urlExpiresAt: null,
      },
      isMock: false,
    })
  );
  assert.match(htmlInitial, /<img /);
  assert.match(htmlInitial, /loading="lazy"/);
  assert.match(htmlInitial, /aria-hidden="true"/);
  assert.doesNotMatch(htmlInitial, /role="status"/);

  // Card A & Card B start independent
  const urlA1 = "https://cdn.example.test/a1.png";
  const urlA2 = "https://cdn.example.test/a2.png";
  const urlB1 = "https://cdn.example.test/b1.png";
  let cardA = createInitialImageLoadState(urlA1);
  let cardB = createInitialImageLoadState(urlB1);
  assert.deepEqual(cardA, { url: urlA1, attempt: 0, status: "loading" });

  // Card A fails; Card B remains loading & unaffected
  cardA = applyImageLoadEvent(cardA, { type: "error", url: urlA1, attempt: 0 });
  assert.equal(cardA.status, "failed");
  assert.equal(cardB.status, "loading");

  // Manual reload on Card A increments attempt & resets to loading (same unchanged URL)
  cardA = applyImageLoadEvent(cardA, { type: "reload" });
  assert.deepEqual(cardA, { url: urlA1, attempt: 1, status: "loading" });

  // Stale error from attempt 0 MUST be ignored
  const afterStaleErr = applyImageLoadEvent(cardA, { type: "error", url: urlA1, attempt: 0 });
  assert.equal(afterStaleErr, cardA);
  assert.equal(afterStaleErr.status, "loading");

  // URL change replaces state cleanly (attempt resets to 0, status loading)
  cardA = applyImageLoadEvent(cardA, { type: "error", url: urlA1, attempt: 1 });
  assert.equal(cardA.status, "failed");
  cardA = applyImageLoadEvent(cardA, { type: "url_change", url: urlA2 });
  assert.deepEqual(cardA, { url: urlA2, attempt: 0, status: "loading" });

  // Stale load or error from old URL (urlA1) MUST be ignored
  assert.equal(applyImageLoadEvent(cardA, { type: "error", url: urlA1, attempt: 0 }), cardA);
  assert.equal(applyImageLoadEvent(cardA, { type: "load", url: urlA1, attempt: 1 }), cardA);

  // Valid load for urlA2 transitions to loaded
  cardA = applyImageLoadEvent(cardA, { type: "load", url: urlA2, attempt: 0 });
  assert.equal(cardA.status, "loaded");

  // Card B loads independently
  cardB = applyImageLoadEvent(cardB, { type: "load", url: urlB1, attempt: 0 });
  assert.equal(cardB.status, "loaded");

  // Static check: MediaCard never triggers network mutations or appends cache-busting query params
  const mediaCardSrc = fs.readFileSync(
    path.resolve(process.cwd(), "src/components/MediaCard.tsx"),
    "utf8"
  );
  assert.equal(mediaCardSrc.includes("fetch("), false);
  assert.equal(mediaCardSrc.includes("/api/chat"), false);
  assert.equal(mediaCardSrc.includes("/api/edits"), false);
  assert.match(mediaCardSrc, /key=\{file\.url\}/);
  assert.match(mediaCardSrc, /key=\{currentAttempt\}/);
  assert.match(mediaCardSrc, /Try loading again/);
  assert.match(mediaCardSrc, /Metadata indicates its URL expired/);
});

test("F5 [77]: Edit button aria-expanded/disabled states & TurnItem Edit-form label/input/error a11y wiring", () => {
  const mkTurn = (mode: "mock" | "live", isMock: boolean) =>
    makeTurn({
      responseId: "resp_a11y",
      conversationId: "conv_a11y",
      mode,
      snapshot: makeSnapshot({
        id: "resp_a11y",
        conversationId: "conv_a11y",
        status: "completed",
        phase: "finished",
        terminal: true,
        waitingForInput: false,
        isMock,
        artifacts: [
          {
            id: "art_a11y",
            kind: "media",
            mediaType: "image",
            files: [
              {
                role: "meta",
                url: "https://cdn.example.test/meta.json",
                mimeType: "application/json",
                urlExpiresAt: null,
              },
              {
                role: "output",
                url: "https://cdn.example.test/image.png",
                mimeType: "image/png",
                urlExpiresAt: null,
              },
            ],
          },
        ],
      }),
    });

  // Mock completed -> Edit enabled & aria-expanded="false"
  const htmlEnabled = renderToStaticMarkup(
    React.createElement(TurnItem, {
      turn: mkTurn("mock", true),
      currentMode: "mock",
      mockEditEnabled: true,
      submissions: {},
      isReconciling: false,
      onSubmitAnswer: async () => false,
      onSubmitEdit: async () => ({ ok: true }),
      onReconcile: noop,
      onReconnect: noop,
    })
  );
  assert.match(htmlEnabled, /aria-expanded="false"/);
  assert.doesNotMatch(htmlEnabled, /<button[^>]*\sdisabled=""[^>]*>[\s\S]*?Edit<\/button>/);

  // Live mode -> Edit disabled
  const htmlLiveDisabled = renderToStaticMarkup(
    React.createElement(TurnItem, {
      turn: mkTurn("live", false),
      currentMode: "live",
      mockEditEnabled: false,
      submissions: {},
      isReconciling: false,
      onSubmitAnswer: async () => false,
      onSubmitEdit: async () => ({ ok: true }),
      onReconcile: noop,
      onReconnect: noop,
    })
  );
  assert.match(htmlLiveDisabled, /disabled=""/);
  assert.match(htmlLiveDisabled, /Live Mode editing is disabled/);

  // Static check on TurnItem Edit-form label/input/error associations & original fileIndex preservation
  const turnItemSrc = fs.readFileSync(
    path.resolve(process.cwd(), "src/components/TurnItem.tsx"),
    "utf8"
  );
  assert.match(turnItemSrc, /htmlFor=\{editInputId\}/);
  assert.match(turnItemSrc, /id=\{editInputId\}/);
  assert.match(turnItemSrc, /aria-invalid=\{Boolean\(editError\)\}/);
  assert.match(turnItemSrc, /aria-describedby=\{editError \? editErrorId : undefined\}/);
  assert.match(turnItemSrc, /id=\{editErrorId\}[\s\S]*?role="alert"/);
  assert.match(turnItemSrc, /edit-form-\$\{turn\.responseId\}-\$\{artifactId\}-\$\{fileIndex\}/);
  assert.match(turnItemSrc, /fileIndex: editingSource\.fileIndex/);
});

// -----------------------------------------------------------------------------
// Phase 3 Remediation Tests (F3P [78]–[83])
// -----------------------------------------------------------------------------

await testAsync(
  "F3P [78]: executeCheckEditStatus handles running, completed once, failed, no editId, concurrent suppression, thread switch & clear invalidation with zero POST calls",
  async () => {
    resetClientEditSessionState();
    resetMockState();
    configureMockAgent({ tickDelayMs: 60 });
    const prevMock = env.mockAgent;
    env.mockAgent = true;

    const editStore = new EditJobStore({ maxJobs: 20, retentionMs: 60_000 });
    const app = createApp(undefined, { store: editStore });
    const server = app.listen(0);
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const srcRef = { responseId: "resp_f3p_src", artifactId: "art_f3p_1", fileIndex: 0 };
      const convId = "conv_f3p_1";
      const makeOriginThread = (): LocalThread => ({
        localThreadId: "lt_origin",
        conversationId: convId,
        title: "Origin thread",
        createdAt: 1_000,
        updatedAt: 1_000,
        turns: [
          makeTurn({
            responseId: srcRef.responseId,
            conversationId: convId,
            mode: "mock",
            snapshot: makeSnapshot({
              id: srcRef.responseId,
              conversationId: convId,
              status: "completed",
              phase: "finished",
              terminal: true,
              waitingForInput: false,
              isMock: true,
              artifacts: [
                {
                  id: srcRef.artifactId,
                  kind: "media",
                  mediaType: "image",
                  files: [
                    {
                      role: "output",
                      url: "https://cdn.example.test/src.png",
                      mimeType: "image/png",
                      urlExpiresAt: null,
                    },
                  ],
                },
              ],
            }),
          }),
        ],
      });

      // 1. No editId -> zero network calls, entry preserved
      const noIdKey = buildClientEditIdentityKey({
        source: srcRef,
        conversationId: convId,
        prompt: "no id prompt",
      });
      acquireClientEditIdempotencyKey(noIdKey, "lt_origin", () => "k_no_id", {
        source: srcRef,
        conversationId: convId,
        prompt: "no id prompt",
      });
      markClientEditUncertain(noIdKey, null, { error: "Lost POST" });
      let fetchCalls = 0;
      let postCalls = 0;
      let clearGen = 0;
      let threads: LocalThread[] = [makeOriginThread(), createDraftThread("lt_other", 2_000)];
      const noIdRes = await executeCheckEditStatus(
        {
          getClearResetGen: () => clearGen,
          getThreads: () => threads,
          commitThreads: (next) => {
            threads = next;
          },
          fetchImpl: (async (_url, init) => {
            fetchCalls += 1;
            if ((init?.method ?? "GET").toUpperCase() === "POST") postCalls += 1;
            throw new Error("Should not fetch without editId");
          }) as typeof fetch,
        },
        noIdKey
      );
      assert.equal(noIdRes.ok, false);
      assert.equal(fetchCalls, 0);
      assert.equal(postCalls, 0);
      assert.ok(getClientEditEntry(noIdKey) !== null);
      assert.match(getClientEditEntry(noIdKey)!.lastStatusCheckMessage ?? "", /No edit ID/);
      clearClientEditKey(noIdKey);

      // 2. Real Express GET /api/edits/:editId: running -> concurrent suppression -> completed attached strictly to lt_origin
      const runReserved = editStore.checkAndReserve({
        idempotencyKey: "k_run_1",
        payloadHash: "hash_run_1",
        conversationId: convId,
        source: srcRef,
      });
      assert.equal(runReserved.kind, "reserved");
      const runEditId = runReserved.editId;
      editStore.markAccepted("k_run_1");
      editStore.advanceJob(runEditId, {
        status: "in_progress",
        phase: "running",
        outputText: "Applying edit…",
      });

      const runKey = buildClientEditIdentityKey({
        source: srcRef,
        conversationId: convId,
        prompt: "make it blue",
      });
      acquireClientEditIdempotencyKey(runKey, "lt_origin", () => "k_run_1", {
        source: srcRef,
        conversationId: convId,
        prompt: "make it blue",
      });
      markClientEditUncertain(runKey, runEditId, { error: "Uncertain 504" });

      let releaseGate: (() => void) | null = null;
      let getCount = 0;
      const deps = {
        getClearResetGen: () => clearGen,
        getThreads: () => threads,
        commitThreads: (next: LocalThread[]) => {
          threads = next;
        },
        now: () => 5_000,
        fetchImpl: (async (input, init) => {
          const method = (init?.method ?? "GET").toUpperCase();
          if (method === "POST") postCalls += 1;
          getCount += 1;
          if (releaseGate) {
            await new Promise<void>((r) => {
              const done = releaseGate!;
              releaseGate = null;
              setTimeout(() => {
                done();
                r();
              }, 25);
            });
          }
          return fetch(`${base}${String(input)}`, { method, cache: "no-store" });
        }) as typeof fetch,
      };

      // Concurrent check suppression
      releaseGate = () => {};
      const [c1, c2] = await Promise.all([
        executeCheckEditStatus(deps, runKey),
        executeCheckEditStatus(deps, runKey),
      ]);
      assert.equal(getCount, 1);
      assert.equal(postCalls, 0);
      assert.equal(c1.ok, true);
      assert.equal(c1.status, 200);
      assert.equal(c2.ok, false);
      assert.match(c2.message, /already in progress/i);
      assert.ok(getClientEditEntry(runKey) !== null);
      assert.equal(getClientEditEntry(runKey)!.checkingStatus, false);
      assert.match(getClientEditEntry(runKey)!.lastStatusCheckMessage ?? "", /in progress/i);

      // Complete the edit job -> check attaches once to lt_origin (not lt_other) & clears key
      editStore.advanceJob(runEditId, {
        status: "completed",
        phase: "finished",
        outputText: "Blue edit done",
        artifacts: [
          {
            id: "art_edit_out",
            kind: "media",
            mediaType: "image",
            files: [
              {
                role: "output",
                url: "https://cdn.example.test/blue.png",
                mimeType: "image/png",
                urlExpiresAt: null,
              },
            ],
          },
        ],
        error: null,
        terminal: true,
      });
      const completedRes = await executeCheckEditStatus(deps, runKey);
      assert.equal(completedRes.ok, true);
      assert.equal(completedRes.status, 200);
      assert.equal(getClientEditEntry(runKey), null);
      assert.equal(threads[0].turns.length, 2);
      assert.equal(threads[0].turns[1].responseId, runEditId);
      assert.equal(threads[0].turns[1].snapshot?.status, "completed");
      assert.equal(threads[1].turns.length, 0);

      // Repeated check after completion -> no-op, no duplicate turns, zero extra fetch/POST
      const getsBeforeRepeat = getCount;
      const repeatRes = await executeCheckEditStatus(deps, runKey);
      assert.equal(repeatRes.ok, false);
      assert.equal(getCount, getsBeforeRepeat);
      assert.equal(threads[0].turns.length, 2);
      assert.equal(postCalls, 0);

      // 3. Failed edit -> attaches failure info, clears key, zero auto-resubmit/POST
      const failReserved = editStore.checkAndReserve({
        idempotencyKey: "k_fail_1",
        payloadHash: "hash_fail_1",
        conversationId: convId,
        source: srcRef,
      });
      assert.equal(failReserved.kind, "reserved");
      const failEditId = failReserved.editId;
      editStore.markAccepted("k_fail_1");
      editStore.advanceJob(failEditId, {
        status: "failed",
        phase: "finished",
        outputText: "",
        error: { code: "mock_edit_failed", message: "Synthetic failure" },
        terminal: true,
      });
      const failKey = buildClientEditIdentityKey({
        source: srcRef,
        conversationId: convId,
        prompt: "fail edit",
      });
      acquireClientEditIdempotencyKey(failKey, "lt_origin", () => "k_fail_1", {
        source: srcRef,
        conversationId: convId,
        prompt: "fail edit",
      });
      markClientEditUncertain(failKey, failEditId, { error: "Lost response" });
      const failRes = await executeCheckEditStatus(deps, failKey);
      assert.equal(failRes.ok, true);
      assert.equal(failRes.status, 200);
      assert.match(failRes.message, /Synthetic failure/);
      assert.equal(getClientEditEntry(failKey), null);
      assert.equal(threads[0].turns.length, 3);
      assert.equal(threads[0].turns[2].snapshot?.status, "failed");
      assert.equal(postCalls, 0);

      // 4. Clear/invalidate stale completion (clearResetGen bumped mid-flight)
      const staleReserved = editStore.checkAndReserve({
        idempotencyKey: "k_stale_1",
        payloadHash: "hash_stale_1",
        conversationId: convId,
        source: srcRef,
      });
      assert.equal(staleReserved.kind, "reserved");
      const staleEditId = staleReserved.editId;
      editStore.markAccepted("k_stale_1");
      editStore.advanceJob(staleEditId, {
        status: "completed",
        phase: "finished",
        outputText: "Should be ignored",
        artifacts: [],
        error: null,
        terminal: true,
      });
      const staleKey = buildClientEditIdentityKey({
        source: srcRef,
        conversationId: convId,
        prompt: "stale clear edit",
      });
      acquireClientEditIdempotencyKey(staleKey, "lt_origin", () => "k_stale_1", {
        source: srcRef,
        conversationId: convId,
        prompt: "stale clear edit",
      });
      markClientEditUncertain(staleKey, staleEditId, { error: "Uncertain" });
      const turnsBeforeStale = threads[0].turns.length;
      let resolveStaleFetch!: () => void;
      const staleFetchStarted = new Promise<void>((r) => {
        resolveStaleFetch = r;
      });
      const stalePromise = executeCheckEditStatus(
        {
          ...deps,
          fetchImpl: (async (input, init) => {
            resolveStaleFetch();
            await new Promise((r) => setTimeout(r, 25));
            return fetch(`${base}${String(input)}`, {
              method: (init?.method ?? "GET").toUpperCase(),
              cache: "no-store",
            });
          }) as typeof fetch,
        },
        staleKey
      );
      await staleFetchStarted;
      clearGen += 1;
      const staleOutcome = await stalePromise;
      assert.equal(staleOutcome.ok, false);
      assert.match(staleOutcome.message, /superseded or cleared/i);
      assert.equal(threads[0].turns.length, turnsBeforeStale);
      assert.ok(getClientEditEntry(staleKey) !== null);
      assert.equal(postCalls, 0);
    } finally {
      env.mockAgent = prevMock;
      resetClientEditSessionState();
      resetMockState();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
);

await testAsync(
  "F3P [79]: executeCheckEditStatus preserves unresolved entry/key on network error, HTTP 500, malformed JSON & mismatched payload; subsequent manual check succeeds",
  async () => {
    resetClientEditSessionState();
    const srcRef = { responseId: "resp_err_1", artifactId: "art_err_1", fileIndex: 1 };
    const convId = "conv_err_1";
    const editId = "edit_err_lookup_1";
    const key = buildClientEditIdentityKey({
      source: srcRef,
      conversationId: convId,
      prompt: "warm lighting",
    });
    acquireClientEditIdempotencyKey(key, "lt_err", () => "k_err_keep", {
      source: srcRef,
      conversationId: convId,
      prompt: "warm lighting",
    });
    markClientEditUncertain(key, editId, { error: "Initial 504" });

    let threads: LocalThread[] = [
      {
        localThreadId: "lt_err",
        conversationId: convId,
        title: "Err thread",
        createdAt: 1_000,
        updatedAt: 1_000,
        turns: [],
      },
    ];
    let postCalls = 0;

    const runWith = async (fn: typeof fetch) =>
      executeCheckEditStatus(
        {
          getClearResetGen: () => 0,
          getThreads: () => threads,
          commitThreads: (next) => {
            threads = next;
          },
          fetchImpl: (async (input, init) => {
            if ((init?.method ?? "GET").toUpperCase() === "POST") postCalls += 1;
            return fn(input, init);
          }) as typeof fetch,
        },
        key
      );

    // 1. Network error
    const rNet = await runWith(async () => {
      throw new TypeError("Failed to fetch");
    });
    assert.equal(rNet.ok, false);
    assert.equal(rNet.status, null);

    // 2. Unexpected HTTP 500
    const r500 = await runWith(
      async () =>
        new Response(JSON.stringify({ error: "Server fault", code: "internal" }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        })
    );
    assert.equal(r500.ok, false);
    assert.equal(r500.status, 500);

    // 3. Malformed JSON on 200
    const rBadJson = await runWith(
      async () => new Response("{not-json", { status: 200 })
    );
    assert.equal(rBadJson.ok, false);
    assert.equal(rBadJson.status, 200);

    // 4. Mismatched editId / conversationId / kind
    for (const badPayload of [
      { editId: "edit_OTHER", conversationId: convId, mode: "mock", snapshot: { id: "edit_OTHER", kind: "edit", conversationId: convId, source: srcRef, model: EDIT_MODEL_ID, status: "failed", phase: "finished", sequenceNumber: 2, outputText: "", artifacts: [], error: null, isMock: true, terminal: true } },
      { editId, conversationId: "conv_OTHER", mode: "mock", snapshot: { id: editId, kind: "edit", conversationId: "conv_OTHER", source: srcRef, model: EDIT_MODEL_ID, status: "failed", phase: "finished", sequenceNumber: 2, outputText: "", artifacts: [], error: null, isMock: true, terminal: true } },
      { editId, conversationId: convId, mode: "mock", snapshot: { id: editId, kind: "agent", conversationId: convId, source: srcRef, model: EDIT_MODEL_ID, status: "failed", phase: "finished", sequenceNumber: 2, outputText: "", artifacts: [], error: null, isMock: true, terminal: true } },
    ]) {
      const rBad = await runWith(
        async () =>
          new Response(JSON.stringify(badPayload), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })
      );
      assert.equal(rBad.ok, false);
      assert.match(rBad.message, /malformed or mismatched/i);
    }

    // Entry, editId, thread & idempotency key ALL preserved; never treated as failed edit!
    const preserved = getClientEditEntry(key)!;
    assert.equal(preserved.idempotencyKey, "k_err_keep");
    assert.equal(preserved.editId, editId);
    assert.equal(preserved.originatingLocalThreadId, "lt_err");
    assert.equal(preserved.checkingStatus, false);
    assert.equal(threads[0].turns.length, 0);
    assert.equal(postCalls, 0);

    // 5. Subsequent manual check succeeds
    const rOk = await runWith(
      async () =>
        new Response(
          JSON.stringify({
            editId,
            conversationId: convId,
            mode: "mock",
            snapshot: {
              id: editId,
              kind: "edit",
              conversationId: convId,
              source: srcRef,
              model: EDIT_MODEL_ID,
              status: "completed",
              phase: "finished",
              sequenceNumber: 3,
              outputText: "Recovered",
              artifacts: [],
              error: null,
              isMock: true,
              terminal: true,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
    );
    assert.equal(rOk.ok, true);
    assert.equal(getClientEditEntry(key), null);
    assert.equal(threads[0].turns.length, 1);
    assert.equal(threads[0].turns[0].snapshot?.outputText, "Recovered");
    assert.equal(postCalls, 0);
  }
);

await testAsync(
  "F3P [80]: hanging non-abortable GET /api/edits/:editId times out, releases guard, allows second check, ignores late response & protects newer check guard",
  async () => {
    resetClientEditSessionState();
    const srcRef = { responseId: "resp_hang_1", artifactId: "art_hang_1", fileIndex: 0 };
    const convId = "conv_hang_1";
    const editId = "edit_hang_1";
    const key = buildClientEditIdentityKey({
      source: srcRef,
      conversationId: convId,
      prompt: "hang test",
    });
    acquireClientEditIdempotencyKey(key, "lt_hang", () => "k_hang_1", {
      source: srcRef,
      conversationId: convId,
      prompt: "hang test",
    });
    markClientEditUncertain(key, editId, { error: "Lost POST" });

    let threads: LocalThread[] = [
      {
        localThreadId: "lt_hang",
        conversationId: convId,
        title: "Hang thread",
        createdAt: 1_000,
        updatedAt: 1_000,
        turns: [],
      },
    ];
    let postCalls = 0;
    let callIdx = 0;
    let resolveHangingAttempt1!: (res: Response) => void;
    let releaseAttempt2!: (res: Response) => void;
    let attempt2Started!: () => void;
    const attempt2StartedPromise = new Promise<void>((r) => {
      attempt2Started = r;
    });

    const fetchImpl: typeof fetch = async (_input, init) => {
      if ((init?.method ?? "GET").toUpperCase() === "POST") postCalls += 1;
      callIdx += 1;
      if (callIdx === 1) {
        // Deliberately ignores init.signal (non-abortable hanging fetch!)
        return new Promise<Response>((resolve) => {
          resolveHangingAttempt1 = resolve;
        });
      }
      attempt2Started();
      return new Promise<Response>((resolve) => {
        releaseAttempt2 = resolve;
      });
    };

    const deps = {
      getClearResetGen: () => 0,
      getThreads: () => threads,
      commitThreads: (next: LocalThread[]) => {
        threads = next;
      },
      fetchImpl,
      timeoutMs: 40,
    };

    // Attempt 1 times out even though fetch ignores AbortSignal
    const r1 = await executeCheckEditStatus(deps, key);
    assert.equal(r1.ok, false);
    assert.equal(r1.status, null);
    assert.match(r1.message, /timed out/i);
    assert.equal(getClientEditEntry(key)!.idempotencyKey, "k_hang_1");
    assert.equal(getClientEditEntry(key)!.editId, editId);
    assert.equal(getClientEditEntry(key)!.checkingStatus, false);

    // Start Attempt 2 (uses a longer timeout so Attempt 1 settles WHILE Attempt 2 holds the guard!)
    const p2 = executeCheckEditStatus({ ...deps, timeoutMs: 2_000 }, key);
    await attempt2StartedPromise;
    assert.equal(getClientEditEntry(key)!.checkingStatus, true);

    // Late response from Attempt 1 resolves with a FAILED terminal snapshot while Attempt 2 is active!
    resolveHangingAttempt1(
      new Response(
        JSON.stringify({
          editId,
          conversationId: convId,
          mode: "mock",
          snapshot: {
            id: editId,
            kind: "edit",
            conversationId: convId,
            source: srcRef,
            model: EDIT_MODEL_ID,
            status: "failed",
            phase: "finished",
            sequenceNumber: 2,
            outputText: "STALE FROM ATTEMPT 1",
            artifacts: [],
            error: { code: "stale", message: "STALE FROM ATTEMPT 1" },
            isMock: true,
            terminal: true,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );
    await new Promise((r) => setTimeout(r, 20));

    // Attempt 1 MUST NOT have mutated threads OR cleared Attempt 2's active guard!
    assert.equal(threads[0].turns.length, 0);
    assert.ok(getClientEditEntry(key) !== null);
    assert.equal(getClientEditEntry(key)!.checkingStatus, true);

    // Attempt 2 completes cleanly
    releaseAttempt2(
      new Response(
        JSON.stringify({
          editId,
          conversationId: convId,
          mode: "mock",
          snapshot: {
            id: editId,
            kind: "edit",
            conversationId: convId,
            source: srcRef,
            model: EDIT_MODEL_ID,
            status: "completed",
            phase: "finished",
            sequenceNumber: 3,
            outputText: "Attempt 2 winner",
            artifacts: [],
            error: null,
            isMock: true,
            terminal: true,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );
    const r2 = await p2;
    assert.equal(r2.ok, true);
    assert.equal(getClientEditEntry(key), null);
    assert.equal(threads[0].turns.length, 1);
    assert.equal(threads[0].turns[0].snapshot?.outputText, "Attempt 2 winner");
    assert.equal(postCalls, 0);

    // Direct token-scoped guard release check
    const tkKey = buildClientEditIdentityKey({
      source: srcRef,
      conversationId: convId,
      prompt: "token test",
    });
    acquireClientEditIdempotencyKey(tkKey, "lt_hang", () => "k_tk", {
      source: srcRef,
      conversationId: convId,
      prompt: "token test",
    });
    markClientEditUncertain(tkKey, "edit_tk_1");
    const tA = tryAcquireEditStatusCheckToken(tkKey)!;
    assert.ok(tA > 0);
    assert.equal(releaseEditStatusCheckToken(tkKey, tA - 1), false);
    assert.equal(isEditStatusCheckTokenCurrent(tkKey, tA), true);
    assert.equal(releaseEditStatusCheckToken(tkKey, tA), true);
    assert.equal(isEditStatusCheckTokenCurrent(tkKey, tA), false);
    resetClientEditSessionState();
  }
);

await testAsync(
  "F3P [81]: 410 edit_unavailable on POST /api/edits and GET /api/edits/:editId preserves unresolved entry/key and prevents silent fresh key",
  async () => {
    resetClientEditSessionState();
    const srcRef = { responseId: "resp_410", artifactId: "art_410", fileIndex: 0 };
    const convId = "conv_410";
    const prompt = "add warm glow";
    const key = buildClientEditIdentityKey({ source: srcRef, conversationId: convId, prompt });
    const seenKeys: string[] = [];
    let postStatus = 410;
    let getCalls = 0;

    const editDeps = {
      health: {
        ok: true as const,
        mode: "mock" as const,
        falKeyConfigured: false,
        mockEditEnabled: true,
      },
      getActiveLocalThreadId: () => "lt_410",
      getClearResetGen: () => 0,
      getThreads: () => [
        {
          localThreadId: "lt_410",
          conversationId: convId,
          title: "410 thread",
          createdAt: 1_000,
          updatedAt: 1_000,
          turns: [],
        },
      ],
      commitThreads: noop,
      openStream: noop,
      createIdempotencyKey: () => `k_gen_${seenKeys.length + 1}`,
      fetchImpl: (async (_url, init) => {
        const hdrs = new Headers(init?.headers);
        seenKeys.push(hdrs.get("Idempotency-Key") ?? "");
        return new Response(
          JSON.stringify({
            error: "Edit evicted",
            code: "edit_unavailable",
            editId: "edit_evicted_410",
          }),
          { status: postStatus, headers: { "Content-Type": "application/json" } }
        );
      }) as typeof fetch,
    };

    // 1. POST /api/edits returns 410 edit_unavailable -> MUST preserve key & mark unavailable!
    const rPost1 = await executeEditSubmission(editDeps, {
      source: srcRef,
      conversationId: convId,
      prompt,
    });
    assert.equal(rPost1.ok, false);
    const heldAfterPost = getClientEditEntry(key)!;
    assert.ok(heldAfterPost !== null);
    assert.equal(heldAfterPost.idempotencyKey, "k_gen_1");
    assert.equal(heldAfterPost.editId, "edit_evicted_410");
    assert.equal(heldAfterPost.unavailable, true);

    // 2. Subsequent submission attempt for same logical edit MUST be blocked BEFORE POST (no silent resubmit!)
    const rPost2 = await executeEditSubmission(editDeps, {
      source: srcRef,
      conversationId: convId,
      prompt,
    });
    assert.equal(rPost2.ok, false);
    assert.match(rPost2.error ?? "", /may have executed/i);
    assert.deepEqual(seenKeys, ["k_gen_1"]);

    // 3. GET /api/edits/:editId returns 410 edit_unavailable -> MUST keep entry/key & state does not prove non-execution
    const rGet410 = await executeCheckEditStatus(
      {
        getClearResetGen: () => 0,
        getThreads: editDeps.getThreads,
        commitThreads: noop,
        fetchImpl: (async (_url, init) => {
          assert.equal((init?.method ?? "GET").toUpperCase(), "GET");
          getCalls += 1;
          return new Response(
            JSON.stringify({ error: "Evicted", code: "edit_unavailable" }),
            { status: 410, headers: { "Content-Type": "application/json" } }
          );
        }) as typeof fetch,
      },
      key
    );
    assert.equal(rGet410.ok, false);
    assert.equal(rGet410.status, 410);
    assert.equal(getCalls, 1);
    assert.match(rGet410.message, /does not prove the edit never executed/i);
    const heldAfterGet = getClientEditEntry(key)!;
    assert.ok(heldAfterGet !== null);
    assert.equal(heldAfterGet.idempotencyKey, "k_gen_1");
    assert.equal(heldAfterGet.unavailable, true);
    assert.equal(getAllUnresolvedEdits().length, 1);
    resetClientEditSessionState();
  }
);

await testAsync(
  "F3P [82]: executeCheckUnresolvedChatStatus preserves unresolved chat entry on malformed 200 payload",
  async () => {
    resetChatClientSessionState();
    registerPendingChat({
      idempotencyKey: "k_chat_bad200",
      originatingLocalThreadId: "lt_chat_bad",
      normalizedPrompt: "Bad 200 check",
      normalizedConversationId: null,
      expectedMode: "mock",
      baselineInstanceId: "inst-1",
      attemptStartedMonoMs: 1_000,
    });
    markChatUncertain("k_chat_bad200", {
      error: "Uncertain",
      responseId: "resp_chat_bad",
      statusLookupAvailable: true,
      retryAllowed: false,
    });
    let postCalls = 0;
    const res = await executeCheckUnresolvedChatStatus(
      {
        getHealth: () => ({
          ok: true,
          mode: "mock",
          falKeyConfigured: false,
          serverInstanceId: "inst-1",
        }),
        getHealthMode: () => "mock",
        getActiveLocalThreadId: () => "lt_chat_bad",
        getThreads: () => [createDraftThread("lt_chat_bad", 1_000)],
        commitThreads: noop,
        openStream: noop,
        setThreadSubmitError: noop,
        clearThreadSubmitError: noop,
        fetchImpl: (async (_url, init) => {
          if ((init?.method ?? "GET").toUpperCase() === "POST") postCalls += 1;
          return new Response(
            JSON.stringify({
              responseId: "resp_chat_bad",
              conversationId: "conv_x",
              mode: "mock",
              snapshot: { id: "resp_WRONG_ID" },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }) as typeof fetch,
      },
      "k_chat_bad200"
    );
    assert.equal(res.ok, false);
    assert.equal(res.status, 200);
    assert.match(res.message, /unexpected response payload/i);
    assert.ok(getPendingChat("k_chat_bad200") !== null);
    assert.equal(postCalls, 0);
    resetChatClientSessionState();
  }
);

test("F3P [83]: static SSR markup for Composer footer/role=alert, ThreadSwitcher hydrationPausedReason live regions & TurnItem edit-recovery button gating", () => {
  // Static markup assertions only — NOT browser interaction tests.
  const composerHtml = renderToStaticMarkup(
    React.createElement(Composer, {
      value: "",
      onChange: noop,
      onSubmit: noop,
      isSubmitting: false,
      submitError: "Submission failed safely",
      followUpChips: [],
      onChipClick: noop,
    })
  );
  assert.match(composerHtml, /CREOVA · Image studio prototype/);
  assert.doesNotMatch(composerHtml, /Tier 1 · Image generation prototype/);
  assert.match(composerHtml, /role="alert"[^>]*>[\s\S]*?Submission failed safely/);

  for (const reason of [
    "missing_api_key",
    "health_unavailable",
    "rate_limited",
    "service_unavailable",
  ] as const) {
    const html = renderToStaticMarkup(
      React.createElement(ThreadSwitcher, {
        threads: [createDraftThread("lt_hp", 1)],
        activeLocalThreadId: "lt_hp",
        storageWarning: null,
        hydrationPausedReason: reason,
        onSelectThread: noop,
        onNewThread: noop,
        onClearLocalThreads: noop,
      })
    );
    assert.match(html, /role="status" aria-live="polite"/);
  }

  // TurnItem edit-recovery UI: shows Check edit status ONLY when editId is non-null
  resetClientEditSessionState();
  const srcWithId = { responseId: "resp_ui_edit", artifactId: "art_ui_1", fileIndex: 1 };
  const srcNoId = { responseId: "resp_ui_edit", artifactId: "art_ui_1", fileIndex: 2 };
  const kWithId = buildClientEditIdentityKey({
    source: srcWithId,
    conversationId: "conv_ui",
    prompt: "with id",
  });
  acquireClientEditIdempotencyKey(kWithId, "lt_ui", () => "k_ui_1", {
    source: srcWithId,
    conversationId: "conv_ui",
    prompt: "with id",
  });
  markClientEditUncertain(kWithId, "edit_ui_known", { error: "504 timed out" });

  const kNoId = buildClientEditIdentityKey({
    source: srcNoId,
    conversationId: "conv_ui",
    prompt: "no id",
  });
  acquireClientEditIdempotencyKey(kNoId, "lt_ui", () => "k_ui_2", {
    source: srcNoId,
    conversationId: "conv_ui",
    prompt: "no id",
  });
  markClientEditUncertain(kNoId, null, { error: "Network drop" });

  assert.equal(getUnresolvedEditsForSource("resp_ui_edit", "art_ui_1", 1).length, 1);
  assert.equal(getUnresolvedEditsForSource("resp_ui_edit", "art_ui_1", 2).length, 1);

  const turnHtml = renderToStaticMarkup(
    React.createElement(TurnItem, {
      turn: makeTurn({
        responseId: "resp_ui_edit",
        conversationId: "conv_ui",
        mode: "mock",
        snapshot: makeSnapshot({
          id: "resp_ui_edit",
          conversationId: "conv_ui",
          status: "completed",
          phase: "finished",
          terminal: true,
          waitingForInput: false,
          isMock: true,
          artifacts: [
            {
              id: "art_ui_1",
              kind: "media",
              mediaType: "image",
              files: [
                { role: "meta", url: "https://cdn.example.test/m.json", mimeType: "application/json", urlExpiresAt: null },
                { role: "output", url: "https://cdn.example.test/1.png", mimeType: "image/png", urlExpiresAt: null },
                { role: "output", url: "https://cdn.example.test/2.png", mimeType: "image/png", urlExpiresAt: null },
              ],
            },
          ],
        }),
      }),
      currentMode: "mock",
      mockEditEnabled: true,
      submissions: {},
      isReconciling: false,
      onSubmitAnswer: async () => false,
      onSubmitEdit: async () => ({ ok: true }),
      onReconcile: noop,
      onReconnect: noop,
    })
  );
  // Exactly one Check edit status button (for card with editId) and one honest no-ID notice
  const btnMatches = turnHtml.match(/Check edit status/g) ?? [];
  assert.equal(btnMatches.length, 1);
  assert.match(turnHtml, /No edit ID is available for status lookup/);
  resetClientEditSessionState();
});

await testAsync(
  "F3P [84]: unavailable edit (404/410) is blocked before POST even after server retention expiry; unrelated edit still allowed",
  async () => {
    resetClientEditSessionState();
    const srcRef = { responseId: "resp_exp_1", artifactId: "art_exp_1", fileIndex: 2 };
    const convId = "conv_exp_1";
    const prompt = "add dramatic rim light";
    const key = buildClientEditIdentityKey({ source: srcRef, conversationId: convId, prompt });

    let postCalls = 0;
    let getCalls = 0;
    let createdKeys = 0;
    let serverExpired = false;
    const threads: LocalThread[] = [
      {
        localThreadId: "lt_exp",
        conversationId: convId,
        title: "Expiry thread",
        createdAt: 1_000,
        updatedAt: 1_000,
        turns: [],
      },
    ];

    const editDeps = {
      health: {
        ok: true as const,
        mode: "mock" as const,
        falKeyConfigured: false,
        mockEditEnabled: true,
      },
      getActiveLocalThreadId: () => "lt_exp",
      getClearResetGen: () => 0,
      getThreads: () => threads,
      commitThreads: noop,
      openStream: noop,
      createIdempotencyKey: () => `k_exp_${++createdKeys}`,
      fetchImpl: (async (_url, init) => {
        postCalls += 1;
        if (serverExpired) {
          // Simulates server having purged expired idempotency record/tombstone
          return new Response(
            JSON.stringify({
              editId: "edit_DUP_SHOULD_NEVER_EXIST",
              conversationId: convId,
              source: srcRef,
              model: EDIT_MODEL_ID,
              mode: "mock",
              deduplicated: false,
            }),
            { status: 202, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({
            error: "Timed out waiting for dispatch confirmation",
            code: "edit_uncertain",
            editId: "edit_exp_known",
          }),
          { status: 504, headers: { "Content-Type": "application/json" } }
        );
      }) as typeof fetch,
    };

    // 1. Initial POST returns 504 edit_uncertain with known editId
    const r1 = await executeEditSubmission(editDeps, { source: srcRef, conversationId: convId, prompt });
    assert.equal(r1.ok, false);
    assert.equal(postCalls, 1);
    assert.equal(createdKeys, 1);

    // 2. Status check returns 404 (not found / evicted) -> marks unavailable, keeps entry/key/editId
    const rGet404 = await executeCheckEditStatus(
      {
        getClearResetGen: () => 0,
        getThreads: () => threads,
        commitThreads: noop,
        fetchImpl: (async (_url, init) => {
          assert.equal((init?.method ?? "GET").toUpperCase(), "GET");
          getCalls += 1;
          return new Response(
            JSON.stringify({ error: "Not found", code: "edit_not_found" }),
            { status: 404, headers: { "Content-Type": "application/json" } }
          );
        }) as typeof fetch,
      },
      key
    );
    assert.equal(rGet404.ok, false);
    assert.equal(rGet404.status, 404);
    assert.equal(getCalls, 1);
    const heldAfter404 = getClientEditEntry(key)!;
    assert.equal(heldAfter404.idempotencyKey, "k_exp_1");
    assert.equal(heldAfter404.editId, "edit_exp_known");
    assert.equal(heldAfter404.unavailable, true);
    assert.equal(heldAfter404.originatingLocalThreadId, "lt_exp");

    // 3. Server retention expires (would accept a fresh 202 POST!) -> client MUST block BEFORE POST!
    serverExpired = true;
    const rBlocked = await executeEditSubmission(editDeps, {
      source: srcRef,
      conversationId: convId,
      prompt,
    });
    assert.equal(rBlocked.ok, false);
    assert.match(rBlocked.error ?? "", /may have executed/i);
    assert.match(rBlocked.error ?? "", /cannot currently be established/i);
    assert.equal(postCalls, 1); // POST NEVER reached expired server!
    assert.equal(createdKeys, 1); // No replacement key generated!
    const stillHeld = getClientEditEntry(key)!;
    assert.equal(stillHeld.idempotencyKey, "k_exp_1");
    assert.equal(stillHeld.editId, "edit_exp_known");
    assert.equal(stillHeld.unavailable, true);

    // 4. Another manual status check remains possible when editId is known
    const rGetRetry = await executeCheckEditStatus(
      {
        getClearResetGen: () => 0,
        getThreads: () => threads,
        commitThreads: noop,
        fetchImpl: (async () =>
          new Response(JSON.stringify({ error: "Evicted", code: "edit_unavailable" }), {
            status: 410,
            headers: { "Content-Type": "application/json" },
          })) as typeof fetch,
      },
      key
    );
    assert.equal(rGetRetry.status, 410);
    assert.equal(getClientEditEntry(key)!.idempotencyKey, "k_exp_1");

    // 5. No-editId 410 blocks resubmission AND performs zero ID-based status lookups
    const noIdPrompt = "no id 410 prompt";
    const noIdKey = buildClientEditIdentityKey({
      source: srcRef,
      conversationId: convId,
      prompt: noIdPrompt,
    });
    let noIdPosts = 0;
    const noIdRes1 = await executeEditSubmission(
      {
        ...editDeps,
        fetchImpl: (async () => {
          noIdPosts += 1;
          return new Response(
            JSON.stringify({ error: "Evicted without ID", code: "edit_unavailable" }),
            { status: 410, headers: { "Content-Type": "application/json" } }
          );
        }) as typeof fetch,
      },
      { source: srcRef, conversationId: convId, prompt: noIdPrompt }
    );
    assert.equal(noIdRes1.ok, false);
    assert.equal(noIdPosts, 1);
    assert.equal(getClientEditEntry(noIdKey)!.editId, null);
    assert.equal(getClientEditEntry(noIdKey)!.unavailable, true);

    const noIdRes2 = await executeEditSubmission(editDeps, {
      source: srcRef,
      conversationId: convId,
      prompt: noIdPrompt,
    });
    assert.equal(noIdRes2.ok, false);
    assert.equal(postCalls, 1); // Still blocked before POST!

    let noIdGets = 0;
    const noIdLookup = await executeCheckEditStatus(
      {
        getClearResetGen: () => 0,
        getThreads: () => threads,
        commitThreads: noop,
        fetchImpl: (async () => {
          noIdGets += 1;
          throw new Error("Must not lookup without editId");
        }) as typeof fetch,
      },
      noIdKey
    );
    assert.equal(noIdLookup.ok, false);
    assert.equal(noIdGets, 0);

    // 6. Different exact prompt (unrelated logical edit) is NOT blocked
    let otherPosts = 0;
    const rOther = await executeEditSubmission(
      {
        ...editDeps,
        fetchImpl: (async () => {
          otherPosts += 1;
          return new Response(
            JSON.stringify({
              editId: "edit_other_ok",
              conversationId: convId,
              source: srcRef,
              model: EDIT_MODEL_ID,
              mode: "mock",
              deduplicated: false,
            }),
            { status: 202, headers: { "Content-Type": "application/json" } }
          );
        }) as typeof fetch,
      },
      { source: srcRef, conversationId: convId, prompt: "completely different prompt" }
    );
    assert.equal(rOther.ok, true);
    assert.equal(otherPosts, 1);
    assert.equal(getClientEditEntry(key)!.unavailable, true);
    resetClientEditSessionState();
  }
);

await testAsync(
  "F3P [85]: unavailable edit protection survives thread switch, hook remount & routine cleanup; key-scoped guards prevent stale clearing",
  async () => {
    resetClientEditSessionState();
    const srcRef = { responseId: "resp_lc_1", artifactId: "art_lc_1", fileIndex: 0 };
    const convId = "conv_lc_1";
    const prompt = "lifecycle edit";
    const key = buildClientEditIdentityKey({ source: srcRef, conversationId: convId, prompt });

    acquireClientEditIdempotencyKey(key, "lt_lc_a", () => "k_lc_old", {
      source: srcRef,
      conversationId: convId,
      prompt,
    });
    markClientEditUncertain(key, "edit_lc_1", { error: "410 evicted", unavailable: true });

    // 1. Simulate hook unmount/remount via checker unregister + re-register
    const unreg1 = registerEditStatusChecker(async () => ({ ok: false, status: null, message: "old" }));
    unreg1(); // routine unmount cleanup
    const unreg2 = registerEditStatusChecker(async () => ({ ok: false, status: null, message: "new" }));

    // 2. Switch active thread away and back -> entry preserved, POST blocked on both threads
    let activeThreadId = "lt_lc_b";
    let postCalls = 0;
    const deps = {
      health: {
        ok: true as const,
        mode: "mock" as const,
        falKeyConfigured: false,
        mockEditEnabled: true,
      },
      getActiveLocalThreadId: () => activeThreadId,
      getClearResetGen: () => 0,
      getThreads: () => [
        { localThreadId: "lt_lc_a", conversationId: convId, title: "A", createdAt: 1, updatedAt: 1, turns: [] },
        { localThreadId: "lt_lc_b", conversationId: convId, title: "B", createdAt: 1, updatedAt: 1, turns: [] },
      ],
      commitThreads: noop,
      openStream: noop,
      createIdempotencyKey: () => "k_SHOULD_NOT_BE_CREATED",
      fetchImpl: (async () => {
        postCalls += 1;
        throw new Error("POST must not run");
      }) as typeof fetch,
    };

    const rThreadB = await executeEditSubmission(deps, { source: srcRef, conversationId: convId, prompt });
    assert.equal(rThreadB.ok, false);
    assert.equal(postCalls, 0);
    activeThreadId = "lt_lc_a";
    const rThreadA = await executeEditSubmission(deps, { source: srcRef, conversationId: convId, prompt });
    assert.equal(rThreadA.ok, false);
    assert.equal(postCalls, 0);
    assert.equal(getClientEditEntry(key)!.idempotencyKey, "k_lc_old");
    assert.equal(getClientEditEntry(key)!.originatingLocalThreadId, "lt_lc_a");
    unreg2();

    // 3. Explicit reset clears session state (page-session contract), then a new operation gets a new key;
    //    stale key-scoped clear/mark from the old key MUST NOT affect the newer operation!
    resetClientEditSessionState();
    assert.equal(getClientEditEntry(key), null);
    acquireClientEditIdempotencyKey(key, "lt_lc_a", () => "k_lc_new", {
      source: srcRef,
      conversationId: convId,
      prompt,
    });
    assert.equal(clearClientEditKey(key, "k_lc_old"), false);
    assert.equal(
      markClientEditUncertain(key, "edit_stale", {
        error: "stale overwrite",
        expectedIdempotencyKey: "k_lc_old",
      }),
      false
    );
    const newer = getClientEditEntry(key)!;
    assert.equal(newer.idempotencyKey, "k_lc_new");
    assert.equal(newer.editId, null);
    assert.equal(newer.status, "submitting");

    // 4. Static check: no durable browser storage in editClientState.ts; clearLocalThreads never resets unresolved edit state
    const editStateSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/lib/editClientState.ts"),
      "utf8"
    );
    const editStateCode = editStateSrc.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    assert.equal(/\blocalStorage\b/.test(editStateCode), false);
    assert.equal(/\bsessionStorage\b/.test(editStateCode), false);
    assert.equal(/\bindexedDB\b/.test(editStateCode), false);
    const hookSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/hooks/useAgentChat.ts"),
      "utf8"
    );
    const clearStart = hookSrc.indexOf("const clearLocalThreads =");
    const clearBody = hookSrc.slice(clearStart, hookSrc.indexOf("}, [applyStorageWarning", clearStart));
    assert.equal(clearBody.includes("resetClientEditSessionState"), false);
    resetClientEditSessionState();
  }
);

await testAsync(
  "F3P [86]: executeCheckEditStatus rejects malformed nested artifacts/files/error/status-phase-terminal payloads and recovers on subsequent valid response",
  async () => {
    resetClientEditSessionState();
    const srcRef = { responseId: "resp_mf_1", artifactId: "art_mf_1", fileIndex: 1 };
    const convId = "conv_mf_1";
    const editId = "edit_mf_1";
    const key = buildClientEditIdentityKey({
      source: srcRef,
      conversationId: convId,
      prompt: "validate nested snapshot",
    });
    acquireClientEditIdempotencyKey(key, "lt_mf", () => "k_mf_1", {
      source: srcRef,
      conversationId: convId,
      prompt: "validate nested snapshot",
    });
    markClientEditUncertain(key, editId, { error: "Uncertain 504" });

    let threads: LocalThread[] = [
      { localThreadId: "lt_mf", conversationId: convId, title: "MF", createdAt: 1, updatedAt: 1, turns: [] },
    ];
    let postCalls = 0;

    const mkSnap = (overrides: Record<string, unknown> = {}) => ({
      id: editId,
      kind: "edit",
      conversationId: convId,
      source: srcRef,
      model: EDIT_MODEL_ID,
      status: "completed",
      phase: "finished",
      sequenceNumber: 3,
      outputText: "Done",
      artifacts: [
        {
          id: "art_out_1",
          kind: "media",
          mediaType: "image",
          files: [
            {
              role: "output",
              url: "https://cdn.example.test/out.png",
              mimeType: "image/png",
              urlExpiresAt: null,
            },
          ],
        },
      ],
      error: null,
      isMock: true,
      terminal: true,
      ...overrides,
    });

    const badPayloads: Array<[string, Record<string, unknown>]> = [
      ["null artifact entry", { artifacts: [null] }],
      ["artifact missing files array", { artifacts: [{ id: "a1", kind: "media" }] }],
      ["artifact missing id", { artifacts: [{ id: "", kind: "media", files: [] }] }],
      ["artifact invalid kind", { artifacts: [{ id: "a1", kind: "unknown", files: [] }] }],
      ["artifact invalid mediaType", { artifacts: [{ id: "a1", kind: "media", mediaType: "pdf", files: [] }] }],
      ["null file entry", { artifacts: [{ id: "a1", kind: "media", files: [null] }] }],
      ["file missing mimeType", { artifacts: [{ id: "a1", kind: "media", files: [{ role: "output", url: "https://cdn.example.test/a.png", urlExpiresAt: null }] }] }],
      ["file non-string mimeType", { artifacts: [{ id: "a1", kind: "media", files: [{ role: "output", url: "https://cdn.example.test/a.png", mimeType: 42, urlExpiresAt: null }] }] }],
      ["file empty url", { artifacts: [{ id: "a1", kind: "media", files: [{ role: "output", url: "", mimeType: "image/png", urlExpiresAt: null }] }] }],
      ["file non-string role", { artifacts: [{ id: "a1", kind: "media", files: [{ role: 123, url: "https://cdn.example.test/a.png", mimeType: "image/png", urlExpiresAt: null }] }] }],
      ["file non-string urlExpiresAt", { artifacts: [{ id: "a1", kind: "media", files: [{ role: "output", url: "https://cdn.example.test/a.png", mimeType: "image/png", urlExpiresAt: 12345 }] }] }],
      ["malformed error object", { status: "failed", error: { code: "e" } }],
      ["non-boolean isMock", { isMock: "true" }],
      ["completed with phase running", { status: "completed", phase: "running", terminal: true }],
      ["completed with terminal false", { status: "completed", phase: "finished", terminal: false }],
      ["queued with phase finished", { status: "queued", phase: "finished", terminal: false }],
      ["in_progress with terminal true", { status: "in_progress", phase: "running", terminal: true }],
    ];

    for (const [label, overrides] of badPayloads) {
      const res = await executeCheckEditStatus(
        {
          getClearResetGen: () => 0,
          getThreads: () => threads,
          commitThreads: (next) => {
            threads = next;
          },
          fetchImpl: (async (_url, init) => {
            if ((init?.method ?? "GET").toUpperCase() === "POST") postCalls += 1;
            return new Response(
              JSON.stringify({
                editId,
                conversationId: convId,
                mode: "mock",
                snapshot: mkSnap(overrides),
              }),
              { status: 200, headers: { "Content-Type": "application/json" } }
            );
          }) as typeof fetch,
        },
        key
      );
      assert.equal(res.ok, false, `Expected rejection for: ${label}`);
      assert.match(res.message, /malformed or mismatched/i, `Wrong message for: ${label}`);
      assert.equal(threads[0].turns.length, 0, `Turn created for: ${label}`);
      const held = getClientEditEntry(key)!;
      assert.equal(held.idempotencyKey, "k_mf_1", `Key lost for: ${label}`);
      assert.equal(held.editId, editId, `editId lost for: ${label}`);
    }
    assert.equal(postCalls, 0);

    // Valid snapshot with omitted optional mediaType & urlExpiresAt MUST succeed
    const okRes = await executeCheckEditStatus(
      {
        getClearResetGen: () => 0,
        getThreads: () => threads,
        commitThreads: (next) => {
          threads = next;
        },
        fetchImpl: (async () =>
          new Response(
            JSON.stringify({
              editId,
              conversationId: convId,
              mode: "mock",
              snapshot: mkSnap({
                artifacts: [
                  {
                    id: "art_out_opt",
                    kind: "media",
                    files: [
                      {
                        role: "output",
                        url: "https://cdn.example.test/ok.png",
                        mimeType: "image/png",
                      },
                    ],
                  },
                ],
              }),
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          )) as typeof fetch,
      },
      key
    );
    assert.equal(okRes.ok, true);
    assert.equal(threads[0].turns.length, 1);
    assert.equal(getClientEditEntry(key), null);
    assert.equal(postCalls, 0);
  }
);

await testAsync(
  "F3P [87]: executeCheckEditStatus rejects structurally valid terminal snapshots with mismatched editId, conversationId or original source fileIndex",
  async () => {
    resetClientEditSessionState();
    const srcRef = { responseId: "resp_id_1", artifactId: "art_id_1", fileIndex: 2 };
    const convId = "conv_id_1";
    const editId = "edit_expected_1";
    const key = buildClientEditIdentityKey({
      source: srcRef,
      conversationId: convId,
      prompt: "identity check",
    });
    acquireClientEditIdempotencyKey(key, "lt_id", () => "k_id_1", {
      source: srcRef,
      conversationId: convId,
      prompt: "identity check",
    });
    markClientEditUncertain(key, editId, { error: "504 uncertain" });

    let threads: LocalThread[] = [
      { localThreadId: "lt_id", conversationId: convId, title: "ID", createdAt: 1, updatedAt: 1, turns: [] },
    ];
    let postCalls = 0;

    const mkValidBody = (overrides: {
      editId?: string;
      conversationId?: string;
      source?: { responseId: string; artifactId: string; fileIndex: number };
    }) => {
      const eId = overrides.editId ?? editId;
      const cId = overrides.conversationId ?? convId;
      const src = overrides.source ?? srcRef;
      return {
        editId: eId,
        conversationId: cId,
        mode: "mock",
        snapshot: {
          id: eId,
          kind: "edit",
          conversationId: cId,
          source: src,
          model: EDIT_MODEL_ID,
          status: "completed",
          phase: "finished",
          sequenceNumber: 3,
          outputText: "Structurally valid",
          artifacts: [
            {
              id: "art_valid",
              kind: "media",
              mediaType: "image",
              files: [
                {
                  role: "output",
                  url: "https://cdn.example.test/valid.png",
                  mimeType: "image/png",
                  urlExpiresAt: null,
                },
              ],
            },
          ],
          error: null,
          isMock: true,
          terminal: true,
        },
      };
    };

    const mismatches: Array<[string, Record<string, unknown>]> = [
      ["different editId", mkValidBody({ editId: "edit_OTHER_999" })],
      ["different conversationId", mkValidBody({ conversationId: "conv_OTHER" })],
      ["different source.responseId", mkValidBody({ source: { ...srcRef, responseId: "resp_OTHER" } })],
      ["different source.artifactId", mkValidBody({ source: { ...srcRef, artifactId: "art_OTHER" } })],
      ["display fileIndex 0 instead of original 2", mkValidBody({ source: { ...srcRef, fileIndex: 0 } })],
    ];

    for (const [label, body] of mismatches) {
      const res = await executeCheckEditStatus(
        {
          getClearResetGen: () => 0,
          getThreads: () => threads,
          commitThreads: (next) => {
            threads = next;
          },
          fetchImpl: (async (_url, init) => {
            if ((init?.method ?? "GET").toUpperCase() === "POST") postCalls += 1;
            return new Response(JSON.stringify(body), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            });
          }) as typeof fetch,
        },
        key
      );
      assert.equal(res.ok, false, `Expected rejection for: ${label}`);
      assert.equal(threads[0].turns.length, 0, `Turn attached for: ${label}`);
      const held = getClientEditEntry(key)!;
      assert.equal(held.editId, editId, `editId altered for: ${label}`);
      assert.equal(held.idempotencyKey, "k_id_1", `Key altered for: ${label}`);
    }
    assert.equal(postCalls, 0);

    // Matching identity with original fileIndex 2 succeeds
    const resOk = await executeCheckEditStatus(
      {
        getClearResetGen: () => 0,
        getThreads: () => threads,
        commitThreads: (next) => {
          threads = next;
        },
        fetchImpl: (async () =>
          new Response(JSON.stringify(mkValidBody({})), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          })) as typeof fetch,
      },
      key
    );
    assert.equal(resOk.ok, true);
    assert.equal(threads[0].turns.length, 1);
    assert.equal(threads[0].turns[0].sourceFileIndex, 2);
    assert.equal(getClientEditEntry(key), null);
    assert.equal(postCalls, 0);
  }
);

test("F3P [88]: markStreamsClosedForThreadSwitch restores stream recovery eligibility on selectThread/startNewThread without touching terminal/paused/error turns", () => {
  // Pure helper assertions — actual EventSource lifecycle is verified separately in browser.
  const mockHealth = { ok: true as const, mode: "mock" as const, falKeyConfigured: false };
  const activeRunTurn = makeTurn({
    responseId: "resp_run_sw",
    conversationId: "conv_sw_a",
    mode: "mock",
    streamClosed: false,
    streamError: null,
    hydrationState: "hydrated",
    snapshot: makeSnapshot({
      id: "resp_run_sw",
      conversationId: "conv_sw_a",
      status: "in_progress",
      phase: "running",
      terminal: false,
      waitingForInput: false,
    }),
  });
  const nullSnapTurn = makeTurn({
    responseId: "resp_null_sw",
    conversationId: "conv_sw_a",
    mode: "mock",
    streamClosed: false,
    streamError: null,
    hydrationState: "hydrated",
    snapshot: null,
    lastKnownTerminal: false,
  });
  const termTurn = makeTurn({
    responseId: "resp_term_sw",
    conversationId: "conv_sw_a",
    mode: "mock",
    streamClosed: false,
    streamError: null,
    hydrationState: "hydrated",
    snapshot: makeSnapshot({
      id: "resp_term_sw",
      conversationId: "conv_sw_a",
      status: "completed",
      phase: "finished",
      terminal: true,
      waitingForInput: false,
    }),
  });
  const pausedTurn = makeTurn({
    responseId: "resp_wait_sw",
    conversationId: "conv_sw_a",
    mode: "mock",
    streamClosed: false,
    streamError: null,
    hydrationState: "hydrated",
    snapshot: makeSnapshot({
      id: "resp_wait_sw",
      conversationId: "conv_sw_a",
      status: "in_progress",
      phase: "waiting_for_input",
      terminal: false,
      waitingForInput: true,
    }),
  });
  const pendingSubTurn = makeTurn({
    responseId: "resp_ps_sw",
    conversationId: "conv_sw_a",
    mode: "mock",
    streamClosed: false,
    streamError: null,
    hydrationState: "hydrated",
    snapshot: makeSnapshot({
      id: "resp_ps_sw",
      conversationId: "conv_sw_a",
      status: "in_progress",
      phase: "waiting_for_input",
      terminal: false,
      waitingForInput: true,
      pendingSubmission: {
        inputRequestId: "inp_1",
        action: "retry_input",
        error: { code: "pending", message: "Pending" },
      },
    }),
  });

  const threads: LocalThread[] = [
    {
      localThreadId: "lt_sw_a",
      conversationId: "conv_sw_a",
      title: "A",
      createdAt: 1,
      updatedAt: 1,
      turns: [activeRunTurn, nullSnapTurn, termTurn, pausedTurn, pendingSubTurn],
    },
    createDraftThread("lt_sw_b", 2),
  ];

  // Before marking closed: planActiveThreadStreamResumes skips resp_run_sw!
  assert.deepEqual(planActiveThreadStreamResumes(threads[0], mockHealth), []);

  // Switch away closes all active streams
  const switched = markStreamsClosedForThreadSwitch(threads, [
    "resp_run_sw",
    "resp_null_sw",
    "resp_term_sw",
    "resp_wait_sw",
    "resp_ps_sw",
  ]);
  assert.equal(switched.changed, true);

  const threadA = switched.threads[0];
  // Active running turn: eligible for SSE resume, no misleading streamError
  assert.equal(threadA.turns[0].streamClosed, true);
  assert.equal(threadA.turns[0].streamError, null);
  assert.deepEqual(planActiveThreadStreamResumes(threadA, mockHealth), ["resp_run_sw"]);

  // Null-snapshot turn: hydrationState reset to "idle" so returning reconciles via GET (zero POST)
  assert.equal(threadA.turns[1].streamClosed, true);
  assert.equal(threadA.turns[1].hydrationState, "idle");
  assert.deepEqual(planThreadHydration(threadA, mockHealth).autoQueue, ["resp_null_sw"]);

  // Terminal turn untouched & NOT resumed
  assert.equal(threadA.turns[2].streamClosed, false);
  // Paused waiting_for_input & pendingSubmission NOT resumed by planActiveThreadStreamResumes
  assert.equal(
    planActiveThreadStreamResumes(threadA, mockHealth).includes("resp_wait_sw"),
    false
  );
  assert.equal(
    planActiveThreadStreamResumes(threadA, mockHealth).includes("resp_ps_sw"),
    false
  );
  // Thread B untouched
  assert.equal(switched.threads[1].turns.length, 0);

  // Repeated switch is idempotent (no duplicate work)
  const switchedAgain = markStreamsClosedForThreadSwitch(switched.threads, [
    "resp_run_sw",
    "resp_null_sw",
  ]);
  assert.equal(switchedAgain.changed, false);

  // Static caller verification: selectThread & startNewThread use closeStreamsForThreadSwitch;
  // unmount & clearLocalThreads continue using closeAllStreams.
  const hookSrc = fs.readFileSync(
    path.resolve(process.cwd(), "src/hooks/useAgentChat.ts"),
    "utf8"
  );
  const selectBody = hookSrc.slice(
    hookSrc.indexOf("const selectThread ="),
    hookSrc.indexOf("const startNewThread =")
  );
  const newBody = hookSrc.slice(
    hookSrc.indexOf("const startNewThread ="),
    hookSrc.indexOf("const clearLocalThreads =")
  );
  const clearBody = hookSrc.slice(
    hookSrc.indexOf("const clearLocalThreads ="),
    hookSrc.indexOf("}, [applyStorageWarning")
  );
  assert.match(selectBody, /closeStreamsForThreadSwitch\(\)/);
  assert.match(newBody, /closeStreamsForThreadSwitch\(\)/);
  assert.match(clearBody, /closeAllStreams\(\)/);
  assert.equal(clearBody.includes("closeStreamsForThreadSwitch"), false);
  assert.equal(
    canOpenStreamForTurn({
      turn: threadA.turns[0],
      ownerLocalThreadId: "lt_sw_a",
      activeLocalThreadId: "lt_sw_b",
      healthMode: "mock",
    }).allowed,
    false
  );
});

await testAsync(
  "F3P [89]: uncertain edit with editId===null fails closed before POST across retention expiry, restart, thread switch & routine cleanup; known ID & unrelated edits preserved",
  async () => {
    resetClientEditSessionState();
    const srcRef = { responseId: "resp_noid_1", artifactId: "art_noid_1", fileIndex: 1 };
    const convId = "conv_noid_1";
    const prompt = "soft studio glow";
    const key = buildClientEditIdentityKey({ source: srcRef, conversationId: convId, prompt });

    let postCalls = 0;
    let createdKeys = 0;
    let serverWipedByRestartOrExpiry = false;
    let activeThreadId = "lt_noid_a";

    const deps = {
      health: {
        ok: true as const,
        mode: "mock" as const,
        falKeyConfigured: false,
        mockEditEnabled: true,
        serverInstanceId: "inst-before",
      },
      getActiveLocalThreadId: () => activeThreadId,
      getClearResetGen: () => 0,
      getThreads: () => [
        { localThreadId: "lt_noid_a", conversationId: convId, title: "A", createdAt: 1, updatedAt: 1, turns: [] },
        { localThreadId: "lt_noid_b", conversationId: convId, title: "B", createdAt: 2, updatedAt: 2, turns: [] },
      ],
      commitThreads: noop,
      openStream: noop,
      createIdempotencyKey: () => `k_noid_${++createdKeys}`,
      fetchImpl: (async () => {
        postCalls += 1;
        if (serverWipedByRestartOrExpiry) {
          return new Response(
            JSON.stringify({
              editId: "edit_DUP_AFTER_EXPIRY_OR_RESTART",
              conversationId: convId,
              source: srcRef,
              model: EDIT_MODEL_ID,
              mode: "mock",
              deduplicated: false,
            }),
            { status: 202, headers: { "Content-Type": "application/json" } }
          );
        }
        throw new TypeError("Simulated lost POST response before receiving editId");
      }) as typeof fetch,
    };

    // 1. Initial POST loses response -> editId === null, unavailable === false, status === "uncertain"
    const r1 = await executeEditSubmission(deps, { source: srcRef, conversationId: convId, prompt });
    assert.equal(r1.ok, false);
    assert.equal(postCalls, 1);
    assert.equal(createdKeys, 1);
    const held1 = getClientEditEntry(key)!;
    assert.equal(held1.status, "uncertain");
    assert.equal(held1.editId, null);
    assert.equal(held1.unavailable, false);
    assert.equal(held1.idempotencyKey, "k_noid_1");
    assert.equal(held1.originatingLocalThreadId, "lt_noid_a");

    // 2. Simulate server restart / retention expiry + thread switch + hook remount cleanup
    serverWipedByRestartOrExpiry = true;
    activeThreadId = "lt_noid_b";
    const unreg = registerEditStatusChecker(async () => ({ ok: false, status: null, message: "remount" }));
    unreg();

    // 3. Subsequent submission MUST fail closed BEFORE POST (even with unavailable === false!)
    const r2 = await executeEditSubmission(
      { ...deps, health: { ...deps.health, serverInstanceId: "inst-after-restart" } },
      { source: srcRef, conversationId: convId, prompt }
    );
    assert.equal(r2.ok, false);
    assert.match(r2.error ?? "", /may have run/i);
    assert.match(r2.error ?? "", /no edit ID was received/i);
    assert.equal(postCalls, 1); // POST NEVER reached restarted/expired server!
    assert.equal(createdKeys, 1); // No replacement key minted!
    assert.equal(getClientEditEntry(key)!.idempotencyKey, "k_noid_1");
    assert.equal(getClientEditEntry(key)!.originatingLocalThreadId, "lt_noid_a");

    // 4. Manual ID-based lookup refuses with zero network calls when editId === null
    let getCalls = 0;
    const noIdLookup = await executeCheckEditStatus(
      {
        getClearResetGen: () => 0,
        getThreads: deps.getThreads,
        commitThreads: noop,
        fetchImpl: (async () => {
          getCalls += 1;
          throw new Error("Must not fetch without editId");
        }) as typeof fetch,
      },
      key
    );
    assert.equal(noIdLookup.ok, false);
    assert.equal(getCalls, 0);

    // 5. Known editId remains checkable via GET without submitting any POST
    const knownKey = buildClientEditIdentityKey({
      source: srcRef,
      conversationId: convId,
      prompt: "known id edit",
    });
    acquireClientEditIdempotencyKey(knownKey, "lt_noid_a", () => "k_known_check", {
      source: srcRef,
      conversationId: convId,
      prompt: "known id edit",
    });
    markClientEditUncertain(knownKey, "edit_known_ok", { error: "504 timed out" });
    let knownGets = 0;
    const knownRes = await executeCheckEditStatus(
      {
        getClearResetGen: () => 0,
        getThreads: deps.getThreads,
        commitThreads: noop,
        fetchImpl: (async (_url, init) => {
          assert.equal((init?.method ?? "GET").toUpperCase(), "GET");
          knownGets += 1;
          return new Response(
            JSON.stringify({
              editId: "edit_known_ok",
              conversationId: convId,
              mode: "mock",
              snapshot: {
                id: "edit_known_ok",
                kind: "edit",
                conversationId: convId,
                source: srcRef,
                model: EDIT_MODEL_ID,
                status: "in_progress",
                phase: "running",
                sequenceNumber: 2,
                outputText: "Running",
                artifacts: [],
                error: null,
                isMock: true,
                terminal: false,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }) as typeof fetch,
      },
      knownKey
    );
    assert.equal(knownRes.ok, true);
    assert.equal(knownGets, 1);
    assert.equal(postCalls, 1);

    // 6. Unrelated edit (different prompt) still submits normally
    let otherPosts = 0;
    const rOther = await executeEditSubmission(
      {
        ...deps,
        fetchImpl: (async () => {
          otherPosts += 1;
          return new Response(
            JSON.stringify({
              editId: "edit_other_noid_ok",
              conversationId: convId,
              source: srcRef,
              model: EDIT_MODEL_ID,
              mode: "mock",
              deduplicated: false,
            }),
            { status: 202, headers: { "Content-Type": "application/json" } }
          );
        }) as typeof fetch,
      },
      { source: srcRef, conversationId: convId, prompt: "different prompt entirely" }
    );
    assert.equal(rOther.ok, true);
    assert.equal(otherPosts, 1);
    assert.equal(getClientEditEntry(key)!.idempotencyKey, "k_noid_1");
    resetClientEditSessionState();
  }
);

test("F3P [90]: Composer textarea has explicit aria-label accessible name (static SSR check)", () => {
  const html = renderToStaticMarkup(
    React.createElement(Composer, {
      value: "",
      onChange: noop,
      onSubmit: noop,
      isSubmitting: false,
      submitError: null,
      followUpChips: [],
      onChipClick: noop,
    })
  );
  assert.match(html, /<textarea[^>]*aria-label="Image prompt"/);
});

test("S4 [91]: statusAnnouncements tracks active-thread Running, Waiting for input & Completed transitions with silent baselines", () => {
  // Helper-level assertions — does NOT prove a screen reader speaks announcements.
  assert.equal(formatTurnStatusAnnouncement("running"), "Generation running.");
  assert.equal(formatTurnStatusAnnouncement("waiting_for_input"), "Generation waiting for input.");
  assert.equal(formatTurnStatusAnnouncement("completed"), "Generation completed.");
  assert.equal(formatTurnStatusAnnouncement("running", "edit"), "Image edit running.");
  assert.equal(formatTurnStatusAnnouncement("completed", "edit"), "Image edit completed.");

  // 1. Initial render establishes a silent baseline (no announcement)
  let tracker = createInitialAnnouncementState();
  const t1Queued = makeTurn({
    responseId: "resp_s4_1",
    conversationId: "conv_s4",
    restored: false,
    snapshot: makeSnapshot({
      id: "resp_s4_1",
      conversationId: "conv_s4",
      status: "queued",
      phase: "queued",
      terminal: false,
      waitingForInput: false,
    }),
  });
  let r = advanceTurnStatusAnnouncements(tracker, {
    activeLocalThreadId: "thread_A",
    turns: [t1Queued],
  });
  tracker = r.next;
  assert.equal(r.announced, false);
  assert.equal(r.threadChanged, true);
  assert.equal(tracker.message, "");

  // 2. Restored turn initial hydration (snapshot null -> completed) establishes silent baseline
  const tRestoredNull = makeTurn({
    responseId: "resp_s4_restored",
    conversationId: "conv_s4",
    restored: true,
    snapshot: null,
    lastKnownStatus: "in_progress",
    lastKnownPhase: "running",
  });
  r = advanceTurnStatusAnnouncements(tracker, {
    activeLocalThreadId: "thread_A",
    turns: [t1Queued, tRestoredNull],
  });
  tracker = r.next;
  assert.equal(r.announced, false);

  const tRestoredHydrated = {
    ...tRestoredNull,
    snapshot: makeSnapshot({
      id: "resp_s4_restored",
      conversationId: "conv_s4",
      status: "completed",
      phase: "finished",
      terminal: true,
      waitingForInput: false,
    }),
  };
  r = advanceTurnStatusAnnouncements(tracker, {
    activeLocalThreadId: "thread_A",
    turns: [t1Queued, tRestoredHydrated],
  });
  tracker = r.next;
  assert.equal(r.announced, false);
  assert.equal(tracker.message, "");

  // 3. Active-thread transitions: queued -> running -> waiting_for_input -> completed
  const t1Running = {
    ...t1Queued,
    snapshot: makeSnapshot({
      id: "resp_s4_1",
      conversationId: "conv_s4",
      status: "in_progress",
      phase: "running",
      terminal: false,
      waitingForInput: false,
    }),
  };
  r = advanceTurnStatusAnnouncements(tracker, {
    activeLocalThreadId: "thread_A",
    turns: [t1Running, tRestoredHydrated],
  });
  tracker = r.next;
  assert.equal(r.announced, true);
  assert.equal(tracker.message, "Generation running.");
  const seqAfterRun = tracker.seq;

  // 4. Unchanged rerender / progress update MUST NOT announce again
  const t1RunningProgress = {
    ...t1Running,
    snapshot: makeSnapshot({
      id: "resp_s4_1",
      conversationId: "conv_s4",
      status: "in_progress",
      phase: "running",
      sequenceNumber: 9,
      outputText: "Progress 50% — private prompt text should never announce",
      terminal: false,
      waitingForInput: false,
    }),
  };
  r = advanceTurnStatusAnnouncements(tracker, {
    activeLocalThreadId: "thread_A",
    turns: [t1RunningProgress, tRestoredHydrated],
  });
  tracker = r.next;
  assert.equal(r.announced, false);
  assert.equal(tracker.seq, seqAfterRun);
  assert.doesNotMatch(tracker.message, /private prompt/);

  // waiting_for_input transition announces concisely
  const t1Waiting = {
    ...t1Queued,
    snapshot: makeSnapshot({
      id: "resp_s4_1",
      conversationId: "conv_s4",
      status: "in_progress",
      phase: "waiting_for_input",
      terminal: false,
      waitingForInput: true,
    }),
  };
  r = advanceTurnStatusAnnouncements(tracker, {
    activeLocalThreadId: "thread_A",
    turns: [t1Waiting, tRestoredHydrated],
  });
  tracker = r.next;
  assert.equal(r.announced, true);
  assert.equal(tracker.message, "Generation waiting for input.");

  // completed transition announces concisely
  const t1Done = {
    ...t1Queued,
    snapshot: makeSnapshot({
      id: "resp_s4_1",
      conversationId: "conv_s4",
      status: "completed",
      phase: "finished",
      terminal: true,
      waitingForInput: false,
    }),
  };
  r = advanceTurnStatusAnnouncements(tracker, {
    activeLocalThreadId: "thread_A",
    turns: [t1Done, tRestoredHydrated],
  });
  tracker = r.next;
  assert.equal(r.announced, true);
  assert.equal(tracker.message, "Generation completed.");

  // 5. Thread switch clears message and establishes a silent baseline (changes while inactive do NOT announce!)
  const tBCompleted = makeTurn({
    responseId: "resp_s4_b",
    conversationId: "conv_s4_b",
    snapshot: makeSnapshot({
      id: "resp_s4_b",
      conversationId: "conv_s4_b",
      status: "completed",
      phase: "finished",
      terminal: true,
      waitingForInput: false,
    }),
  });
  r = advanceTurnStatusAnnouncements(tracker, {
    activeLocalThreadId: "thread_B",
    turns: [tBCompleted],
  });
  tracker = r.next;
  assert.equal(r.announced, false);
  assert.equal(r.threadChanged, true);
  assert.equal(tracker.message, "");

  // 6. Per-thread tracking isolation: switching back to thread_A with a NEW turn establishes clean baseline
  const tA2Queued = makeTurn({
    responseId: "resp_s4_a2",
    conversationId: "conv_s4",
    restored: false,
    snapshot: makeSnapshot({
      id: "resp_s4_a2",
      conversationId: "conv_s4",
      status: "queued",
      phase: "queued",
      terminal: false,
      waitingForInput: false,
    }),
  });
  r = advanceTurnStatusAnnouncements(tracker, {
    activeLocalThreadId: "thread_A",
    turns: [t1Done, tA2Queued],
  });
  tracker = r.next;
  assert.equal(r.announced, false);
  assert.equal(r.threadChanged, true);
  assert.equal(tracker.message, "");

  // Subsequent transition on tA2 announces cleanly without interference from t1Done or thread_B
  const tA2Run = {
    ...tA2Queued,
    snapshot: makeSnapshot({
      id: "resp_s4_a2",
      conversationId: "conv_s4",
      status: "in_progress",
      phase: "running",
      terminal: false,
      waitingForInput: false,
    }),
  };
  r = advanceTurnStatusAnnouncements(tracker, {
    activeLocalThreadId: "thread_A",
    turns: [t1Done, tA2Run],
  });
  tracker = r.next;
  assert.equal(r.announced, true);
  assert.equal(tracker.message, "Generation running.");

  // Error/failed/cancelled/incomplete states return null (owned by existing role="alert")
  assert.equal(
    classifyAnnounceableTurnState(
      makeTurn({
        responseId: "resp_err",
        snapshot: makeSnapshot({
          id: "resp_err",
          status: "failed",
          phase: "finished",
          terminal: true,
          waitingForInput: false,
        }),
      })
    ),
    null
  );
  assert.equal(
    classifyAnnounceableTurnState(
      makeTurn({
        responseId: "resp_can",
        snapshot: makeSnapshot({
          id: "resp_can",
          status: "cancelled",
          phase: "finished",
          terminal: true,
          waitingForInput: false,
        }),
      })
    ),
    null
  );
});

test("S4 [92]: App live-region wiring & StatusPill visible status preservation (static markup/source check)", () => {
  // Static markup/source check only — NOT proof of assistive-technology speech output.
  assert.match(renderToStaticMarkup(React.createElement(StatusPill, { status: "in_progress", phase: "running" })), /Running/);
  assert.match(renderToStaticMarkup(React.createElement(StatusPill, { status: "in_progress", phase: "waiting_for_input" })), /Waiting for input/);
  assert.match(renderToStaticMarkup(React.createElement(StatusPill, { status: "completed", phase: "finished" })), /Completed/);
  assert.match(renderToStaticMarkup(React.createElement(StatusPill, { status: "failed", phase: "finished" })), /Failed/);

  const appSrc = fs.readFileSync(path.resolve(process.cwd(), "src/App.tsx"), "utf8");
  assert.match(appSrc, /role="status"/);
  assert.match(appSrc, /aria-live="polite"/);
  assert.match(appSrc, /aria-atomic="true"/);
  assert.match(appSrc, /className="sr-only"/);
  assert.match(appSrc, /advanceTurnStatusAnnouncements\(/);
  assert.match(appSrc, /result\.announced \|\| result\.threadChanged/);

  // Existing TurnItem role="alert" error presentation preserved
  const turnItemSrc = fs.readFileSync(path.resolve(process.cwd(), "src/components/TurnItem.tsx"), "utf8");
  assert.match(turnItemSrc, /role="alert"[^>]*>[\s\S]*?Generation failed/);
});

console.log(`\nALL ${passed} FRONTEND TESTS PASSED`);
