import { useCallback, useEffect, useRef, useState } from "react";
import {
  EDIT_MODEL_ID,
  type AnswerAcceptedResponse,
  type AnswerDuplicateResponse,
  type AnswerPayload,
  type AnswerPendingSubmissionResponse,
  type ApiErrorResponse,
  type ChatAcceptedResponse,
  type EditAcceptedResponse,
  type EditJobSnapshot,
  type EditRetrieveResponse,
  type EditSourceRef,
  type HealthResponse,
  type ResponseSnapshot,
  type RetrieveResponse,
} from "../../shared/types";
import {
  applyAnswerHttpOutcome,
  applyReconcileFailureToSubmission,
  canResumeStream,
  canRetrySubmission,
  clonePayload,
  mergeReconcileMetaOnFailure,
  mergeReconcileMetaOnSuccess,
  syncSubmissionEntryWithSnapshot,
} from "../lib/answerState";
import {
  canOfferChatRetry,
  clearPendingChat,
  computeEffectiveBaseline,
  evaluateChatRetryGate,
  getMonotonicNow,
  getPendingChat,
  getUnresolvedChats,
  hasAnyUnresolvedChat,
  markChatFreshHealthResult,
  markChatUncertain,
  normalizeInstanceId,
  registerPendingChat,
  updateChatStatusCheck,
  type ClientChatEntry,
} from "../lib/chatClientState";
import {
  acquireClientEditIdempotencyKey,
  buildClientEditIdentityKey,
  clearClientEditKey,
  getClientEditEntry,
  isEditStatusCheckTokenCurrent,
  markClientEditUncertain,
  registerEditStatusChecker,
  releaseEditStatusCheckToken,
  tryAcquireEditStatusCheckToken,
  updateClientEditStatusCheck,
  type EditStatusCheckResult,
} from "../lib/editClientState";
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
  evaluateAnswerSnapshotForCommit,
  evaluateGetReconciliation,
  evaluateSnapshotUpdate,
  getBrowserLocalStorage,
  invalidateStaleHydrationEntries,
  isEditTurn,
  loadPersistedThreads,
  markStreamsClosedForThreadSwitch,
  MAX_CONCURRENT_HYDRATIONS,
  mergeStorageEventUpdate,
  persistedThreadToLocal,
  planActiveThreadStreamResumes,
  planThreadHydration,
  releaseReconcileEntry,
  resolveRejectedGetMutation,
  runHydrationQueue,
  savePersistedThreads,
  selectStorageWarning,
  shouldApplyAnswerOutcome,
  shouldApplyReconcileResult,
  THREAD_SCHEMA_VERSION,
  THREAD_STORAGE_KEY,
  validateAcceptedChatResponse,
  type InFlightReconcileEntry,
  type StorageWarningState,
} from "../lib/threadStorage";
import {
  answerSubmissionKey,
  type AnswerSubmissionState,
  type AppMode,
  type ConversationTurn,
  type LocalThread,
  type ReconciliationMeta,
} from "../lib/types";

export const CHAT_POST_TIMEOUT_MS = 35_000;
export const EDIT_STATUS_TIMEOUT_MS = 15_000;

export interface ChatSubmissionDeps {
  getHealth: () => HealthResponse | null;
  getHealthMode: () => AppMode | null;
  getActiveLocalThreadId: () => string;
  getThreads: () => LocalThread[];
  commitThreads: (threads: LocalThread[], options?: { persist?: boolean }) => void;
  openStream: (responseId: string) => void;
  setThreadSubmitError: (localThreadId: string, message: string) => void;
  clearThreadSubmitError: (localThreadId: string) => void;
  onUnresolvedChanged?: () => void;
  onHealthRefresh?: (health: HealthResponse) => void;
  createIdempotencyKey?: () => string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  monoNow?: () => number | null;
  timeoutMs?: number;
}

async function fetchWithTimeout(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    return await fetchFn(url, { ...init, signal: ac.signal });
  } finally {
    clearTimeout(timer);
  }
}

function handleAcceptedChatOutcome(params: {
  deps: ChatSubmissionDeps;
  idempotencyKey: string;
  originatingLocalThreadId: string;
  prompt: string;
  expectedMode: AppMode | null;
  baselineInstanceId: string | null;
  rawAccepted: unknown;
}): boolean {
  const {
    deps,
    idempotencyKey,
    originatingLocalThreadId,
    prompt,
    expectedMode,
    baselineInstanceId,
    rawAccepted,
  } = params;
  const validated = validateAcceptedChatResponse(rawAccepted);
  if (!validated.ok) {
    markChatUncertain(idempotencyKey, { error: validated.message });
    deps.onUnresolvedChanged?.();
    deps.setThreadSubmitError(originatingLocalThreadId, validated.message);
    return false;
  }

  const acceptedServerInstanceId = normalizeInstanceId(
    (rawAccepted as Partial<ChatAcceptedResponse>)?.serverInstanceId
  );
  const prePostRestartWarning =
    baselineInstanceId !== null &&
    acceptedServerInstanceId !== null &&
    acceptedServerInstanceId !== baselineInstanceId;
  const unconfirmedInstance = acceptedServerInstanceId === null;

  clearPendingChat(idempotencyKey);
  deps.onUnresolvedChanged?.();

  const bound = bindAcceptedChatResponse({
    threads: deps.getThreads(),
    activeLocalThreadId: deps.getActiveLocalThreadId(),
    originatingLocalThreadId,
    responseId: validated.responseId,
    conversationId: validated.conversationId,
    mode: validated.mode,
    expectedMode,
    userPrompt: prompt,
    createdAt: (deps.now ?? Date.now)(),
  });
  deps.commitThreads(bound.threads, { persist: true });

  if (bound.modeMismatch) {
    const restartNote = prePostRestartWarning
      ? " Additionally, the server instance ID changed between health check and acceptance."
      : "";
    deps.setThreadSubmitError(
      originatingLocalThreadId,
      `Server returned ${validated.mode} mode, which differs from the expected ${expectedMode} mode. Streaming was not started; refresh or start a new thread.${restartNote}`
    );
    return true;
  }

  if (prePostRestartWarning) {
    deps.setThreadSubmitError(
      originatingLocalThreadId,
      "Warning: the server restarted between the pre-request health check and acceptance (server instance ID changed)."
    );
  } else if (unconfirmedInstance) {
    deps.setThreadSubmitError(
      originatingLocalThreadId,
      "Warning: the server did not return a valid instance ID on acceptance."
    );
  }

  if (originatingLocalThreadId === deps.getActiveLocalThreadId()) {
    deps.openStream(validated.responseId);
  }
  return true;
}

function handleRejectedChatOutcome(params: {
  deps: ChatSubmissionDeps;
  idempotencyKey: string;
  originatingLocalThreadId: string;
  status: number;
  rawBody: unknown;
}): void {
  const { deps, idempotencyKey, originatingLocalThreadId, status, rawBody } = params;
  const errBody = rawBody as Partial<ApiErrorResponse> | null;
  const errMessage =
    typeof errBody?.error === "string" && errBody.error.trim()
      ? errBody.error
      : "Could not start the request. Please check status before retrying.";
  const isDefiniteNoSessionFailure =
    status === 429 ||
    (errBody?.dispatchInvoked === false && errBody?.retryAllowed !== false) ||
    (status === 503 &&
      errBody?.code === "capacity_exceeded" &&
      errBody?.retryAllowed === true);
  if (isDefiniteNoSessionFailure) {
    clearPendingChat(idempotencyKey);
  } else {
    const explicitRetryAllowed =
      typeof errBody?.retryAllowed === "boolean" ? errBody.retryAllowed : undefined;
    const defaultRetryAllowed = !(
      status === 409 ||
      status === 410 ||
      status === 502 ||
      status === 504
    );
    markChatUncertain(idempotencyKey, {
      error: errMessage,
      responseId: typeof errBody?.responseId === "string" ? errBody.responseId : null,
      statusLookupAvailable: Boolean(errBody?.statusLookupAvailable),
      retryAllowed: explicitRetryAllowed ?? defaultRetryAllowed,
    });
  }
  deps.onUnresolvedChanged?.();
  deps.setThreadSubmitError(originatingLocalThreadId, errMessage);
}

export async function executeChatSubmission(
  deps: ChatSubmissionDeps,
  rawPrompt: string,
  options?: { overridePending?: boolean }
): Promise<boolean> {
  const prompt = rawPrompt.trim();
  if (!prompt) return false;

  const originatingLocalThreadId = deps.getActiveLocalThreadId();
  const originatingThread = deps
    .getThreads()
    .find((t) => t.localThreadId === originatingLocalThreadId);
  const originatingConversationId = originatingThread?.conversationId ?? null;
  const initiatingMode = deps.getHealthMode();

  const modeDecision = checkThreadModeForSubmission(
    originatingThread,
    initiatingMode
  );
  if (!modeDecision.allowed) {
    deps.setThreadSubmitError(originatingLocalThreadId, modeDecision.message);
    return false;
  }

  if (originatingConversationId === null) {
    const draftModeDecision = checkUnboundDraftHealthMode(initiatingMode);
    if (!draftModeDecision.allowed) {
      deps.setThreadSubmitError(
        originatingLocalThreadId,
        draftModeDecision.message
      );
      return false;
    }
  }

  if (!options?.overridePending && hasAnyUnresolvedChat()) {
    deps.setThreadSubmitError(
      originatingLocalThreadId,
      "An earlier request has an uncertain outcome. Retry it safely or explicitly confirm a new request below (this will not cancel the earlier one)."
    );
    return false;
  }

  deps.clearThreadSubmitError(originatingLocalThreadId);

  const idempotencyKey = (deps.createIdempotencyKey ?? makeUuid)();
  const baselineInstanceId = normalizeInstanceId(
    deps.getHealth()?.serverInstanceId
  );
  const attemptStartedMonoMs = (deps.monoNow ?? getMonotonicNow)();
  const fetchFn = deps.fetchImpl ?? fetch;
  const timeoutMs = deps.timeoutMs ?? CHAT_POST_TIMEOUT_MS;

  registerPendingChat({
    idempotencyKey,
    originatingLocalThreadId,
    normalizedPrompt: prompt,
    normalizedConversationId: originatingConversationId,
    expectedMode: initiatingMode,
    baselineInstanceId,
    attemptStartedMonoMs,
  });
  deps.onUnresolvedChanged?.();

  try {
    const res = await fetchWithTimeout(
      fetchFn,
      "/api/chat",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt,
          ...(originatingConversationId
            ? { conversationId: originatingConversationId }
            : {}),
          idempotencyKey,
        }),
      },
      timeoutMs
    );

    let rawBody: unknown = null;
    try {
      rawBody = await res.json();
    } catch {
      rawBody = null;
    }

    if (!res.ok) {
      handleRejectedChatOutcome({
        deps,
        idempotencyKey,
        originatingLocalThreadId,
        status: res.status,
        rawBody,
      });
      return false;
    }

    return handleAcceptedChatOutcome({
      deps,
      idempotencyKey,
      originatingLocalThreadId,
      prompt,
      expectedMode: initiatingMode,
      baselineInstanceId,
      rawAccepted: rawBody,
    });
  } catch (err) {
    const isAbort = err instanceof Error && err.name === "AbortError";
    const msg = isAbort
      ? "Request timed out before confirmation. The server may still be processing it; this does not cancel the request."
      : "Could not reach the server. The request may have been received; check or retry below.";
    markChatUncertain(idempotencyKey, { error: msg });
    deps.onUnresolvedChanged?.();
    deps.setThreadSubmitError(originatingLocalThreadId, msg);
    return false;
  }
}

