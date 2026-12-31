import type { AppMode } from "./types";

export const CHAT_CLIENT_RETENTION_WINDOW_MS = 10 * 60 * 1000; // 10 minutes

export type ClientChatStatus = "submitting" | "uncertain";

export interface ClientChatEntry {
  idempotencyKey: string;
  originatingLocalThreadId: string;
  normalizedPrompt: string;
  normalizedConversationId: string | null;
  expectedMode: AppMode | null;
  attemptStartedMonoMs: number | null;
  baselineInstanceId: string | null;
  acceptedResponseReceived: boolean;
  acceptedServerInstanceId: string | null;
  prePostRestartWarning: boolean;
  prePostBaselineUnavailable: boolean;
  status: ClientChatStatus;
  responseId: string | null;
  statusLookupAvailable: boolean;
  retryAllowed: boolean;
  freshHealthServerInstanceId: string | null;
  freshHealthCheckedMonoMs: number | null;
  freshHealthVerified: boolean;
  lastError: string | null;
  lastStatusCheckMessage: string | null;
}

/**
 * Module-scoped RAM-only registry for unresolved POST /api/chat operations.
 * Intentionally NOT persisted to localStorage, sessionStorage, or IndexedDB.
 * Page refresh loses all unresolved operation identity (refresh recovery unsupported).
 */
const unresolvedChats = new Map<string, ClientChatEntry>();

export function normalizeInstanceId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function getMonotonicNow(): number | null {
  if (
    typeof performance !== "undefined" &&
    typeof performance.now === "function"
  ) {
    const val = performance.now();
    return Number.isFinite(val) && val >= 0 ? val : null;
  }
  return null;
}

/**
 * Computes effectiveBaseline for serverInstanceId comparison:
 * - No valid 202 received: uses captured pre-POST baselineInstanceId (null blocks silent retry).
 * - Valid 202 received WITH valid serverInstanceId: uses acceptedServerInstanceId.
 * - Valid 202 received WITHOUT valid serverInstanceId: returns null (fail closed — never falls back).
 */
export function computeEffectiveBaseline(params: {
  acceptedResponseReceived: boolean;
  acceptedServerInstanceId: string | null;
  baselineInstanceId: string | null;
}): string | null {
  if (params.acceptedResponseReceived) {
    return normalizeInstanceId(params.acceptedServerInstanceId);
  }
  return normalizeInstanceId(params.baselineInstanceId);
}

/**
 * Single fail-closed retry gate combining serverInstanceId match and monotonic 10-min cutoff.
 */
export function evaluateChatRetryGate(params: {
  effectiveBaseline: string | null;
  freshHealthServerInstanceId: unknown;
  elapsedMonoMs: number;
}): boolean {
  const freshId = normalizeInstanceId(params.freshHealthServerInstanceId);
  return (
    params.effectiveBaseline !== null &&
    freshId !== null &&
    freshId === params.effectiveBaseline &&
    Number.isFinite(params.elapsedMonoMs) &&
    params.elapsedMonoMs >= 0 &&
    params.elapsedMonoMs < CHAT_CLIENT_RETENTION_WINDOW_MS
  );
}

/**
 * Strict pre-offer UI retry gate — NEVER reads cached/stale /api/health state.
 * "Retry same request" is offered ONLY after a successful fresh GET /api/health
 * check verified a matching serverInstanceId within the monotonic 10-min window.
 * Clicking retry still executes a second fresh GET /api/health before any POST.
 */
export function canOfferChatRetry(
  entry: ClientChatEntry,
  nowMono: number | null
): { allowed: boolean; needsFreshHealth: boolean; reason: string | null } {
  if (entry.status !== "uncertain") {
    return {
      allowed: false,
      needsFreshHealth: false,
      reason: "Request is still in progress.",
    };
  }
  if (!entry.retryAllowed) {
    return {
      allowed: false,
      needsFreshHealth: false,
      reason: "Retry unavailable: the server disallowed retrying this request with the same key.",
    };
  }
  const effectiveBaseline = computeEffectiveBaseline(entry);
  if (effectiveBaseline === null) {
    return {
      allowed: false,
      needsFreshHealth: false,
      reason: "Retry unavailable: no confirmed pre-request server instance ID was captured.",
    };
  }
  const elapsedMonoMs =
    nowMono !== null && entry.attemptStartedMonoMs !== null
      ? nowMono - entry.attemptStartedMonoMs
      : Number.NaN;
  if (
    !Number.isFinite(elapsedMonoMs) ||
    elapsedMonoMs < 0 ||
    elapsedMonoMs >= CHAT_CLIENT_RETENTION_WINDOW_MS
  ) {
    return {
      allowed: false,
      needsFreshHealth: false,
      reason: "Retry unavailable: the 10-minute in-memory retention window expired or monotonic time is unavailable.",
    };
  }
  if (entry.freshHealthCheckedMonoMs === null) {
    return {
      allowed: false,
      needsFreshHealth: true,
      reason: "Fresh /api/health check required before retry can be offered.",
    };
  }
  const freshId = normalizeInstanceId(entry.freshHealthServerInstanceId);
  if (freshId === null) {
    return {
      allowed: false,
      needsFreshHealth: true,
      reason: "Fresh /api/health check failed or returned no instance ID. Check again before retrying.",
    };
  }
  if (freshId !== effectiveBaseline) {
    return {
      allowed: false,
      needsFreshHealth: false,
      reason: "Retry unavailable: server instance ID changed (the server may have restarted).",
    };
  }
  if (!entry.freshHealthVerified) {
    return {
      allowed: false,
      needsFreshHealth: true,
      reason: "Fresh /api/health check required before retry can be offered.",
    };
  }
  return { allowed: true, needsFreshHealth: false, reason: null };
}

