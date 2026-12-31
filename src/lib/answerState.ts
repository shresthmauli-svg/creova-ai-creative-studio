import type {
  AnswerPayload,
  ClarificationAnswerEntry,
  PendingInputItem,
  PendingInputQuestion,
  ResponseSnapshot,
} from "../../shared/types";
import type { AnswerSubmissionState, ReconciliationMeta } from "./types";

export interface QuestionDraft {
  selectedOptionIds: string[];
  text: string;
}

export function clonePayload(payload: AnswerPayload): AnswerPayload {
  if (typeof structuredClone === "function") {
    return structuredClone(payload);
  }
  return JSON.parse(JSON.stringify(payload)) as AnswerPayload;
}

export function shouldReplaceSnapshot(
  current: ResponseSnapshot | null,
  next: ResponseSnapshot
): boolean {
  if (!current) return true;
  if (!Number.isSafeInteger(next.sequenceNumber)) return false;
  return next.sequenceNumber >= current.sequenceNumber;
}

/**
 * Strictly monotonic GET reconciliation rule:
 * equal sequence MUST NOT overwrite snapshot or wipe active drafts.
 */
export function shouldReplaceSnapshotOnGet(
  current: ResponseSnapshot | null,
  next: ResponseSnapshot
): boolean {
  if (!current) return true;
  if (!Number.isSafeInteger(next.sequenceNumber)) return false;
  return next.sequenceNumber > current.sequenceNumber;
}

export function canResumeStream(snapshot: ResponseSnapshot): boolean {
  return (
    !snapshot.terminal &&
    !snapshot.waitingForInput &&
    !snapshot.pendingSubmission
  );
}

export function isDefinitelyResolvedCode(code: string): boolean {
  return (
    code === "input_expired" ||
    code === "input_not_pending" ||
    code === "response_terminal"
  );
}

export function canRetrySubmission(
  submission: AnswerSubmissionState | undefined,
  isMock: boolean,
  cooldownRemainingSec: number
): boolean {
  if (!submission || !submission.idempotencyKey || !submission.submittedPayload) {
    return false;
  }
  if (submission.status === "uncertain") {
    return !submission.reconciliationRequired && cooldownRemainingSec === 0;
  }
  if (submission.status === "pending_submission") {
    const effectiveMode = submission.mode ?? (isMock ? "mock" : "live");
    // Live mode MUST NEVER allow manual retry of pending_submission.
    if (effectiveMode !== "mock" || !isMock) {
      return false;
    }
    return !submission.reconciliationRequired && cooldownRemainingSec === 0;
  }
  return false;
}

export function buildClarificationPayload(
  questions: PendingInputQuestion[],
  drafts: Record<string, QuestionDraft>
): { ok: true; payload: AnswerPayload } | { ok: false; error: string } {
  const hasUnanswerable =
    questions.length === 0 ||
    questions.some((q) => q.options.length === 0 && !q.allowText);
  if (hasUnanswerable) {
    return {
      ok: false,
      error: "This question has no interactive answer options available.",
    };
  }

  const entries: ClarificationAnswerEntry[] = [];
  for (const q of questions) {
    const d = drafts[q.id] ?? { selectedOptionIds: [], text: "" };
    const trimmedText = q.allowText ? d.text.trim() : "";
    if (d.text.length > 1000) {
      return {
        ok: false,
        error: "Free-text answers must be 1,000 characters or fewer.",
      };
    }
    if (d.selectedOptionIds.length === 0 && !trimmedText) {
      return {
        ok: false,
        error: `Please provide an answer for: "${q.text}"`,
      };
    }
    entries.push({
      question_id: q.id,
      selected_option_ids: [...d.selectedOptionIds],
      ...(q.allowText && trimmedText ? { text: trimmedText } : {}),
    });
  }

  return { ok: true, payload: { kind: "answers", answers: entries } };
}

export function shouldSubmitOnCardKeyDown(params: {
  key: string;
  shiftKey: boolean;
  isComposing: boolean;
  targetTagName: string | undefined;
  kind: PendingInputItem["kind"];
  questionCount: number;
  isLocked: boolean;
}): boolean {
  if (params.isComposing || params.key !== "Enter" || params.shiftKey) {
    return false;
  }
  const tag = params.targetTagName?.toUpperCase();
  if (tag === "TEXTAREA" || tag === "BUTTON" || tag === "A") {
    return false;
  }
  return (
    params.kind === "clarification" &&
    params.questionCount === 1 &&
    !params.isLocked
  );
}