export async function executeCheckUnresolvedChatStatus(
  deps: ChatSubmissionDeps,
  idempotencyKey: string
): Promise<{ ok: boolean; status: number | null; message: string }> {
  const entry = getPendingChat(idempotencyKey);
  if (!entry) {
    return {
      ok: false,
      status: null,
      message: "No unresolved request found for that key.",
    };
  }
  if (!entry.statusLookupAvailable || !entry.responseId) {
    const msg = "No response ID returned — automatic status lookup is unavailable.";
    updateChatStatusCheck(idempotencyKey, msg);
    deps.onUnresolvedChanged?.();
    return { ok: false, status: null, message: msg };
  }

  const currentMode = deps.getHealthMode();
  if (entry.expectedMode && currentMode && entry.expectedMode !== currentMode) {
    const msg = `Status check skipped: server is in ${currentMode} mode, but this request started in ${entry.expectedMode} mode.`;
    updateChatStatusCheck(idempotencyKey, msg);
    deps.onUnresolvedChanged?.();
    return { ok: false, status: null, message: msg };
  }

  const fetchFn = deps.fetchImpl ?? fetch;
  const timeoutMs = deps.timeoutMs ?? CHAT_POST_TIMEOUT_MS;

  try {
    const res = await fetchWithTimeout(
      fetchFn,
      `/api/responses/${encodeURIComponent(entry.responseId)}`,
      { cache: "no-store" },
      Math.min(timeoutMs, 15_000)
    );

    let rawBody: unknown = null;
    try {
      rawBody = await res.json();
    } catch {
      rawBody = null;
    }

    if (!res.ok) {
      const errBody = rawBody as Partial<ApiErrorResponse> | null;
      const msg =
        res.status === 404
          ? "Status check returned 404 — response was not found or is no longer retained."
          : typeof errBody?.error === "string" && errBody.error.trim()
            ? `Status check failed (${res.status}): ${errBody.error}`
            : `Status check failed (${res.status}).`;
      updateChatStatusCheck(idempotencyKey, msg);
      deps.onUnresolvedChanged?.();
      return { ok: false, status: res.status, message: msg };
    }

    const retrieved = rawBody as Partial<RetrieveResponse> | null;
    if (
      !retrieved ||
      retrieved.responseId !== entry.responseId ||
      typeof retrieved.conversationId !== "string" ||
      !retrieved.snapshot ||
      retrieved.snapshot.id !== entry.responseId ||
      (retrieved.mode !== "mock" && retrieved.mode !== "live")
    ) {
      const msg = "Status check returned an unexpected response payload.";
      updateChatStatusCheck(idempotencyKey, msg);
      deps.onUnresolvedChanged?.();
      return { ok: false, status: res.status, message: msg };
    }

    const snap = retrieved.snapshot;
    clearPendingChat(idempotencyKey);
    deps.onUnresolvedChanged?.();

    const bound = bindAcceptedChatResponse({
      threads: deps.getThreads(),
      activeLocalThreadId: deps.getActiveLocalThreadId(),
      originatingLocalThreadId: entry.originatingLocalThreadId,
      responseId: retrieved.responseId,
      conversationId: retrieved.conversationId,
      mode: retrieved.mode,
      expectedMode: entry.expectedMode,
      userPrompt: entry.normalizedPrompt,
      createdAt: (deps.now ?? Date.now)(),
    });
    const hydratedThreads = mapTurnInThreads(
      bound.threads,
      retrieved.responseId,
      (turn) => ({
        ...turn,
        snapshot: snap,
        lastKnownStatus: snap.status,
        lastKnownPhase: snap.phase,
        lastKnownSequenceNumber: snap.sequenceNumber,
        lastKnownTerminal: snap.terminal,
        lastKnownWaitingForInput: snap.waitingForInput,
        lastKnownHasPendingSubmission: Boolean(snap.pendingSubmission),
        hydrationState: bound.modeMismatch ? "mode_mismatch" : "hydrated",
        hydrationError: null,
      })
    ).threads;
    deps.commitThreads(hydratedThreads, { persist: true });

    if (
      !bound.modeMismatch &&
      !snap.terminal &&
      !snap.waitingForInput &&
      !snap.pendingSubmission &&
      entry.originatingLocalThreadId === deps.getActiveLocalThreadId()
    ) {
      deps.openStream(retrieved.responseId);
    }

    return {
      ok: true,
      status: res.status,
      message: `Found response (${snap.status}). Attached to its originating thread.`,
    };
  } catch (err) {
    const isAbort = err instanceof Error && err.name === "AbortError";
    const msg = isAbort
      ? "Status check timed out before confirmation."
      : "Could not reach the server to check status.";
    updateChatStatusCheck(idempotencyKey, msg);
    deps.onUnresolvedChanged?.();
    return { ok: false, status: null, message: msg };
  }
}

export async function executeVerifyChatRetrySafety(
  deps: ChatSubmissionDeps,
  idempotencyKey: string
): Promise<{ ok: boolean; message: string }> {
  const entry = getPendingChat(idempotencyKey);
  if (!entry) {
    return { ok: false, message: "No unresolved request found for that key." };
  }
  if (!entry.retryAllowed) {
    const msg =
      "Retry unavailable: the server disallowed retrying this request with the same key.";
    deps.setThreadSubmitError(entry.originatingLocalThreadId, msg);
    return { ok: false, message: msg };
  }

  const fetchFn = deps.fetchImpl ?? fetch;
  const timeoutMs = deps.timeoutMs ?? CHAT_POST_TIMEOUT_MS;
  let freshHealth: HealthResponse | null = null;
  try {
    const healthRes = await fetchWithTimeout(
      fetchFn,
      "/api/health",
      { cache: "no-store" },
      Math.min(timeoutMs, 10_000)
    );
    if (healthRes.ok) {
      const parsed = (await healthRes.json()) as HealthResponse;
      if (parsed && (parsed.mode === "mock" || parsed.mode === "live")) {
        freshHealth = parsed;
        deps.onHealthRefresh?.(parsed);
      }
    }
  } catch {
    freshHealth = null;
  }

  const nowMono = (deps.monoNow ?? getMonotonicNow)();
  const updated = markChatFreshHealthResult(
    idempotencyKey,
    freshHealth?.serverInstanceId ?? null,
    nowMono
  );
  deps.onUnresolvedChanged?.();

  if (!updated) {
    return { ok: false, message: "No unresolved request found for that key." };
  }
  const gate = canOfferChatRetry(updated, nowMono);
  if (gate.allowed) {
    const msg = "Fresh /api/health matched; same-key retry is now available.";
    updateChatStatusCheck(idempotencyKey, msg);
    deps.onUnresolvedChanged?.();
    return { ok: true, message: msg };
  }
  const msg = gate.reason ?? "Fresh /api/health check did not allow retry.";
  deps.setThreadSubmitError(entry.originatingLocalThreadId, msg);
  return { ok: false, message: msg };
}

export async function executeRetryUnresolvedChat(
  deps: ChatSubmissionDeps,
  idempotencyKey: string
): Promise<{ ok: boolean; error?: string }> {
  const entry = getPendingChat(idempotencyKey);
  if (!entry) {
    return { ok: false, error: "No unresolved request found for that key." };
  }

  // Fail closed immediately without touching /api/health or POST /api/chat if server disallowed retry.
  if (!entry.retryAllowed) {
    const msg =
      "Retry blocked: the server disallowed retrying this request with the same key.";
    markChatUncertain(idempotencyKey, { error: msg, retryAllowed: false });
    deps.onUnresolvedChanged?.();
    deps.setThreadSubmitError(entry.originatingLocalThreadId, msg);
    return { ok: false, error: msg };
  }

  const fetchFn = deps.fetchImpl ?? fetch;
  const timeoutMs = deps.timeoutMs ?? CHAT_POST_TIMEOUT_MS;

  let freshHealth: HealthResponse | null = null;
  try {
    const healthRes = await fetchWithTimeout(
      fetchFn,
      "/api/health",
      { cache: "no-store" },
      Math.min(timeoutMs, 10_000)
    );
    if (healthRes.ok) {
      const parsed = (await healthRes.json()) as HealthResponse;
      if (parsed && (parsed.mode === "mock" || parsed.mode === "live")) {
        freshHealth = parsed;
        deps.onHealthRefresh?.(parsed);
      }
    }
  } catch {
    freshHealth = null;
  }

  const nowMono = (deps.monoNow ?? getMonotonicNow)();
  const elapsedMonoMs =
    nowMono !== null && entry.attemptStartedMonoMs !== null
      ? nowMono - entry.attemptStartedMonoMs
      : Number.NaN;
  const effectiveBaseline = computeEffectiveBaseline(entry);
  const gatePassed = evaluateChatRetryGate({
    effectiveBaseline,
    freshHealthServerInstanceId: freshHealth?.serverInstanceId,
    elapsedMonoMs,
  });

  if (!gatePassed) {
    let reason: string;
    if (!freshHealth) {
      reason = "Retry blocked: fresh /api/health check failed.";
    } else if (effectiveBaseline === null) {
      reason =
        "Retry blocked: no confirmed pre-request server instance ID was captured.";
    } else if (normalizeInstanceId(freshHealth.serverInstanceId) !== effectiveBaseline) {
      reason =
        "Retry blocked: server instance ID changed (the server may have restarted). Use explicit override only if you accept a possible duplicate request.";
    } else {
      reason =
        "Retry blocked: the 10-minute in-memory retention window expired or monotonic elapsed time is unavailable.";
    }
    markChatUncertain(idempotencyKey, { error: reason });
    deps.onUnresolvedChanged?.();
    deps.setThreadSubmitError(entry.originatingLocalThreadId, reason);
    return { ok: false, error: reason };
  }

  deps.clearThreadSubmitError(entry.originatingLocalThreadId);

  try {
    const res = await fetchWithTimeout(
      fetchFn,
      "/api/chat",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: entry.normalizedPrompt,
          ...(entry.normalizedConversationId
            ? { conversationId: entry.normalizedConversationId }
            : {}),
          idempotencyKey: entry.idempotencyKey,
        }),
      },
      timeoutMs
    );

    let rawBody: unknown = null;
    try {
      rawBody = await res.json();
    } catch {
      rawBody = null;
    }

    if (!res.ok) {
      handleRejectedChatOutcome({
        deps,
        idempotencyKey: entry.idempotencyKey,
        originatingLocalThreadId: entry.originatingLocalThreadId,
        status: res.status,
        rawBody,
      });
      const errMsg =
        typeof (rawBody as Partial<ApiErrorResponse> | null)?.error === "string"
          ? ((rawBody as Partial<ApiErrorResponse>).error as string)
          : "Retry did not succeed.";
      return { ok: false, error: errMsg };
    }

    const ok = handleAcceptedChatOutcome({
      deps,
      idempotencyKey: entry.idempotencyKey,
      originatingLocalThreadId: entry.originatingLocalThreadId,
      prompt: entry.normalizedPrompt,
      expectedMode: entry.expectedMode,
      baselineInstanceId: effectiveBaseline,
      rawAccepted: rawBody,
    });
    return ok ? { ok: true } : { ok: false, error: "Server returned an invalid response." };
  } catch (err) {
    const isAbort = err instanceof Error && err.name === "AbortError";
    const msg = isAbort
      ? "Retry timed out before confirmation. The server may still be processing the request."
      : "Could not reach the server to retry. Keep the unresolved entry and check again.";
    markChatUncertain(entry.idempotencyKey, { error: msg });
    deps.onUnresolvedChanged?.();
    deps.setThreadSubmitError(entry.originatingLocalThreadId, msg);
    return { ok: false, error: msg };
  }
}