export function registerPendingChat(params: {
  idempotencyKey: string;
  originatingLocalThreadId: string;
  normalizedPrompt: string;
  normalizedConversationId: string | null;
  expectedMode: AppMode | null;
  baselineInstanceId: unknown;
  attemptStartedMonoMs: number | null;
}): ClientChatEntry {
  const baseline = normalizeInstanceId(params.baselineInstanceId);
  const entry: ClientChatEntry = {
    idempotencyKey: params.idempotencyKey,
    originatingLocalThreadId: params.originatingLocalThreadId,
    normalizedPrompt: params.normalizedPrompt,
    normalizedConversationId: params.normalizedConversationId,
    expectedMode: params.expectedMode,
    attemptStartedMonoMs: params.attemptStartedMonoMs,
    baselineInstanceId: baseline,
    acceptedResponseReceived: false,
    acceptedServerInstanceId: null,
    prePostRestartWarning: false,
    prePostBaselineUnavailable: baseline === null,
    status: "submitting",
    responseId: null,
    statusLookupAvailable: false,
    retryAllowed: true,
    freshHealthServerInstanceId: null,
    freshHealthCheckedMonoMs: null,
    freshHealthVerified: false,
    lastError: null,
    lastStatusCheckMessage: null,
  };
  unresolvedChats.set(params.idempotencyKey, entry);
  return { ...entry };
}

export function markChatUncertain(
  idempotencyKey: string,
  details: {
    error: string;
    responseId?: string | null;
    statusLookupAvailable?: boolean;
    retryAllowed?: boolean;
  }
): ClientChatEntry | null {
  const existing = unresolvedChats.get(idempotencyKey);
  if (!existing) return null;
  existing.status = "uncertain";
  existing.lastError = details.error;
  if (details.responseId) {
    existing.responseId = details.responseId;
    existing.statusLookupAvailable = Boolean(details.statusLookupAvailable);
  }
  // Sticky false: once the server disallows same-key retry, never re-enable it.
  if (details.retryAllowed === false) {
    existing.retryAllowed = false;
  }
  // Reset any prior fresh-health verification whenever an attempt becomes uncertain.
  existing.freshHealthServerInstanceId = null;
  existing.freshHealthCheckedMonoMs = null;
  existing.freshHealthVerified = false;
  return { ...existing };
}

export function markChatFreshHealthResult(
  idempotencyKey: string,
  freshHealthServerInstanceId: unknown,
  checkedMonoMs: number | null
): ClientChatEntry | null {
  const existing = unresolvedChats.get(idempotencyKey);
  if (!existing) return null;
  const freshId = normalizeInstanceId(freshHealthServerInstanceId);
  const effectiveBaseline = computeEffectiveBaseline(existing);
  const elapsedMonoMs =
    checkedMonoMs !== null && existing.attemptStartedMonoMs !== null
      ? checkedMonoMs - existing.attemptStartedMonoMs
      : Number.NaN;
  existing.freshHealthServerInstanceId = freshId;
  existing.freshHealthCheckedMonoMs = checkedMonoMs;
  existing.freshHealthVerified =
    existing.retryAllowed &&
    evaluateChatRetryGate({
      effectiveBaseline,
      freshHealthServerInstanceId: freshId,
      elapsedMonoMs,
    });
  return { ...existing };
}

export function updateChatStatusCheck(
  idempotencyKey: string,
  message: string
): ClientChatEntry | null {
  const existing = unresolvedChats.get(idempotencyKey);
  if (!existing) return null;
  existing.lastStatusCheckMessage = message;
  return { ...existing };
}

export function clearPendingChat(idempotencyKey: string): void {
  unresolvedChats.delete(idempotencyKey);
}

export function getPendingChat(idempotencyKey: string): ClientChatEntry | null {
  const e = unresolvedChats.get(idempotencyKey);
  return e ? { ...e } : null;
}

export function getUnresolvedChats(): ClientChatEntry[] {
  return Array.from(unresolvedChats.values()).map((e) => ({ ...e }));
}

export function findMatchingUnresolvedChat(params: {
  originatingLocalThreadId: string;
  normalizedPrompt: string;
  normalizedConversationId: string | null;
}): ClientChatEntry | null {
  for (const e of unresolvedChats.values()) {
    if (
      e.originatingLocalThreadId === params.originatingLocalThreadId &&
      e.normalizedPrompt === params.normalizedPrompt &&
      e.normalizedConversationId === params.normalizedConversationId
    ) {
      return { ...e };
    }
  }
  return null;
}

export function getUnresolvedForThread(localThreadId: string): ClientChatEntry | null {
  for (const e of unresolvedChats.values()) {
    if (e.originatingLocalThreadId === localThreadId) {
      return { ...e };
    }
  }
  return null;
}

export function hasAnyUnresolvedChat(): boolean {
  return unresolvedChats.size > 0;
}

export function resetChatClientSessionState(): void {
  unresolvedChats.clear();
}