/**
 * Records a successful GET reconciliation timestamp.
 * Clears any prior failed status-check message.
 */
export function mergeReconcileMetaOnSuccess(
  nowMs: number,
  outcome: "updated" | "unchanged"
): ReconciliationMeta {
  return {
    lastCheckedAt: nowMs,
    lastOutcome: outcome,
  };
}

/**
 * Records a failed GET status check WITHOUT overwriting the last successful
 * `lastCheckedAt` timestamp.
 */
export function mergeReconcileMetaOnFailure(
  prev: ReconciliationMeta | null | undefined,
  nowMs: number,
  errorMessage: string
): ReconciliationMeta {
  return {
    lastCheckedAt: prev?.lastCheckedAt ?? null,
    lastOutcome: "error",
    lastErrorAt: nowMs,
    lastErrorMessage: errorMessage,
  };
}

export function applyReconcileFailureToSubmission(
  entry: AnswerSubmissionState,
  meta: ReconciliationMeta
): AnswerSubmissionState {
  // Never clear keys, release locks, alter cooldown/reconciliation flags, or falsely resolve.
  return {
    ...entry,
    reconciliationMeta: meta,
  };
}

export function syncSubmissionEntryWithSnapshot(
  entry: AnswerSubmissionState,
  snapshot: ResponseSnapshot,
  pendingIds: Set<string>,
  reconciliationMeta?: ReconciliationMeta
): AnswerSubmissionState {
  const snapPendingSub = snapshot.pendingSubmission;
  const isStillPending = pendingIds.has(entry.inputRequestId);
  const matchesPendingSub =
    snapPendingSub?.inputRequestId === entry.inputRequestId;

  if (snapPendingSub && matchesPendingSub) {
    // Only clear reconciliationRequired after a successful GET in mock mode.
    // SSE frames (no reconciliationMeta), failed GETs, and live mode must keep the gate.
    const canClearReconcileFlag =
      Boolean(reconciliationMeta) &&
      reconciliationMeta?.lastOutcome !== "error" &&
      entry.mode === "mock";
    return {
      ...entry,
      status: "pending_submission",
      pendingSubmission: snapPendingSub,
      reconciliationRequired: canClearReconcileFlag
        ? false
        : entry.reconciliationRequired,
      refreshRequired: true,
      lockRetained: true,
      editLocked: true,
      errorCode: snapPendingSub.error.code,
      errorMessage: snapPendingSub.error.message,
      reconciliationMeta: reconciliationMeta ?? entry.reconciliationMeta,
    };
  }

  if (snapshot.terminal || !isStillPending) {
    if (entry.status === "submitting") {
      return entry;
    }
    return {
      ...entry,
      idempotencyKey: null,
      status: "resolved",
      pendingSubmission: null,
      reconciliationRequired: false,
      refreshRequired: false,
      lockRetained: false,
      editLocked: false,
      cooldownUntil: null,
      retryAfterSeconds: null,
      errorCode: null,
      errorMessage: null,
      reconciliationMeta: reconciliationMeta ?? entry.reconciliationMeta,
    };
  }

  if (reconciliationMeta) {
    // Only clear reconciliationRequired when GET succeeded and error is not a key conflict or active in-flight.
    const canClearReconcileFlag =
      reconciliationMeta.lastOutcome !== "error" &&
      ((entry.status === "uncertain" &&
        entry.errorCode !== "idempotency_conflict" &&
        entry.errorCode !== "input_in_flight") ||
        (entry.status === "pending_submission" && entry.mode === "mock"));
    return {
      ...entry,
      reconciliationMeta,
      ...(canClearReconcileFlag ? { reconciliationRequired: false } : {}),
    };
  }

  return entry;
}

export type AnswerHttpOutcome =
  | { kind: "duplicate_200"; mode: "live" | "mock" }
  | {
      kind: "pending_submission_202";
      mode: "live" | "mock";
      snapshot?: ResponseSnapshot;
    }
  | { kind: "accepted_202"; mode: "live" | "mock"; snapshot?: ResponseSnapshot }
  | {
      kind: "error_http";
      httpStatus: number;
      code: string;
      message: string;
      retryAfterSeconds: number | null;
      reconciliationRequired: boolean | undefined;
      refreshRequired: boolean;
      lockRetained: boolean;
    }
  | { kind: "network_error" };