export interface EditSubmissionDeps {
  health: HealthResponse | null;
  getActiveLocalThreadId: () => string;
  getClearResetGen: () => number;
  getThreads: () => LocalThread[];
  commitThreads: (threads: LocalThread[], options?: { persist?: boolean }) => void;
  openStream: (responseId: string) => void;
  createIdempotencyKey?: () => string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export async function executeEditSubmission(
  deps: EditSubmissionDeps,
  params: {
    source: EditSourceRef;
    conversationId: string;
    prompt: string;
  }
): Promise<{ ok: boolean; error?: string }> {
  const currentHealth = deps.health;
  if (
    !currentHealth ||
    currentHealth.mode !== "mock" ||
    currentHealth.mockEditEnabled !== true
  ) {
    return {
      ok: false,
      error:
        "Image editing is currently available in Mock Mode only. Live Mode editing is disabled.",
    };
  }
  if (params.prompt.trim().length === 0) {
    return { ok: false, error: "Edit prompt is required." };
  }

  // Capture current active thread synchronously BEFORE any await, and retain the
  // original originatingLocalThreadId alongside the unresolved idempotency key.
  const currentActiveLocalThreadId = deps.getActiveLocalThreadId();
  const reqClearGen = deps.getClearResetGen();
  // Preserve exact decoded prompt without trimming; reuse key & originating thread for
  // unresolved logical edit across rerenders, hook remounts, and thread switches.
  const identityKey = buildClientEditIdentityKey({
    source: params.source,
    conversationId: params.conversationId,
    prompt: params.prompt,
  });
  // Fail closed BEFORE any network request when this unresolved edit cannot be
  // safely retried:
  // - unavailable === true (404/410): record may be evicted/expired on server.
  // - status === "uncertain" && editId === null: lost POST / malformed 2xx with no
  //   edit ID — neither server retention nor server-instance continuity can be
  //   established (in-memory 24h TTL / restart wipes server records).
  const existingEntry = getClientEditEntry(identityKey);
  if (existingEntry?.unavailable) {
    const msg =
      "This edit may have executed, and its status cannot currently be established. Duplicate-prevention protection remains active, so it will not be resubmitted automatically or assigned a new key.";
    markClientEditUncertain(identityKey, null, {
      error: msg,
      unavailable: true,
      expectedIdempotencyKey: existingEntry.idempotencyKey,
    });
    return { ok: false, error: msg };
  }
  if (existingEntry?.status === "uncertain" && existingEntry.editId === null) {
    const msg =
      "This edit may have run, and its outcome cannot currently be confirmed because no edit ID was received. Duplicate-prevention protection remains active, so it will not be resubmitted automatically or assigned a new key.";
    markClientEditUncertain(identityKey, null, {
      error: msg,
      expectedIdempotencyKey: existingEntry.idempotencyKey,
    });
    return { ok: false, error: msg };
  }
  const { idempotencyKey, originatingLocalThreadId } =
    acquireClientEditIdempotencyKey(
      identityKey,
      currentActiveLocalThreadId,
      deps.createIdempotencyKey ?? makeUuid,
      {
        source: params.source,
        conversationId: params.conversationId,
        prompt: params.prompt,
      }
    );
  const fetchFn = deps.fetchImpl ?? fetch;

  try {
    const res = await fetchFn("/api/edits", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify({
        conversationId: params.conversationId,
        source: params.source,
        prompt: params.prompt,
      }),
    });

    let payload: unknown = null;
    try {
      payload = await res.json();
    } catch {
      payload = null;
    }

    if (!res.ok) {
      const errPayload = payload as (Partial<ApiErrorResponse> & { editId?: unknown }) | null;
      const errCode = typeof errPayload?.code === "string" ? errPayload.code : "";
      const errEditId = typeof errPayload?.editId === "string" ? errPayload.editId : null;
      const errMsg =
        typeof errPayload?.error === "string"
          ? errPayload.error
          : "Could not start the image edit.";
      if (res.status === 410 || errCode === "edit_unavailable") {
        // Unavailability (410/eviction) does NOT prove the edit never executed.
        // Preserve the unresolved identity key to prevent duplicate dispatch.
        markClientEditUncertain(identityKey, errEditId, {
          error:
            typeof errPayload?.error === "string" && errPayload.error.trim().length > 0
              ? `${errPayload.error} Duplicate-prevention protection remains active.`
              : "This edit may have executed, and its status cannot currently be established. Duplicate-prevention protection remains active.",
          unavailable: true,
          expectedIdempotencyKey: idempotencyKey,
        });
      } else if (
        res.status === 504 ||
        errCode === "edit_uncertain" ||
        errCode === "edit_in_flight"
      ) {
        markClientEditUncertain(identityKey, errEditId, {
          error: errMsg,
          expectedIdempotencyKey: idempotencyKey,
        });
      } else if (
        res.status === 400 ||
        res.status === 404 ||
        res.status === 422 ||
        res.status === 429 ||
        res.status === 502 ||
        res.status === 503
      ) {
        clearClientEditKey(identityKey, idempotencyKey);
      }
      return { ok: false, error: errMsg };
    }

    if (reqClearGen !== deps.getClearResetGen()) {
      clearClientEditKey(identityKey, idempotencyKey);
      return { ok: true };
    }

    const accepted = payload as Partial<EditAcceptedResponse> | null;
    if (
      !accepted ||
      typeof accepted.editId !== "string" ||
      typeof accepted.conversationId !== "string" ||
      !accepted.source ||
      accepted.model !== EDIT_MODEL_ID ||
      accepted.mode !== "mock"
    ) {
      // Ambiguous malformed 2xx body after server may have accepted dispatch.
      markClientEditUncertain(identityKey, null, {
        error: "Server returned an invalid edit response.",
        expectedIdempotencyKey: idempotencyKey,
      });
      return {
        ok: false,
        error: "Server returned an invalid edit response.",
      };
    }

    clearClientEditKey(identityKey, idempotencyKey);
    const bound = bindAcceptedEditResponse({
      threads: deps.getThreads(),
      originatingLocalThreadId,
      editId: accepted.editId,
      conversationId: accepted.conversationId,
      source: accepted.source,
      model: accepted.model,
      mode: "mock",
      userPrompt: params.prompt,
      createdAt: (deps.now ?? Date.now)(),
    });
    if (bound.attached) {
      deps.commitThreads(bound.threads, { persist: true });
      // Open SSE ONLY if user is still viewing the originating thread.
      if (originatingLocalThreadId === deps.getActiveLocalThreadId()) {
        deps.openStream(accepted.editId);
      }
    }
    return { ok: true };
  } catch {
    // Network drop / lost POST response: retain idempotency key for safe retry.
    markClientEditUncertain(identityKey, null, {
      error: "Could not reach the server to start the image edit.",
      expectedIdempotencyKey: idempotencyKey,
    });
    return {
      ok: false,
      error: "Could not reach the server to start the image edit.",
    };
  }
}

export interface EditStatusCheckDeps {
  getClearResetGen: () => number;
  getThreads: () => LocalThread[];
  commitThreads: (threads: LocalThread[], options?: { persist?: boolean }) => void;
  fetchImpl?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
}

const EDIT_STATUS_CONTRACTS: Readonly<
  Record<string, { phase: EditJobSnapshot["phase"]; terminal: boolean }>
> = {
  queued: { phase: "queued", terminal: false },
  in_progress: { phase: "running", terminal: false },
  completed: { phase: "finished", terminal: true },
  failed: { phase: "finished", terminal: true },
};
const VALID_ARTIFACT_KINDS = new Set(["media", "file", "data", "composition"]);
const VALID_MEDIA_TYPES = new Set(["image", "video", "audio", "3d"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidMediaFile(raw: unknown): boolean {
  if (!isPlainObject(raw)) return false;
  if (typeof raw.role !== "string") return false;
  if (typeof raw.url !== "string" || raw.url.length === 0) return false;
  if (typeof raw.mimeType !== "string" || raw.mimeType.length === 0) return false;
  if (
    raw.urlExpiresAt !== null &&
    raw.urlExpiresAt !== undefined &&
    typeof raw.urlExpiresAt !== "string"
  ) {
    return false;
  }
  return true;
}

function isValidMediaArtifact(raw: unknown): boolean {
  if (!isPlainObject(raw)) return false;
  if (typeof raw.id !== "string" || raw.id.length === 0) return false;
  if (typeof raw.kind !== "string" || !VALID_ARTIFACT_KINDS.has(raw.kind)) return false;
  if (
    raw.mediaType !== undefined &&
    (typeof raw.mediaType !== "string" || !VALID_MEDIA_TYPES.has(raw.mediaType))
  ) {
    return false;
  }
  if (!Array.isArray(raw.files)) return false;
  for (const file of raw.files) {
    if (!isValidMediaFile(file)) return false;
  }
  return true;
}

function isValidEditRetrievePayload(
  raw: unknown,
  expected: {
    editId: string;
    conversationId: string | null;
    source: EditSourceRef | null;
  }
): raw is EditRetrieveResponse {
  if (!isPlainObject(raw)) return false;
  const r = raw as Partial<EditRetrieveResponse>;
  if (r.editId !== expected.editId) return false;
  if (typeof r.conversationId !== "string" || r.conversationId.length === 0) return false;
  if (expected.conversationId !== null && r.conversationId !== expected.conversationId) {
    return false;
  }
  if (r.mode !== "mock") return false;
  const snap = r.snapshot as Partial<EditJobSnapshot> | undefined;
  if (!isPlainObject(snap)) return false;
  if (snap.kind !== "edit") return false;
  if (snap.id !== expected.editId) return false;
  if (snap.conversationId !== r.conversationId) return false;
  if (snap.model !== EDIT_MODEL_ID) return false;
  if (typeof snap.status !== "string" || !(snap.status in EDIT_STATUS_CONTRACTS)) {
    return false;
  }
  const contract = EDIT_STATUS_CONTRACTS[snap.status];
  if (snap.phase !== contract.phase) return false;
  if (snap.terminal !== contract.terminal) return false;
  if (
    typeof snap.sequenceNumber !== "number" ||
    !Number.isSafeInteger(snap.sequenceNumber) ||
    snap.sequenceNumber < 0
  ) {
    return false;
  }
  if (typeof snap.outputText !== "string") return false;
  if (typeof snap.isMock !== "boolean") return false;
  if (snap.error !== null && snap.error !== undefined) {
    if (
      !isPlainObject(snap.error) ||
      typeof snap.error.code !== "string" ||
      typeof snap.error.message !== "string"
    ) {
      return false;
    }
  }
  if (!Array.isArray(snap.artifacts)) return false;
  for (const artifact of snap.artifacts) {
    if (!isValidMediaArtifact(artifact)) return false;
  }
  if (!isPlainObject(snap.source)) {
    return false;
  }
  const src = snap.source as Partial<EditSourceRef>;
  if (
    typeof src.responseId !== "string" ||
    typeof src.artifactId !== "string" ||
    typeof src.fileIndex !== "number" ||
    !Number.isSafeInteger(src.fileIndex) ||
    src.fileIndex < 0
  ) {
    return false;
  }
  if (expected.source) {
    if (
      src.responseId !== expected.source.responseId ||
      src.artifactId !== expected.source.artifactId ||
      src.fileIndex !== expected.source.fileIndex
    ) {
      return false;
    }
  }
  return true;
}

export async function executeCheckEditStatus(
  deps: EditStatusCheckDeps,
  identityKey: string
): Promise<EditStatusCheckResult> {
  const entry = getClientEditEntry(identityKey);
  if (!entry) {
    return {
      ok: false,
      status: null,
      message: "No unresolved edit found for that operation.",
    };
  }
  if (!entry.editId) {
    const msg =
      "No edit ID is available for status lookup. Duplicate-prevention protection remains active.";
    updateClientEditStatusCheck(identityKey, msg);
    return { ok: false, status: null, message: msg };
  }

  const token = tryAcquireEditStatusCheckToken(identityKey);
  if (token === null) {
    return {
      ok: false,
      status: null,
      message: "Edit status check is already in progress.",
    };
  }

  const editId = entry.editId;
  const expectedIdempotencyKey = entry.idempotencyKey;
  const reqClearGen = deps.getClearResetGen();
  const fetchFn = deps.fetchImpl ?? fetch;
  const timeoutMs =
    typeof deps.timeoutMs === "number" &&
    Number.isFinite(deps.timeoutMs) &&
    deps.timeoutMs > 0
      ? deps.timeoutMs
      : EDIT_STATUS_TIMEOUT_MS;

  const isStillCurrent = (): boolean =>
    reqClearGen === deps.getClearResetGen() &&
    isEditStatusCheckTokenCurrent(identityKey, token);

  const ac = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;

  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      ac.abort();
      reject(new Error("EDIT_STATUS_TIMEOUT"));
    }, timeoutMs);
  });

  const requestPromise = (async (): Promise<{
    res: Response;
    rawBody: unknown;
    jsonFailed: boolean;
  }> => {
    const res = await fetchFn(`/api/edits/${encodeURIComponent(editId)}`, {
      cache: "no-store",
      signal: ac.signal,
    });
    let rawBody: unknown = null;
    let jsonFailed = false;
    try {
      rawBody = await res.json();
    } catch {
      rawBody = null;
      jsonFailed = true;
    }
    return { res, rawBody, jsonFailed };
  })();
  // Prevent unhandledRejection if a non-abortable hanging fetch rejects after timeout.
  requestPromise.catch(() => {});

  try {
    const { res, rawBody, jsonFailed } = await Promise.race([
      requestPromise,
      timeoutPromise,
    ]);

    if (!isStillCurrent()) {
      return {
        ok: false,
        status: null,
        message: "Edit status check superseded or cleared.",
      };
    }

    if (res.status === 410 || res.status === 404) {
      const msg =
        res.status === 410
          ? "Edit status returned 410 (unavailable/evicted). This does not prove the edit never executed; unresolved entry and duplicate-prevention key are preserved."
          : "Edit status returned 404 (not found). This does not prove the edit never executed; unresolved entry and duplicate-prevention key are preserved.";
      markClientEditUncertain(identityKey, editId, {
        unavailable: true,
        expectedIdempotencyKey,
      });
      updateClientEditStatusCheck(identityKey, msg, token);
      return { ok: false, status: res.status, message: msg };
    }

    if (!res.ok) {
      const errBody = rawBody as Partial<ApiErrorResponse> | null;
      const errText =
        typeof errBody?.error === "string" && errBody.error.trim().length > 0
          ? errBody.error.trim()
          : "";
      const msg = errText
        ? `Status check failed (HTTP ${res.status}): ${errText} Unresolved entry and duplicate-prevention key are preserved.`
        : `Status check failed (HTTP ${res.status}). Unresolved entry and duplicate-prevention key are preserved.`;
      updateClientEditStatusCheck(identityKey, msg, token);
      return { ok: false, status: res.status, message: msg };
    }

    if (
      jsonFailed ||
      !isValidEditRetrievePayload(rawBody, {
        editId,
        conversationId: entry.conversationId,
        source: entry.source,
      })
    ) {
      const msg =
        "Status check returned a malformed or mismatched edit payload. Unresolved entry and duplicate-prevention key are preserved.";
      updateClientEditStatusCheck(identityKey, msg, token);
      return { ok: false, status: res.status, message: msg };
    }

    const snap = rawBody.snapshot;
    if (!snap.terminal) {
      const msg = `Edit is still ${snap.status.replace("_", " ")} (${snap.phase.replace(/_/g, " ")}). Check status again later.`;
      updateClientEditStatusCheck(identityKey, msg, token);
      return { ok: true, status: res.status, message: msg };
    }

    // Authoritative terminal snapshot (completed or failed) — attach strictly to originating thread.
    const responseSnap = editJobSnapshotToResponseSnapshot(snap);
    const bound = bindAcceptedEditResponse({
      threads: deps.getThreads(),
      originatingLocalThreadId: entry.originatingLocalThreadId,
      editId: snap.id,
      conversationId: snap.conversationId,
      source: snap.source,
      model: snap.model,
      mode: "mock",
      userPrompt: entry.prompt ?? "",
      createdAt: (deps.now ?? Date.now)(),
    });
    if (!bound.attached) {
      const msg =
        "Edit reached a terminal state, but its originating thread is no longer available locally. Unresolved entry and duplicate-prevention key are preserved.";
      updateClientEditStatusCheck(identityKey, msg, token);
      return { ok: false, status: res.status, message: msg };
    }

    const updated = mapTurnInThreads(bound.threads, snap.id, (turn) => {
      if (turn.snapshot !== null) {
        const evalRes = evaluateSnapshotUpdate({
          turn,
          snapshot: responseSnap,
          source: "get",
        });
        if (!evalRes.accept) {
          return turn;
        }
      }
      return {
        ...turn,
        snapshot: responseSnap,
        streamError: null,
        streamClosed: true,
        lastKnownStatus: responseSnap.status,
        lastKnownPhase: responseSnap.phase,
        lastKnownSequenceNumber: responseSnap.sequenceNumber,
        lastKnownTerminal: responseSnap.terminal,
        lastKnownWaitingForInput: false,
        lastKnownHasPendingSubmission: false,
        hydrationState: "hydrated",
        hydrationError: null,
      };
    });

    if (updated.changed) {
      deps.commitThreads(updated.threads, { persist: true });
    } else if (bound.threads !== deps.getThreads()) {
      deps.commitThreads(bound.threads, { persist: true });
    }

    clearClientEditKey(identityKey, expectedIdempotencyKey);
    const msg =
      snap.status === "completed"
        ? "Edit completed and attached to its originating thread."
        : `Edit failed: ${snap.error?.message ?? "No failure details returned."} Attached to its originating thread without automatic retry.`;
    return { ok: true, status: res.status, message: msg };
  } catch (err) {
    if (!isStillCurrent()) {
      return {
        ok: false,
        status: null,
        message: "Edit status check superseded or cleared.",
      };
    }
    const isTimeout =
      timedOut ||
      (err instanceof Error &&
        (err.message === "EDIT_STATUS_TIMEOUT" || err.name === "AbortError"));
    const msg = isTimeout
      ? "Edit status check timed out before confirmation. Unresolved entry and duplicate-prevention key are preserved; you can check again."
      : "Could not reach the server to check edit status. Unresolved entry and duplicate-prevention key are preserved; you can check again.";
    updateClientEditStatusCheck(identityKey, msg, token);
    return { ok: false, status: null, message: msg };
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
    releaseEditStatusCheckToken(identityKey, token);
  }
}

function makeUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}-${Math.random()
    .toString(36)
    .slice(2)}`;
}

interface ManagedStream {
  source: EventSource;
  closeIntentionally: () => void;
}

interface InitialThreadState {
  threads: LocalThread[];
  activeLocalThreadId: string;
  storageWarning: string | null;
}

function createInitialThreadState(): InitialThreadState {
  const storage = getBrowserLocalStorage();
  const loaded = loadPersistedThreads(storage);
  const restoredThreads = loaded.data.threads.map(persistedThreadToLocal);

  let warning: string | null = null;
  if (loaded.storageUnavailable) {
    warning = "Local storage is unavailable; thread list is kept in memory only.";
  } else if (loaded.parseError) {
    warning = "Saved thread metadata was invalid and ignored.";
  }

  if (restoredThreads.length > 0) {
    const chosenId =
      loaded.data.activeLocalThreadId &&
      restoredThreads.some(
        (t) => t.localThreadId === loaded.data.activeLocalThreadId
      )
        ? loaded.data.activeLocalThreadId
        : restoredThreads[restoredThreads.length - 1].localThreadId;
    return {
      threads: restoredThreads,
      activeLocalThreadId: chosenId,
      storageWarning: warning,
    };
  }

  const draft = createDraftThread(makeUuid(), Date.now());
  return {
    threads: [draft],
    activeLocalThreadId: draft.localThreadId,
    storageWarning: warning,
  };
}

function parseFiniteTimestamp(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * Shared Case A/B monotonicity check (evaluated independently at turn level
 * and per entry):
 * - Case B (strictly newer): incomingMs is finite and strictly greater than
 *   any present lastCheckedAt and any present lastErrorAt.
 * - Case A (older, tied, or unparseable timestamp): returns false.
 */
function isStrictlyNewerReconcileTimestamp(
  existing: ReconciliationMeta | null | undefined,
  incomingMs: number
): boolean {
  if (!Number.isFinite(incomingMs)) return false;
  if (!existing) return true;
  if (existing.lastCheckedAt !== null && existing.lastCheckedAt !== undefined) {
    const prevChecked = parseFiniteTimestamp(existing.lastCheckedAt);
    if (prevChecked === null || incomingMs <= prevChecked) return false;
  }
  if (existing.lastErrorAt !== null && existing.lastErrorAt !== undefined) {
    const prevErr = parseFiniteTimestamp(existing.lastErrorAt);
    if (prevErr === null || incomingMs <= prevErr) return false;
  }
  return true;
}

function isCooldownActive(
  cooldownUntil: number | null | undefined,
  nowMs: number
): boolean {
  if (cooldownUntil === null || cooldownUntil === undefined) return false;
  const parsed = parseFiniteTimestamp(cooldownUntil);
  return parsed !== null && parsed > nowMs;
}

function findTurnByResponseId(
  threads: LocalThread[],
  responseId: string
): { thread: LocalThread; turn: ConversationTurn } | null {
  for (const thread of threads) {
    const turn = thread.turns.find((t) => t.responseId === responseId);
    if (turn) return { thread, turn };
  }
  return null;
}

function mapTurnInThreads(
  threads: LocalThread[],
  responseId: string,
  updater: (turn: ConversationTurn) => ConversationTurn
): { threads: LocalThread[]; changed: boolean } {
  let changed = false;
  const nextThreads = threads.map((thread) => {
    const idx = thread.turns.findIndex((t) => t.responseId === responseId);
    if (idx === -1) return thread;
    const prevTurn = thread.turns[idx];
    const nextTurn = updater(prevTurn);
    if (nextTurn === prevTurn) return thread;
    changed = true;
    const nextTurns = thread.turns.slice();
    nextTurns[idx] = nextTurn;
    return {
      ...thread,
      updatedAt: Math.max(thread.updatedAt, nextTurn.createdAt),
      turns: nextTurns,
    };
  });
  return { threads: changed ? nextThreads : threads, changed };
}

export function useAgentChat() {
  const initialRef = useRef<InitialThreadState | null>(null);
  if (initialRef.current === null) {
    initialRef.current = createInitialThreadState();
  }

  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [healthError, setHealthError] = useState(false);
  const [threads, setThreads] = useState<LocalThread[]>(
    () => initialRef.current!.threads
  );
  const [activeLocalThreadId, setActiveLocalThreadId] = useState<string>(
    () => initialRef.current!.activeLocalThreadId
  );
  const [storageWarningState, setStorageWarningState] =
    useState<StorageWarningState | null>(() =>
      initialRef.current!.storageWarning
        ? buildStorageUnavailableWarning(initialRef.current!.storageWarning)
        : null
    );
  const storageWarningStateRef = useRef<StorageWarningState | null>(
    initialRef.current!.storageWarning
      ? buildStorageUnavailableWarning(initialRef.current!.storageWarning)
      : null
  );
  const storageWarning = storageWarningState?.message ?? null;
  const [hydrationPausedReason, setHydrationPausedReason] = useState<
    | "health_unavailable"
    | "missing_api_key"
    | "rate_limited"
    | "service_unavailable"
    | null
  >(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitErrorByThread, setSubmitErrorByThread] = useState<
    Record<string, string>
  >({});
  const [unresolvedChats, setUnresolvedChats] = useState<ClientChatEntry[]>(() =>
    getUnresolvedChats()
  );
  const submitError = submitErrorByThread[activeLocalThreadId] ?? null;
  const [submissions, setSubmissions] = useState<
    Record<string, AnswerSubmissionState>
  >({});
  const [reconcilingIds, setReconcilingIds] = useState<Record<string, boolean>>(
    {}
  );
  // Display-only per-response metadata; NEVER mutates submissionsRef or locks.
  const [reconcileMetaByResponse, setReconcileMetaByResponse] = useState<
    Record<string, ReconciliationMeta>
  >({});

  const threadsRef = useRef<LocalThread[]>(initialRef.current.threads);
  const activeLocalThreadIdRef = useRef<string>(
    initialRef.current.activeLocalThreadId
  );
  const submittingRef = useRef(false);
  const sourcesRef = useRef<Map<string, ManagedStream>>(new Map());
  // Synchronous central in-memory map guarding double-clicks / double-Enter.
  const submissionsRef = useRef<Map<string, AnswerSubmissionState>>(new Map());
  const inFlightSubmitKeysRef = useRef<Set<string>>(new Set());
  const reconcilingRef = useRef<Map<string, InFlightReconcileEntry>>(new Map());
  const nextReconcileTokenRef = useRef(0);
  const healthRef = useRef<HealthResponse | null>(null);
  const healthModeRef = useRef<AppMode | null>(null);
  const hydrationGenRef = useRef(0);
  const clearResetGenRef = useRef(0);
  const opRevisionRef = useRef(0);
  const latestGetRevRef = useRef<Map<string, number>>(new Map());
  const latestAnswerRevRef = useRef<Map<string, number>>(new Map());
  const latestSnapshotRevRef = useRef<Map<string, number>>(new Map());
  const hydrationAbortRef = useRef<AbortController | null>(null);
  const hydratedThreadGenKeyRef = useRef<string | null>(null);

  const applyStorageWarning = useCallback(
    (next: StorageWarningState | null, clearCurrentIfResolved = false) => {
      const resolved = selectStorageWarning({
        current: storageWarningStateRef.current,
        next,
        clearCurrentIfResolved,
      });
      storageWarningStateRef.current = resolved;
      setStorageWarningState(resolved);
    },
    []
  );

  const setThreadSubmitError = useCallback(
    (localThreadId: string, message: string) => {
      setSubmitErrorByThread((prev) => ({
        ...prev,
        [localThreadId]: message,
      }));
    },
    []
  );

  const clearThreadSubmitError = useCallback((localThreadId: string) => {
    setSubmitErrorByThread((prev) => {
      if (!(localThreadId in prev)) return prev;
      const copy = { ...prev };
      delete copy[localThreadId];
      return copy;
    });
  }, []);

  const bumpGetRevision = useCallback((responseId: string): number => {
    const rev = ++opRevisionRef.current;
    latestGetRevRef.current.set(responseId, rev);
    return rev;
  }, []);

  const bumpAnswerRevision = useCallback((responseId: string): number => {
    const rev = ++opRevisionRef.current;
    latestAnswerRevRef.current.set(responseId, rev);
    return rev;
  }, []);

  const bumpSnapshotRevision = useCallback((responseId: string): number => {
    const rev = ++opRevisionRef.current;
    latestSnapshotRevRef.current.set(responseId, rev);
    return rev;
  }, []);

  const persistThreads = useCallback(
    (nextThreads: LocalThread[], nextActiveId: string) => {
      const storage = getBrowserLocalStorage();
      const clearFailedActive =
        storageWarningStateRef.current?.kind === "clear_failed";
      const {
        payload,
        droppedActiveTurnIds,
        droppedThreadActiveTurnIds,
        droppedThreadIds,
      } = buildPersistedPayload(nextThreads, nextActiveId);
      const saved = savePersistedThreads(storage, payload, {
        clearFailedActive,
      });
      if (saved.unsupportedSchemaVersion) {
        applyStorageWarning(
          buildUnsupportedSchemaWarning(
            saved.storedVersion ?? THREAD_SCHEMA_VERSION + 1
          )
        );
        return;
      }
      if (!saved.ok) {
        applyStorageWarning(
          buildStorageUnavailableWarning(
            saved.error ??
              "Browser storage is unavailable; continuing in memory only."
          )
        );
        return;
      }
      const pruneWarning = buildPruningWarning({
        droppedActiveTurnIds: [
          ...droppedActiveTurnIds,
          ...saved.mergedDroppedActiveTurnIds,
          ...saved.quotaDroppedActiveTurnIds,
        ],
        droppedThreadActiveTurnIds: [
          ...droppedThreadActiveTurnIds,
          ...saved.mergedDroppedThreadActiveTurnIds,
          ...saved.quotaDroppedThreadActiveTurnIds,
        ],
        droppedThreadIds: [
          ...droppedThreadIds,
          ...saved.mergedDroppedThreadIds,
          ...saved.quotaDroppedThreadIds,
        ],
        quotaFallbackUsed: saved.quotaFallbackUsed,
      });
      // Do NOT clear clear_failed merely because setItem() succeeded; only a
      // verified-successful removeItem() resolves clear_failed.
      if (clearFailedActive) {
        applyStorageWarning(pruneWarning, false);
        return;
      }
      // Successful setItem genuinely overwrote the key -> safe to clear prior failure warning.
      applyStorageWarning(pruneWarning, true);
    },
    [applyStorageWarning]
  );

  const commitThreads = useCallback(
    (
      nextThreads: LocalThread[],
      options?: { nextActiveId?: string; persist?: boolean }
    ) => {
      threadsRef.current = nextThreads;
      setThreads(nextThreads);
      const effectiveActiveId =
        options?.nextActiveId ?? activeLocalThreadIdRef.current;
      if (options?.nextActiveId !== undefined) {
        activeLocalThreadIdRef.current = options.nextActiveId;
        setActiveLocalThreadId(options.nextActiveId);
      }
      if (options?.persist) {
        persistThreads(nextThreads, effectiveActiveId);
      }
    },
    [persistThreads]
  );

  const updateTurn = useCallback(
    (
      responseId: string,
      updater: (turn: ConversationTurn) => ConversationTurn,
      persist = false
    ): boolean => {
      const { threads: nextThreads, changed } = mapTurnInThreads(
        threadsRef.current,
        responseId,
        updater
      );
      if (changed) {
        commitThreads(nextThreads, { persist });
      }
      return changed;
    },
    [commitThreads]
  );

  const setSubmissionEntry = useCallback((entry: AnswerSubmissionState) => {
    submissionsRef.current.set(entry.key, entry);
    setSubmissions((prev) => ({ ...prev, [entry.key]: entry }));
  }, []);

  const closeStream = useCallback((responseId: string) => {
    const existing = sourcesRef.current.get(responseId);
    if (existing) {
      sourcesRef.current.delete(responseId);
      existing.closeIntentionally();
    }
  }, []);

  const closeAllStreams = useCallback(() => {
    const entries = Array.from(sourcesRef.current.values());
    sourcesRef.current.clear();
    for (const entry of entries) {
      entry.closeIntentionally();
    }
  }, []);

  /**
   * Closes active SSE streams specifically for a recoverable thread switch
   * (selectThread / startNewThread), marking non-terminal closed turns so
   * returning to the originating thread resumes/reconciles them automatically.
   * Distinct from closeAllStreams() used for unmount and explicit clearing.
   */
  const closeStreamsForThreadSwitch = useCallback((): LocalThread[] => {
    const closedIds = Array.from(sourcesRef.current.keys());
    closeAllStreams();
    if (closedIds.length === 0) {
      return threadsRef.current;
    }
    const { threads: nextThreads } = markStreamsClosedForThreadSwitch(
      threadsRef.current,
      closedIds
    );
    return nextThreads;
  }, [closeAllStreams]);

  const cancelActiveHydration = useCallback(() => {
    hydrationGenRef.current += 1;
    const removedIds = invalidateStaleHydrationEntries(
      reconcilingRef.current,
      hydrationGenRef.current
    );
    if (removedIds.length > 0) {
      setReconcilingIds((prev) => {
        let changed = false;
        const copy = { ...prev };
        for (const id of removedIds) {
          if (id in copy) {
            delete copy[id];
            changed = true;
          }
        }
        return changed ? copy : prev;
      });
    }
    if (hydrationAbortRef.current) {
      hydrationAbortRef.current.abort();
      hydrationAbortRef.current = null;
    }
  }, []);

  const syncUnresolvedChats = useCallback(() => {
    setUnresolvedChats(getUnresolvedChats());
  }, []);

  const handleHealthRefresh = useCallback((nextHealth: HealthResponse) => {
    healthRef.current = nextHealth;
    healthModeRef.current = nextHealth.mode;
    setHealth(nextHealth);
    setHealthError(false);
  }, []);

  // Load backend health state so mode/missing-key notices & mode-safe hydration are accurate.
  useEffect(() => {
    let active = true;
    const ac = new AbortController();

    fetch("/api/health", { cache: "no-store", signal: ac.signal })
      .then(async (res) => {
        if (!res.ok) return null;
        return (await res.json()) as HealthResponse;
      })
      .then((data) => {
        if (!active) return;
        if (data) {
          healthRef.current = data;
          healthModeRef.current = data.mode;
          setHealth(data);
          setHealthError(false);
        } else {
          setHealthError(true);
        }
      })
      .catch(() => {
        if (active && !ac.signal.aborted) {
          setHealthError(true);
        }
      });

    return () => {
      active = false;
      ac.abort();
      cancelActiveHydration();
      closeAllStreams();
    };
  }, [cancelActiveHydration, closeAllStreams]);

  // Cross-tab storage listener: ignores removal/clear events for drafts & active streams,
  // and ignores incoming payloads while clear_failed is active to prevent resurrection.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onStorage = (event: StorageEvent) => {
      if (event.key !== THREAD_STORAGE_KEY && event.key !== null) return;
      const clearFailedActive =
        storageWarningStateRef.current?.kind === "clear_failed";
      const merged = mergeStorageEventUpdate({
        currentThreads: threadsRef.current,
        currentActiveLocalThreadId: activeLocalThreadIdRef.current,
        rawNewValue: event.newValue,
        clearFailedActive,
      });
      if (clearFailedActive) {
        return;
      }
      if (merged.ignoredClear) {
        // Keep unsaved draft state and do NOT close in-flight streams.
        return;
      }
      if (merged.parseError) {
        return;
      }
      for (const respId of merged.changedResponseIds) {
        bumpSnapshotRevision(respId);
      }
      commitThreads(merged.threads, { persist: false });
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [bumpSnapshotRevision, commitThreads]);

  const syncSubmissionsWithSnapshot = useCallback(
    (
      responseId: string,
      snapshot: ResponseSnapshot,
      successfulGet?: { nowMs: number; outcome: "updated" | "unchanged" }
    ) => {
      // Edit turns never enter Feature 1 answer, pending-submission, or reconciliation paths.
      if (isEditTurn(findTurnByResponseId(threadsRef.current, responseId)?.turn)) {
        return;
      }
      const pendingIds = new Set(snapshot.pendingInputs.map((p) => p.id));
      const snapPendingSub = snapshot.pendingSubmission;

      for (const entry of Array.from(submissionsRef.current.values())) {
        if (entry.responseId !== responseId) continue;
        // Independent per-entry Case A/B & active-cooldown check using the pass's single nowMs.
        // Omit/withhold metadata on active cooldown or Case A (older/tied/unparseable).
        let entryMeta: ReconciliationMeta | undefined;
        if (
          successfulGet &&
          !isCooldownActive(entry.cooldownUntil, successfulGet.nowMs) &&
          isStrictlyNewerReconcileTimestamp(
            entry.reconciliationMeta,
            successfulGet.nowMs
          )
        ) {
          entryMeta = mergeReconcileMetaOnSuccess(
            successfulGet.nowMs,
            successfulGet.outcome
          );
        }
        const nextEntry = syncSubmissionEntryWithSnapshot(
          entry,
          snapshot,
          pendingIds,
          entryMeta
        );
        if (nextEntry !== entry) {
          setSubmissionEntry(nextEntry);
        }
      }

      // Record externally discovered pending_submission with idempotencyKey: null
      // so the UI disables blind retry honestly.
      if (snapPendingSub) {
        const subKey = answerSubmissionKey(
          responseId,
          snapPendingSub.inputRequestId
        );
        if (!submissionsRef.current.has(subKey)) {
          const initialMeta = successfulGet
            ? mergeReconcileMetaOnSuccess(
                successfulGet.nowMs,
                successfulGet.outcome
              )
            : null;
          setSubmissionEntry({
            key: subKey,
            responseId,
            inputRequestId: snapPendingSub.inputRequestId,
            idempotencyKey: null,
            submittedPayload: null,
            status: "pending_submission",
            errorCode: snapPendingSub.error.code,
            errorMessage: snapPendingSub.error.message,
            retryAfterSeconds: null,
            cooldownUntil: null,
            reconciliationRequired: false,
            refreshRequired: true,
            lockRetained: true,
            pendingSubmission: snapPendingSub,
            editLocked: true,
            reconciliationMeta: initialMeta,
            mode: snapshot.isMock ? "mock" : "live",
          });
        }
      }
    },
    [setSubmissionEntry]
  );

  const openStream = useCallback(
    (responseId: string): boolean => {
      const foundOwner = findTurnByResponseId(threadsRef.current, responseId);
      const streamDecision = canOpenStreamForTurn({
        turn: foundOwner?.turn,
        ownerLocalThreadId: foundOwner?.thread.localThreadId,
        activeLocalThreadId: activeLocalThreadIdRef.current,
        healthMode: healthModeRef.current,
      });
      if (!streamDecision.allowed) {
        return false;
      }

      const activeIds = new Set(sourcesRef.current.keys());
      if (!canOpenAdditionalStream(activeIds, responseId)) {
        updateTurn(responseId, (turn) => ({
          ...turn,
          streamError: {
            code: "stream_limit_reached",
            message:
              "Maximum of 2 live streams are active. Use Check status or reconnect once another stream finishes.",
          },
          streamClosed: true,
        }));
        return false;
      }

      closeStream(responseId);

      const editTurnStream = isEditTurn(foundOwner?.turn);
      const url = editTurnStream
        ? `/api/edits/${encodeURIComponent(responseId)}/stream`
        : `/api/responses/${encodeURIComponent(responseId)}/stream`;
      const source = new EventSource(url);
      let closedIntentionally = false;
      let reachedTerminal = false;

      const managed: ManagedStream = {
        source,
        closeIntentionally: () => {
          closedIntentionally = true;
          source.close();
        },
      };
      sourcesRef.current.set(responseId, managed);

      const isCurrentSource = () =>
        sourcesRef.current.get(responseId)?.source === source;

      source.addEventListener("snapshot", (event) => {
        if (closedIntentionally || !isCurrentSource()) return;
        try {
          const rawParsed = JSON.parse(
            (event as MessageEvent<string>).data
          ) as ResponseSnapshot | EditJobSnapshot;
          const snapshot: ResponseSnapshot =
            editTurnStream || (rawParsed as { kind?: unknown })?.kind === "edit"
              ? editJobSnapshotToResponseSnapshot(rawParsed as EditJobSnapshot)
              : (rawParsed as ResponseSnapshot);

          const found = findTurnByResponseId(threadsRef.current, responseId);
          if (!found) {
            reachedTerminal = true;
            closeStream(responseId);
            return;
          }

          const evalRes = evaluateSnapshotUpdate({
            turn: found.turn,
            snapshot,
            source: "sse",
          });

          if (!evalRes.accept) {
            if (evalRes.reason === "conversation_mismatch") {
              reachedTerminal = true;
              closeStream(responseId);
              updateTurn(responseId, (turn) => ({
                ...turn,
                streamError: {
                  code: "conversation_mismatch",
                  message:
                    "Ignored a mismatched response snapshot from the server. Refresh status to inspect.",
                },
                streamClosed: true,
              }));
            }
            return;
          }

          const stopHere = !canResumeStream(snapshot);
          bumpSnapshotRevision(responseId);

          updateTurn(
            responseId,
            (turn) => ({
              ...turn,
              snapshot,
              lastKnownStatus: snapshot.status,
              lastKnownPhase: snapshot.phase,
              lastKnownSequenceNumber: snapshot.sequenceNumber,
              lastKnownTerminal: snapshot.terminal,
              lastKnownWaitingForInput: snapshot.waitingForInput,
              lastKnownHasPendingSubmission: Boolean(snapshot.pendingSubmission),
              hydrationState: "hydrated",
              hydrationError: null,
              streamError: null,
              streamClosed: stopHere,
            }),
            true
          );

          syncSubmissionsWithSnapshot(responseId, snapshot);

          if (stopHere) {
            reachedTerminal = true;
            closeStream(responseId);
          }
        } catch {
          // Ignore malformed event frame safely.
        }
      });

      source.addEventListener("done", () => {
        if (closedIntentionally || !isCurrentSource()) return;
        reachedTerminal = true;
        updateTurn(responseId, (turn) => ({ ...turn, streamClosed: true }));
        closeStream(responseId);
      });

      source.addEventListener("error_event", (event) => {
        if (closedIntentionally || !isCurrentSource()) return;
        reachedTerminal = true;
        let payload: ApiErrorResponse = {
          error: "The response stream encountered an error.",
          code: "stream_error",
        };
        try {
          const raw = (event as MessageEvent<string>).data;
          if (raw) payload = JSON.parse(raw) as ApiErrorResponse;
        } catch {
          // Keep default safe message.
        }
        updateTurn(responseId, (turn) => ({
          ...turn,
          streamError: { code: payload.code, message: payload.error },
          streamClosed: true,
        }));
        closeStream(responseId);
      });

      source.onerror = () => {
        // Explicitly close so native EventSource never loops on 404/502/network errors.
        const action = classifyStreamError({
          closedIntentionally,
          reachedTerminal,
          isCurrentSource: isCurrentSource(),
        });
        if (action === "ignore") {
          source.close();
          if (isCurrentSource()) {
            sourcesRef.current.delete(responseId);
          }
          return;
        }
        closeStream(responseId);
        updateTurn(responseId, (turn) => ({
          ...turn,
          streamError: {
            code: "connection_interrupted",
            message:
              "Connection to the live stream was interrupted. Your remote task was not cancelled automatically.",
          },
          streamClosed: true,
        }));
      };

      return true;
    },
    [bumpSnapshotRevision, closeStream, syncSubmissionsWithSnapshot, updateTurn]
  );

  const reconcileResponse = useCallback(
    async (
      responseId: string,
      options?: {
        signal?: AbortSignal;
        generation?: number;
        allowResumeStream?: boolean;
      }
    ): Promise<{
      snapshot: ResponseSnapshot | null;
      httpStatus: number | null;
      aborted: boolean;
    }> => {
      if (reconcilingRef.current.has(responseId)) {
        return { snapshot: null, httpStatus: null, aborted: false };
      }

      const foundBefore = findTurnByResponseId(threadsRef.current, responseId);
      const currentMode = healthModeRef.current;
      const readModeDecision = checkTurnModeForRead(
        foundBefore?.turn,
        currentMode
      );
      if (!readModeDecision.allowed) {
        if (readModeDecision.reason === "health_unavailable") {
          setHydrationPausedReason("health_unavailable");
          updateTurn(responseId, (turn) =>
            turn.hydrationState === "loading"
              ? { ...turn, hydrationState: "idle" }
              : turn
          );
        } else {
          updateTurn(responseId, (turn) => ({
            ...turn,
            hydrationState: "mode_mismatch",
            hydrationError: null,
          }));
        }
        return { snapshot: null, httpStatus: null, aborted: false };
      }

      const reqToken = ++nextReconcileTokenRef.current;
      reconcilingRef.current.set(responseId, {
        token: reqToken,
        generation: options?.generation,
      });
      setReconcilingIds((prev) => ({ ...prev, [responseId]: true }));
      const reqClearGen = clearResetGenRef.current;
      const reqGetRev = bumpGetRevision(responseId);
      const reqAnswerRev = latestAnswerRevRef.current.get(responseId) ?? 0;
      const reqSnapshotRev = latestSnapshotRevRef.current.get(responseId) ?? 0;

      const isStaleGeneration = () =>
        (options?.generation !== undefined &&
          options.generation !== hydrationGenRef.current) ||
        reqClearGen !== clearResetGenRef.current;

      const canApplyResult = (phase: "success_200" | "failure") =>
        shouldApplyReconcileResult({
          requestClearGen: reqClearGen,
          currentClearGen: clearResetGenRef.current,
          requestGetRev: reqGetRev,
          latestGetRev: latestGetRevRef.current.get(responseId) ?? reqGetRev,
          requestAnswerRev: reqAnswerRev,
          latestAnswerRev:
            latestAnswerRevRef.current.get(responseId) ?? reqAnswerRev,
          requestSnapshotRev: reqSnapshotRev,
          latestSnapshotRev:
            latestSnapshotRevRef.current.get(responseId) ?? reqSnapshotRev,
          phase,
        });

      try {
        const editTurnGet = isEditTurn(foundBefore?.turn);
        const getUrl = editTurnGet
          ? `/api/edits/${encodeURIComponent(responseId)}`
          : `/api/responses/${encodeURIComponent(responseId)}`;
        const res = await fetch(getUrl, {
          method: "GET",
          cache: "no-store",
          signal: options?.signal,
        });

        if (options?.signal?.aborted || isStaleGeneration()) {
          return { snapshot: null, httpStatus: null, aborted: true };
        }

        if (!res.ok) {
          let errMessage = "Could not refresh the response status.";
          try {
            const errBody = (await res.json()) as Partial<ApiErrorResponse>;
            if (typeof errBody.error === "string" && errBody.error.trim()) {
              errMessage = errBody.error;
            }
          } catch {
            // Keep fallback.
          }

          if (options?.signal?.aborted || isStaleGeneration() || !canApplyResult("failure")) {
            return { snapshot: null, httpStatus: res.status, aborted: true };
          }

          const nowMs = Date.now();
          setReconcileMetaByResponse((prev) => ({
            ...prev,
            [responseId]: mergeReconcileMetaOnFailure(
              prev[responseId],
              nowMs,
              errMessage
            ),
          }));
          for (const entry of Array.from(submissionsRef.current.values())) {
            if (entry.responseId === responseId) {
              setSubmissionEntry(
                applyReconcileFailureToSubmission(
                  entry,
                  mergeReconcileMetaOnFailure(
                    entry.reconciliationMeta,
                    nowMs,
                    errMessage
                  )
                )
              );
            }
          }

          if (res.status === 404) {
            updateTurn(responseId, (turn) => ({
              ...turn,
              hydrationState: "unavailable",
              hydrationError:
                "This response is no longer available on the server (404).",
              streamClosed: true,
            }));
          } else {
            // Always exit "loading" on HTTP error (both auto and manual Load turn).
            updateTurn(responseId, (turn) => ({
              ...turn,
              hydrationState: "error",
              hydrationError: errMessage,
            }));
          }

          // Never loop on retrieve_timeout / 429 / 5xx / network errors.
          return { snapshot: null, httpStatus: res.status, aborted: false };
        }

        let data: RetrieveResponse | EditRetrieveResponse | null = null;
        try {
          data = (await res.json()) as RetrieveResponse | EditRetrieveResponse;
        } catch {
          data = null;
        }
        if (options?.signal?.aborted || isStaleGeneration() || !canApplyResult("success_200")) {
          return { snapshot: null, httpStatus: res.status, aborted: true };
        }

        const rawSnap = data?.snapshot;
        const nextSnap: ResponseSnapshot | undefined =
          rawSnap &&
          (isEditTurn(foundBefore?.turn) ||
            (rawSnap as { kind?: unknown }).kind === "edit")
            ? editJobSnapshotToResponseSnapshot(rawSnap as EditJobSnapshot)
            : (rawSnap as ResponseSnapshot | undefined);
        const foundNow = findTurnByResponseId(threadsRef.current, responseId);
        if (!foundNow) {
          return { snapshot: null, httpStatus: 200, aborted: false };
        }

        const decision = evaluateGetReconciliation({
          turn: foundNow.turn,
          snapshot: nextSnap,
        });

        if (
          decision.reason === "invalid_snapshot" ||
          decision.reason === "conversation_mismatch"
        ) {
          if (!canApplyResult("failure")) {
            return { snapshot: null, httpStatus: 200, aborted: true };
          }
          const errMsg =
            decision.errorMessage ??
            "Server returned an invalid or mismatched snapshot.";
          const nowMs = Date.now();
          setReconcileMetaByResponse((prev) => ({
            ...prev,
            [responseId]: mergeReconcileMetaOnFailure(
              prev[responseId],
              nowMs,
              errMsg
            ),
          }));
          updateTurn(responseId, (turn) => ({
            ...turn,
            hydrationState: "error",
            hydrationError: errMsg,
            ...(decision.reason === "conversation_mismatch"
              ? {
                  streamError: {
                    code: "conversation_mismatch",
                    message: errMsg,
                  },
                }
              : {}),
            streamClosed: true,
          }));
          return { snapshot: null, httpStatus: 200, aborted: false };
        }

        if (
          decision.reason === "stale_sequence" ||
          decision.reason === "terminal_regression"
        ) {
          // Do NOT bump snapshotRev, reopen streams, sync submissions, overwrite
          // lastKnown* metadata, or apply the lastCheckedAt success merge.
          const rejectionAction = resolveRejectedGetMutation({
            hasLoadedSnapshot: foundNow.turn.snapshot !== null,
            canApplyFailure: canApplyResult("failure"),
            requestClearGen: reqClearGen,
            currentClearGen: clearResetGenRef.current,
            requestGetRev: reqGetRev,
            latestGetRev: latestGetRevRef.current.get(responseId) ?? reqGetRev,
            requestAnswerRev: reqAnswerRev,
            latestAnswerRev:
              latestAnswerRevRef.current.get(responseId) ?? reqAnswerRev,
            currentHydrationState: foundNow.turn.hydrationState,
          });
          if (rejectionAction === "write_error") {
            updateTurn(responseId, (turn) => ({
              ...turn,
              hydrationState: decision.nextHydrationState,
              hydrationError: decision.errorMessage,
            }));
          } else if (rejectionAction === "reset_loading_to_idle") {
            updateTurn(responseId, (turn) =>
              turn.hydrationState === "loading" && turn.snapshot === null
                ? { ...turn, hydrationState: "idle" }
                : turn
            );
          }
          return { snapshot: null, httpStatus: 200, aborted: false };
        }

        const validSnap = nextSnap as ResponseSnapshot;
        const shouldResumeOnActiveThread =
          decision.shouldResumeStream &&
          options?.allowResumeStream !== false &&
          canOpenStreamForTurn({
            turn: { ...foundNow.turn, hydrationState: "hydrated" },
            ownerLocalThreadId: foundNow.thread.localThreadId,
            activeLocalThreadId: activeLocalThreadIdRef.current,
            healthMode: healthModeRef.current,
          }).allowed;

        if (decision.acceptTurnSnapshot) {
          bumpSnapshotRevision(responseId);
          updateTurn(
            responseId,
            (turn) => ({
              ...turn,
              snapshot: validSnap,
              lastKnownStatus: validSnap.status,
              lastKnownPhase: validSnap.phase,
              lastKnownSequenceNumber: validSnap.sequenceNumber,
              lastKnownTerminal: validSnap.terminal,
              lastKnownWaitingForInput: validSnap.waitingForInput,
              lastKnownHasPendingSubmission: Boolean(validSnap.pendingSubmission),
              hydrationState: "hydrated",
              hydrationError: null,
              streamError: null,
              streamClosed: !shouldResumeOnActiveThread,
            }),
            true
          );
        } else {
          updateTurn(responseId, (turn) => ({
            ...turn,
            hydrationState: "hydrated",
            hydrationError: null,
          }));
        }

        // Capture ONE nowMs for the entire successful-GET reconciliation pass.
        const nowChecked = Date.now();
        const outcomeLabel: "updated" | "unchanged" =
          decision.outcome === "updated" ? "updated" : "unchanged";
        // Turn-level Case A/B check (independent from per-entry checks below).
        setReconcileMetaByResponse((prev) => {
          const existingMeta = prev[responseId];
          if (!isStrictlyNewerReconcileTimestamp(existingMeta, nowChecked)) {
            return prev;
          }
          return {
            ...prev,
            [responseId]: mergeReconcileMetaOnSuccess(nowChecked, outcomeLabel),
          };
        });
        if (decision.shouldSyncSubmissions) {
          // Equal-sequence GET passes the latest in-memory snapshot (currentSnapshot);
          // accepted cold-restore / catch-up / strictly newer GET passes validSnap.
          // Pass incoming GET's own (nowMs, outcome) so each entry evaluates Case A/B
          // and active cooldown independently.
          const syncSnap = decision.acceptTurnSnapshot
            ? validSnap
            : foundNow.turn.snapshot!;
          syncSubmissionsWithSnapshot(responseId, syncSnap, {
            nowMs: nowChecked,
            outcome: outcomeLabel,
          });
        }

        if (shouldResumeOnActiveThread) {
          const latestOwner = findTurnByResponseId(
            threadsRef.current,
            responseId
          );
          if (
            canOpenStreamForTurn({
              turn: latestOwner?.turn,
              ownerLocalThreadId: latestOwner?.thread.localThreadId,
              activeLocalThreadId: activeLocalThreadIdRef.current,
              healthMode: healthModeRef.current,
            }).allowed
          ) {
            openStream(responseId);
          }
        }

        return { snapshot: validSnap, httpStatus: 200, aborted: false };
      } catch {
        if (options?.signal?.aborted || isStaleGeneration() || !canApplyResult("failure")) {
          return { snapshot: null, httpStatus: null, aborted: true };
        }
        const nowMs = Date.now();
        const errMessage =
          "Network error while checking status. Please try again later.";
        setReconcileMetaByResponse((prev) => ({
          ...prev,
          [responseId]: mergeReconcileMetaOnFailure(
            prev[responseId],
            nowMs,
            errMessage
          ),
        }));
        for (const entry of Array.from(submissionsRef.current.values())) {
          if (entry.responseId === responseId) {
            setSubmissionEntry(
              applyReconcileFailureToSubmission(
                entry,
                mergeReconcileMetaOnFailure(
                  entry.reconciliationMeta,
                  nowMs,
                  errMessage
                )
              )
            );
          }
        }
        // Always exit "loading" on network failure (both auto and manual Load turn).
        updateTurn(responseId, (turn) => ({
          ...turn,
          hydrationState: "error",
          hydrationError: errMessage,
        }));
        return { snapshot: null, httpStatus: null, aborted: false };
      } finally {
        if (
          reqClearGen === clearResetGenRef.current &&
          releaseReconcileEntry(reconcilingRef.current, responseId, reqToken)
        ) {
          setReconcilingIds((prev) => {
            if (!(responseId in prev)) return prev;
            const copy = { ...prev };
            delete copy[responseId];
            return copy;
          });
        }
      }
    },
    [
      bumpGetRevision,
      bumpSnapshotRevision,
      openStream,
      setSubmissionEntry,
      syncSubmissionsWithSnapshot,
      updateTurn,
    ]
  );

  // Mode-safe lazy hydration for the ACTIVE thread only (max 2 concurrent GETs,
  // halts on 429 or any 503, skips entirely when health missing or live FAL_KEY unset).
  useEffect(() => {
    const activeThread = threadsRef.current.find(
      (t) => t.localThreadId === activeLocalThreadId
    );
    if (!activeThread || activeThread.turns.length === 0) {
      setHydrationPausedReason(null);
      return;
    }

    if (!health) {
      setHydrationPausedReason(healthError ? "health_unavailable" : null);
      return;
    }

    const plan = planThreadHydration(activeThread, health);

    if (plan.skippedReason) {
      setHydrationPausedReason(plan.skippedReason);
      return;
    }

    setHydrationPausedReason(null);

    // Apply mode_mismatch & deferred states without issuing any GET.
    if (plan.modeMismatchIds.length > 0 || plan.deferredIds.length > 0) {
      const mismatchSet = new Set(plan.modeMismatchIds);
      const deferredSet = new Set(plan.deferredIds);
      const nextThreads = threadsRef.current.map((th) => {
        if (th.localThreadId !== activeLocalThreadId) return th;
        let changed = false;
        const nextTurns = th.turns.map((turn) => {
          if (mismatchSet.has(turn.responseId) && turn.hydrationState !== "mode_mismatch") {
            changed = true;
            return { ...turn, hydrationState: "mode_mismatch" as const };
          }
          if (deferredSet.has(turn.responseId) && turn.hydrationState === "idle") {
            changed = true;
            return { ...turn, hydrationState: "deferred" as const };
          }
          return turn;
        });
        return changed ? { ...th, turns: nextTurns } : th;
      });
      if (nextThreads !== threadsRef.current) {
        commitThreads(nextThreads, { persist: false });
      }
    }

    // Resume any in-progress hydrated turns whose streams stayed closed while
    // this thread was inactive in the background (respects MAX_ACTIVE_STREAMS).
    const resumeIds = planActiveThreadStreamResumes(activeThread, health);
    for (const respId of resumeIds) {
      if (!sourcesRef.current.has(respId)) {
        openStream(respId);
      }
    }

    const idleQueue = plan.autoQueue.filter((respId) => {
      const found = findTurnByResponseId(threadsRef.current, respId);
      return found?.turn.hydrationState === "idle";
    });
    if (idleQueue.length === 0) return;

    const genKey = `${activeLocalThreadId}:${health.mode}:${idleQueue.join(",")}`;
    if (hydratedThreadGenKeyRef.current === genKey) return;
    hydratedThreadGenKeyRef.current = genKey;

    cancelActiveHydration();
    const myGen = hydrationGenRef.current;
    const ac = new AbortController();
    hydrationAbortRef.current = ac;

    const queuedSet = new Set(idleQueue);
    const markedThreads = threadsRef.current.map((th) => {
      if (th.localThreadId !== activeLocalThreadId) return th;
      return {
        ...th,
        turns: th.turns.map((t) =>
          queuedSet.has(t.responseId)
            ? { ...t, hydrationState: "queued" as const }
            : t
        ),
      };
    });
    commitThreads(markedThreads, { persist: false });

    void runHydrationQueue({
      queue: idleQueue,
      maxConcurrency: MAX_CONCURRENT_HYDRATIONS,
      isAborted: () => ac.signal.aborted || myGen !== hydrationGenRef.current,
      worker: async (respId) => {
        updateTurn(respId, (t) => ({ ...t, hydrationState: "loading" }));
        return await reconcileResponse(respId, {
          signal: ac.signal,
          generation: myGen,
          allowResumeStream: true,
        });
      },
      onRemainingIdle: (remainingIds) => {
        if (myGen !== hydrationGenRef.current) return;
        for (const remId of remainingIds) {
          updateTurn(remId, (t) =>
            t.hydrationState === "queued" ? { ...t, hydrationState: "idle" } : t
          );
        }
      },
    }).then(({ haltedReason }) => {
      if (haltedReason && myGen === hydrationGenRef.current && !ac.signal.aborted) {
        setHydrationPausedReason(haltedReason);
      }
    });

    return () => {
      // Allow clean re-run under React StrictMode or thread switch.
      if (hydratedThreadGenKeyRef.current === genKey) {
        hydratedThreadGenKeyRef.current = null;
      }
      ac.abort();
      if (hydrationAbortRef.current === ac) {
        hydrationAbortRef.current = null;
      }
      // Restore unfinished queued/loading turns to idle so the next mount can hydrate.
      invalidateStaleHydrationEntries(reconcilingRef.current, myGen + 1);
      const resetThreads = threadsRef.current.map((th) => {
        if (th.localThreadId !== activeLocalThreadId) return th;
        let changed = false;
        const nextTurns = th.turns.map((t) => {
          if (
            t.snapshot === null &&
            (t.hydrationState === "queued" || t.hydrationState === "loading") &&
            !reconcilingRef.current.has(t.responseId)
          ) {
            changed = true;
            return { ...t, hydrationState: "idle" as const };
          }
          return t;
        });
        return changed ? { ...th, turns: nextTurns } : th;
      });
      if (resetThreads !== threadsRef.current) {
        threadsRef.current = resetThreads;
      }
    };
  }, [
    activeLocalThreadId,
    cancelActiveHydration,
    commitThreads,
    health,
    healthError,
    openStream,
    reconcileResponse,
    updateTurn,
  ]);

  const loadTurn = useCallback(
    async (responseId: string) => {
      // Ref-backed duplicate/concurrent guard (prevents double-clicks, clobbering
      // auto GET, and exceeding MAX_CONCURRENT_HYDRATIONS).
      if (
        !canStartHydrationRequest(
          reconcilingRef.current,
          responseId,
          MAX_CONCURRENT_HYDRATIONS
        )
      ) {
        return;
      }
      if (!health) {
        setHydrationPausedReason("health_unavailable");
        return;
      }
      if (health.mode === "live" && !health.falKeyConfigured) {
        setHydrationPausedReason("missing_api_key");
        return;
      }
      const found = findTurnByResponseId(threadsRef.current, responseId);
      if (!found) return;
      if (found.turn.mode !== health.mode) {
        updateTurn(responseId, (turn) => ({
          ...turn,
          hydrationState: "mode_mismatch",
        }));
        return;
      }
      updateTurn(responseId, (turn) => ({
        ...turn,
        hydrationState: "loading",
        hydrationError: null,
      }));
      await reconcileResponse(responseId, { allowResumeStream: true });
    },
    [health, reconcileResponse, updateTurn]
  );

  const selectThread = useCallback(
    (localThreadId: string) => {
      if (localThreadId === activeLocalThreadIdRef.current) return;
      if (!threadsRef.current.some((t) => t.localThreadId === localThreadId)) {
        return;
      }
      cancelActiveHydration();
      const nextThreads = closeStreamsForThreadSwitch();
      hydratedThreadGenKeyRef.current = null;
      setHydrationPausedReason(null);
      if (nextThreads !== threadsRef.current) {
        commitThreads(nextThreads, {
          nextActiveId: localThreadId,
          persist: true,
        });
      } else {
        activeLocalThreadIdRef.current = localThreadId;
        setActiveLocalThreadId(localThreadId);
        persistThreads(threadsRef.current, localThreadId);
      }
    },
    [cancelActiveHydration, closeStreamsForThreadSwitch, commitThreads, persistThreads]
  );

  const startNewThread = useCallback(() => {
    const existingActive = threadsRef.current.find(
      (t) => t.localThreadId === activeLocalThreadIdRef.current
    );
    if (existingActive && existingActive.conversationId === null && existingActive.turns.length === 0) {
      return;
    }
    cancelActiveHydration();
    const baseThreads = closeStreamsForThreadSwitch();
    hydratedThreadGenKeyRef.current = null;
    setHydrationPausedReason(null);
    const draft = createDraftThread(makeUuid(), Date.now());
    const nextThreads = [...baseThreads, draft];
    commitThreads(nextThreads, {
      nextActiveId: draft.localThreadId,
      persist: true,
    });
  }, [cancelActiveHydration, closeStreamsForThreadSwitch, commitThreads]);

  const clearLocalThreads = useCallback(() => {
    clearResetGenRef.current += 1;
    latestGetRevRef.current.clear();
    latestAnswerRevRef.current.clear();
    latestSnapshotRevRef.current.clear();
    cancelActiveHydration();
    closeAllStreams();
    hydratedThreadGenKeyRef.current = null;
    submissionsRef.current.clear();
    inFlightSubmitKeysRef.current.clear();
    reconcilingRef.current.clear();
    setSubmissions({});
    setReconcilingIds({});
    setReconcileMetaByResponse({});
    setSubmitErrorByThread({});
    setHydrationPausedReason(null);

    const storage = getBrowserLocalStorage();
    const cleared = clearPersistedThreads(storage);
    if (!cleared.ok) {
      applyStorageWarning(buildClearFailedWarning());
    } else {
      applyStorageWarning(null, true);
    }

    const draft = createDraftThread(makeUuid(), Date.now());
    commitThreads([draft], {
      nextActiveId: draft.localThreadId,
      persist: false,
    });
  }, [applyStorageWarning, cancelActiveHydration, closeAllStreams, commitThreads]);

  const submitAnswer = useCallback(
    async (
      responseId: string,
      inputRequestId: string,
      rawAnswer: AnswerPayload,
      options?: { isRetry?: boolean }
    ): Promise<boolean> => {
      const subKey = answerSubmissionKey(responseId, inputRequestId);
      if (isEditTurn(findTurnByResponseId(threadsRef.current, responseId)?.turn)) {
        return false;
      }
      if (inFlightSubmitKeysRef.current.has(subKey)) return false;

      const existing = submissionsRef.current.get(subKey);
      const isRetry = Boolean(
        options?.isRetry &&
          existing?.idempotencyKey &&
          existing?.submittedPayload
      );

      if (existing?.status === "pending_submission") {
        const cooldownRem =
          existing.cooldownUntil !== null
            ? Math.max(0, Math.ceil((existing.cooldownUntil - Date.now()) / 1000))
            : 0;
        const effectiveIsMock = (existing.mode ?? healthModeRef.current) === "mock";
        if (!canRetrySubmission(existing, effectiveIsMock, cooldownRem)) {
          return false;
        }
      }

      const idempotencyKey = isRetry ? existing!.idempotencyKey! : makeUuid();
      const submittedPayload = isRetry
        ? clonePayload(existing!.submittedPayload!)
        : clonePayload(rawAnswer);
      const reqClearGen = clearResetGenRef.current;
      const isStaleAfterClear = () =>
        !shouldApplyAnswerOutcome({
          requestClearGen: reqClearGen,
          currentClearGen: clearResetGenRef.current,
        });

      inFlightSubmitKeysRef.current.add(subKey);
      bumpAnswerRevision(responseId);
      setSubmissionEntry({
        key: subKey,
        responseId,
        inputRequestId,
        idempotencyKey,
        submittedPayload,
        status: "submitting",
        errorCode: null,
        errorMessage: null,
        retryAfterSeconds: null,
        cooldownUntil: null,
        reconciliationRequired: false,
        refreshRequired: false,
        lockRetained: true,
        pendingSubmission: existing?.pendingSubmission ?? null,
        editLocked: true,
        reconciliationMeta: existing?.reconciliationMeta ?? null,
        mode: existing?.mode ?? healthModeRef.current,
      });

      let autoReconcile = false;

      const commitOutcome = (
        outcome: Parameters<typeof applyAnswerHttpOutcome>[0]["outcome"]
      ): boolean => {
        if (isStaleAfterClear()) {
          return false;
        }
        bumpAnswerRevision(responseId);

        const candidateSnap =
          outcome.kind === "accepted_202" ||
          outcome.kind === "pending_submission_202"
            ? outcome.snapshot
            : null;
        const foundBeforeOutcome = candidateSnap
          ? findTurnByResponseId(threadsRef.current, responseId)
          : null;
        const snapArbitration = evaluateAnswerSnapshotForCommit({
          turn: foundBeforeOutcome?.turn,
          snapshot: candidateSnap,
        });
        const effectiveOutcome =
          candidateSnap && !snapArbitration.acceptSnapshot
            ? outcome.kind === "pending_submission_202"
              ? { kind: "pending_submission_202" as const, mode: outcome.mode }
              : outcome.kind === "accepted_202"
                ? { kind: "accepted_202" as const, mode: outcome.mode }
                : outcome
            : outcome;

        const result = applyAnswerHttpOutcome({
          baseKey: subKey,
          responseId,
          inputRequestId,
          idempotencyKey,
          submittedPayload,
          existing,
          defaultMode: healthModeRef.current,
          nowMs: Date.now(),
          outcome: effectiveOutcome,
        });

        if (
          snapArbitration.acceptSnapshot &&
          foundBeforeOutcome &&
          result.updateTurnSnapshot
        ) {
          const snap = result.updateTurnSnapshot;
          const streamAllowed = canOpenStreamForTurn({
            turn: { ...foundBeforeOutcome.turn, hydrationState: "hydrated" },
            ownerLocalThreadId: foundBeforeOutcome.thread.localThreadId,
            activeLocalThreadId: activeLocalThreadIdRef.current,
            healthMode: healthModeRef.current,
          }).allowed;
          const resume = result.shouldResumeStream && streamAllowed;

          if (snapArbitration.shouldBumpSnapshotRevision) {
            bumpSnapshotRevision(responseId);
          }
          if (snapArbitration.shouldUpdateTurn) {
            updateTurn(
              responseId,
              (turn) => ({
                ...turn,
                snapshot: snap,
                lastKnownStatus: snap.status,
                lastKnownPhase: snap.phase,
                lastKnownSequenceNumber: snap.sequenceNumber,
                lastKnownTerminal: snap.terminal,
                lastKnownWaitingForInput: snap.waitingForInput,
                lastKnownHasPendingSubmission: Boolean(snap.pendingSubmission),
                hydrationState: "hydrated",
                hydrationError: null,
                streamError: null,
                streamClosed: !resume,
              }),
              true
            );
          }

          setSubmissionEntry(result.nextEntry);
          if (snapArbitration.shouldSyncSubmissions) {
            syncSubmissionsWithSnapshot(responseId, snap);
          }
          if (resume && snapArbitration.shouldConsiderResumeStream) {
            const latestOwner = findTurnByResponseId(
              threadsRef.current,
              responseId
            );
            if (
              canOpenStreamForTurn({
                turn: latestOwner?.turn,
                ownerLocalThreadId: latestOwner?.thread.localThreadId,
                activeLocalThreadId: activeLocalThreadIdRef.current,
                healthMode: healthModeRef.current,
              }).allowed
            ) {
              openStream(responseId);
            }
          }
        } else {
          setSubmissionEntry(result.nextEntry);
        }

        autoReconcile = result.autoReconcile;
        return outcome.kind === "duplicate_200" || outcome.kind === "accepted_202";
      };

      try {
        const res = await fetch(
          `/api/responses/${encodeURIComponent(responseId)}/answer`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Idempotency-Key": idempotencyKey,
            },
            body: JSON.stringify({
              input_request_id: inputRequestId,
              answer: submittedPayload,
            }),
          }
        );

        if (isStaleAfterClear()) return false;

        if (res.status === 200) {
          const dup = (await res.json()) as AnswerDuplicateResponse;
          if (isStaleAfterClear()) return false;
          return commitOutcome({ kind: "duplicate_200", mode: dup.mode });
        }

        if (res.status === 202) {
          const body = (await res.json()) as
            | AnswerAcceptedResponse
            | AnswerPendingSubmissionResponse;
          if (isStaleAfterClear()) return false;
          if ("pendingSubmission" in body && body.pendingSubmission) {
            return commitOutcome({
              kind: "pending_submission_202",
              mode: body.mode,
              snapshot: body.snapshot,
            });
          }
          return commitOutcome({
            kind: "accepted_202",
            mode: body.mode,
            snapshot: body.snapshot,
          });
        }

        let errBody: Partial<ApiErrorResponse> = {};
        try {
          errBody = (await res.json()) as Partial<ApiErrorResponse>;
        } catch {
          // Keep fallback.
        }
        if (isStaleAfterClear()) return false;

        return commitOutcome({
          kind: "error_http",
          httpStatus: res.status,
          code:
            typeof errBody.code === "string" && errBody.code.trim()
              ? errBody.code
              : "answer_error",
          message:
            typeof errBody.error === "string" && errBody.error.trim()
              ? errBody.error
              : "Could not submit your answer. Please check status before retrying.",
          retryAfterSeconds:
            typeof errBody.retryAfterSeconds === "number"
              ? errBody.retryAfterSeconds
              : null,
          reconciliationRequired:
            typeof errBody.reconciliationRequired === "boolean"
              ? errBody.reconciliationRequired
              : undefined,
          refreshRequired: Boolean(errBody.refreshRequired),
          lockRetained:
            typeof errBody.lockRetained === "boolean"
              ? errBody.lockRetained
              : false,
        });
      } catch {
        if (isStaleAfterClear()) return false;
        return commitOutcome({ kind: "network_error" });
      } finally {
        const staleAfterClear = isStaleAfterClear();
        if (!staleAfterClear) {
          inFlightSubmitKeysRef.current.delete(subKey);
          if (autoReconcile) {
            // Max 1 automatic GET reconciliation per attempt (never loops).
            void reconcileResponse(responseId);
          }
        }
      }
    },
    [
      bumpAnswerRevision,
      bumpSnapshotRevision,
      openStream,
      reconcileResponse,
      setSubmissionEntry,
      syncSubmissionsWithSnapshot,
      updateTurn,
    ]
  );

  const buildChatDeps = useCallback(
    (): ChatSubmissionDeps => ({
      getHealth: () => healthRef.current,
      getHealthMode: () => healthModeRef.current,
      getActiveLocalThreadId: () => activeLocalThreadIdRef.current,
      getThreads: () => threadsRef.current,
      commitThreads,
      openStream,
      setThreadSubmitError,
      clearThreadSubmitError,
      onUnresolvedChanged: syncUnresolvedChats,
      onHealthRefresh: handleHealthRefresh,
    }),
    [
      clearThreadSubmitError,
      commitThreads,
      handleHealthRefresh,
      openStream,
      setThreadSubmitError,
      syncUnresolvedChats,
    ]
  );

  const sendPrompt = useCallback(
    async (
      rawPrompt: string,
      options?: { overridePending?: boolean }
    ): Promise<boolean> => {
      if (!rawPrompt.trim()) return false;
      if (submittingRef.current) return false;
      submittingRef.current = true;
      setIsSubmitting(true);
      try {
        return await executeChatSubmission(buildChatDeps(), rawPrompt, options);
      } finally {
        submittingRef.current = false;
        setIsSubmitting(false);
      }
    },
    [buildChatDeps]
  );

  const verifyChatRetrySafety = useCallback(
    async (idempotencyKey: string): Promise<{ ok: boolean; message: string }> => {
      if (submittingRef.current) {
        return { ok: false, message: "Another request is currently in progress." };
      }
      submittingRef.current = true;
      setIsSubmitting(true);
      try {
        return await executeVerifyChatRetrySafety(buildChatDeps(), idempotencyKey);
      } finally {
        submittingRef.current = false;
        setIsSubmitting(false);
      }
    },
    [buildChatDeps]
  );

  const retryUnresolvedChat = useCallback(
    async (idempotencyKey: string): Promise<{ ok: boolean; error?: string }> => {
      if (submittingRef.current) {
        return { ok: false, error: "Another request is currently in progress." };
      }
      submittingRef.current = true;
      setIsSubmitting(true);
      try {
        return await executeRetryUnresolvedChat(buildChatDeps(), idempotencyKey);
      } finally {
        submittingRef.current = false;
        setIsSubmitting(false);
      }
    },
    [buildChatDeps]
  );

  const checkUnresolvedChatStatus = useCallback(
    async (
      idempotencyKey: string
    ): Promise<{ ok: boolean; status: number | null; message: string }> => {
      if (submittingRef.current) {
        return {
          ok: false,
          status: null,
          message: "Another request is currently in progress.",
        };
      }
      submittingRef.current = true;
      setIsSubmitting(true);
      try {
        return await executeCheckUnresolvedChatStatus(
          buildChatDeps(),
          idempotencyKey
        );
      } finally {
        submittingRef.current = false;
        setIsSubmitting(false);
      }
    },
    [buildChatDeps]
  );

  const submitEdit = useCallback(
    async (params: {
      source: EditSourceRef;
      conversationId: string;
      prompt: string;
    }): Promise<{ ok: boolean; error?: string }> =>
      executeEditSubmission(
        {
          health,
          getActiveLocalThreadId: () => activeLocalThreadIdRef.current,
          getClearResetGen: () => clearResetGenRef.current,
          getThreads: () => threadsRef.current,
          commitThreads,
          openStream,
        },
        params
      ),
    [commitThreads, health, openStream]
  );

  const checkEditStatus = useCallback(
    async (identityKey: string): Promise<EditStatusCheckResult> =>
      executeCheckEditStatus(
        {
          getClearResetGen: () => clearResetGenRef.current,
          getThreads: () => threadsRef.current,
          commitThreads,
        },
        identityKey
      ),
    [commitThreads]
  );

  useEffect(() => {
    return registerEditStatusChecker(checkEditStatus);
  }, [checkEditStatus]);

  const activeThread =
    threads.find((t) => t.localThreadId === activeLocalThreadId) ?? threads[0];
  const turns = activeThread?.turns ?? [];

  const hasActiveStream = turns.some(
    (t) =>
      !t.streamClosed &&
      !t.snapshot?.terminal &&
      !t.snapshot?.waitingForInput &&
      !t.snapshot?.pendingSubmission &&
      !t.streamError &&
      t.hydrationState !== "mode_mismatch" &&
      t.hydrationState !== "unavailable"
  );

  const hasPausedTurn = turns.some(
    (t) => t.snapshot?.waitingForInput && !t.snapshot.terminal
  );

  const lastCompletedTurn = [...turns]
    .reverse()
    .find((t) => t.snapshot?.status === "completed");

  const handleManualReconcile = useCallback(
    (responseId: string) => {
      void reconcileResponse(responseId, { allowResumeStream: true });
    },
    [reconcileResponse]
  );

  const handleClearSubmitError = useCallback(() => {
    clearThreadSubmitError(activeLocalThreadIdRef.current);
  }, [clearThreadSubmitError]);

  return {
    health,
    threads,
    activeLocalThreadId,
    activeThread,
    turns,
    storageWarning,
    hydrationPausedReason,
    submissions,
    reconcilingIds,
    reconcileMetaByResponse,
    isSubmitting,
    hasActiveStream,
    hasPausedTurn,
    submitError,
    unresolvedChats,
    clearSubmitError: handleClearSubmitError,
    lastCompletedTurn,
    sendPrompt,
    verifyChatRetrySafety,
    retryUnresolvedChat,
    checkUnresolvedChatStatus,
    submitEdit,
    checkEditStatus,
    submitAnswer,
    reconcileResponse: handleManualReconcile,
    loadTurn,
    reconnectStream: openStream,
    selectThread,
    startNewThread,
    clearLocalThreads,
  };
}