export function applyAnswerHttpOutcome(params: {
  baseKey: string;
  responseId: string;
  inputRequestId: string;
  idempotencyKey: string;
  submittedPayload: AnswerPayload;
  existing: AnswerSubmissionState | undefined;
  defaultMode: "live" | "mock" | null;
  nowMs: number;
  outcome: AnswerHttpOutcome;
}): {
  nextEntry: AnswerSubmissionState;
  autoReconcile: boolean;
  shouldResumeStream: boolean;
  updateTurnSnapshot: ResponseSnapshot | null;
} {
  const {
    baseKey,
    responseId,
    inputRequestId,
    idempotencyKey,
    submittedPayload,
    existing,
    defaultMode,
    nowMs,
    outcome,
  } = params;

  const baseMeta = existing?.reconciliationMeta ?? null;
  const fallbackMode = existing?.mode ?? defaultMode;

  if (outcome.kind === "duplicate_200") {
    return {
      nextEntry: {
        key: baseKey,
        responseId,
        inputRequestId,
        idempotencyKey,
        submittedPayload,
        status: "accepted",
        errorCode: null,
        errorMessage:
          "This answer was already accepted earlier. Checking latest status…",
        retryAfterSeconds: null,
        cooldownUntil: null,
        reconciliationRequired: false,
        refreshRequired: true,
        lockRetained: false,
        pendingSubmission: null,
        editLocked: true,
        reconciliationMeta: baseMeta,
        mode: outcome.mode,
      },
      autoReconcile: true,
      shouldResumeStream: false,
      updateTurnSnapshot: null,
    };
  }

  if (outcome.kind === "pending_submission_202") {
    const snap = outcome.snapshot;
    const trustedPendingSub = snap
      ? snap.pendingSubmission
      : existing?.pendingSubmission ?? null;
    return {
      nextEntry: {
        key: baseKey,
        responseId,
        inputRequestId,
        idempotencyKey,
        submittedPayload,
        status: "pending_submission",
        errorCode: trustedPendingSub?.error.code ?? "pending_submission",
        errorMessage:
          trustedPendingSub?.error.message ??
          "The upstream service reported an unconfirmed pending submission.",
        // Initial 202 omits gate fields; mirror backend's 30s cooldown & fresh-GET requirement.
        retryAfterSeconds: outcome.mode === "mock" ? 30 : null,
        cooldownUntil: outcome.mode === "mock" ? nowMs + 30_000 : null,
        reconciliationRequired: true,
        refreshRequired: true,
        lockRetained: true,
        pendingSubmission: trustedPendingSub,
        editLocked: true,
        reconciliationMeta: baseMeta,
        mode: outcome.mode,
      },
      autoReconcile: false,
      shouldResumeStream: false,
      updateTurnSnapshot: snap ?? null,
    };
  }

  if (outcome.kind === "accepted_202") {
    const snap = outcome.snapshot ?? null;
    return {
      nextEntry: {
        key: baseKey,
        responseId,
        inputRequestId,
        idempotencyKey,
        submittedPayload,
        status: "accepted",
        errorCode: null,
        errorMessage: null,
        retryAfterSeconds: null,
        cooldownUntil: null,
        reconciliationRequired: false,
        refreshRequired: false,
        lockRetained: false,
        pendingSubmission: null,
        editLocked: true,
        reconciliationMeta: baseMeta,
        mode: outcome.mode,
      },
      autoReconcile: false,
      shouldResumeStream: snap ? canResumeStream(snap) : false,
      updateTurnSnapshot: snap,
    };
  }

  if (outcome.kind === "network_error") {
    return {
      nextEntry: {
        key: baseKey,
        responseId,
        inputRequestId,
        idempotencyKey,
        submittedPayload,
        status: "uncertain",
        errorCode: "network_uncertain",
        errorMessage:
          "The connection dropped before confirmation arrived. Your answer may still have been received — check status before retrying.",
        retryAfterSeconds: 30,
        cooldownUntil: nowMs + 30_000,
        reconciliationRequired: false,
        refreshRequired: true,
        lockRetained: true,
        pendingSubmission: null,
        editLocked: true,
        reconciliationMeta: baseMeta,
        mode: fallbackMode,
      },
      autoReconcile: true,
      shouldResumeStream: false,
      updateTurnSnapshot: null,
    };
  }

  const {
    httpStatus,
    code,
    message,
    retryAfterSeconds,
    reconciliationRequired,
    refreshRequired,
    lockRetained,
  } = outcome;

  if (code === "input_uncertain" || httpStatus === 504 || httpStatus === 502) {
    return {
      nextEntry: {
        key: baseKey,
        responseId,
        inputRequestId,
        idempotencyKey,
        submittedPayload,
        status: "uncertain",
        errorCode: code,
        errorMessage: message,
        retryAfterSeconds,
        cooldownUntil:
          retryAfterSeconds !== null ? nowMs + retryAfterSeconds * 1000 : null,
        reconciliationRequired: Boolean(reconciliationRequired),
        refreshRequired: true,
        lockRetained: true,
        pendingSubmission: null,
        editLocked: true,
        reconciliationMeta: baseMeta,
        mode: fallbackMode,
      },
      autoReconcile: true,
      shouldResumeStream: false,
      updateTurnSnapshot: null,
    };
  }

  if (code === "pending_submission") {
    const nextCooldownUntil =
      retryAfterSeconds !== null
        ? nowMs + retryAfterSeconds * 1000
        : existing?.cooldownUntil ?? (fallbackMode === "mock" ? nowMs + 30_000 : null);
    // Preserve reconciliation gate whenever field is missing, true, live, or cooldown is still active
    // (backend sends reconciliationRequired:false while remaining>0 even without a fresh GET).
    const nextReconciliationRequired =
      fallbackMode !== "mock" ||
      reconciliationRequired === undefined ||
      reconciliationRequired === true ||
      (retryAfterSeconds !== null && retryAfterSeconds > 0);
    return {
      nextEntry: {
        key: baseKey,
        responseId,
        inputRequestId,
        idempotencyKey,
        submittedPayload,
        status: "pending_submission",
        errorCode: code,
        errorMessage: message,
        retryAfterSeconds,
        cooldownUntil: nextCooldownUntil,
        reconciliationRequired: nextReconciliationRequired,
        refreshRequired: true,
        lockRetained: true,
        pendingSubmission: existing?.pendingSubmission ?? null,
        editLocked: true,
        reconciliationMeta: baseMeta,
        mode: fallbackMode,
      },
      autoReconcile: true,
      shouldResumeStream: false,
      updateTurnSnapshot: null,
    };
  }

  if (code === "input_in_flight" || code === "idempotency_conflict") {
    return {
      nextEntry: {
        key: baseKey,
        responseId,
        inputRequestId,
        idempotencyKey:
          code === "idempotency_conflict" ? null : idempotencyKey,
        submittedPayload:
          code === "idempotency_conflict" ? null : submittedPayload,
        status: "uncertain",
        errorCode: code,
        errorMessage: message,
        retryAfterSeconds,
        cooldownUntil:
          retryAfterSeconds !== null ? nowMs + retryAfterSeconds * 1000 : null,
        reconciliationRequired: true,
        refreshRequired: true,
        lockRetained: true,
        pendingSubmission: null,
        editLocked: true,
        reconciliationMeta: baseMeta,
        mode: fallbackMode,
      },
      autoReconcile: true,
      shouldResumeStream: false,
      updateTurnSnapshot: null,
    };
  }

  if (isDefinitelyResolvedCode(code)) {
    return {
      nextEntry: {
        key: baseKey,
        responseId,
        inputRequestId,
        idempotencyKey: null,
        submittedPayload: null,
        status: "resolved",
        errorCode: code,
        errorMessage: message,
        retryAfterSeconds: null,
        cooldownUntil: null,
        reconciliationRequired: false,
        refreshRequired: true,
        lockRetained: false,
        pendingSubmission: null,
        editLocked: false,
        reconciliationMeta: baseMeta,
        mode: fallbackMode,
      },
      autoReconcile: true,
      shouldResumeStream: false,
      updateTurnSnapshot: null,
    };
  }

  // Definite rejection: clear key ONLY when lockRetained === false; keep editable draft.
  return {
    nextEntry: {
      key: baseKey,
      responseId,
      inputRequestId,
      idempotencyKey: lockRetained ? idempotencyKey : null,
      submittedPayload: lockRetained ? submittedPayload : null,
      status: lockRetained ? "uncertain" : "error",
      errorCode: code,
      errorMessage: message,
      retryAfterSeconds,
      cooldownUntil: null,
      reconciliationRequired: lockRetained,
      refreshRequired,
      lockRetained,
      pendingSubmission: existing?.pendingSubmission ?? null,
      editLocked: lockRetained,
      reconciliationMeta: baseMeta,
      mode: fallbackMode,
    },
    autoReconcile: false,
    shouldResumeStream: false,
    updateTurnSnapshot: null,
  };
}
