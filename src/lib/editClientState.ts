import type { EditSourceRef } from "../../shared/types";

export type ClientEditKeyStatus = "submitting" | "uncertain";

export interface ClientEditKeyEntry {
  identityKey: string;
  idempotencyKey: string;
  originatingLocalThreadId: string;
  status: ClientEditKeyStatus;
  editId: string | null;
  source: EditSourceRef | null;
  conversationId: string | null;
  prompt: string | null;
  lastError: string | null;
  lastStatusCheckMessage: string | null;
  unavailable: boolean;
  checkingStatus: boolean;
}

export interface ClientEditMetadata {
  source?: EditSourceRef;
  conversationId?: string;
  prompt?: string;
}

export interface EditStatusCheckResult {
  ok: boolean;
  status: number | null;
  message: string;
}

/**
 * Module-scoped in-memory page-session registry for unresolved edit operations.
 * Survives component rerenders, hook remounts, and thread switches within the
 * current page session. Intentionally NOT persisted to localStorage / sessionStorage
 * / IndexedDB (page-refresh recovery is out of scope while Live Mode is disabled).
 */
const unresolvedEdits = new Map<string, ClientEditKeyEntry>();
const inFlightEditChecks = new Map<string, number>();
let nextEditCheckToken = 0;

const unresolvedEditListeners = new Set<() => void>();
let registeredEditStatusChecker:
  | ((identityKey: string) => Promise<EditStatusCheckResult>)
  | null = null;

function cloneEntry(entry: ClientEditKeyEntry): ClientEditKeyEntry {
  return {
    ...entry,
    source: entry.source ? { ...entry.source } : null,
  };
}

function notifyUnresolvedEdits(): void {
  for (const listener of Array.from(unresolvedEditListeners)) {
    listener();
  }
}

export function subscribeUnresolvedEdits(listener: () => void): () => void {
  unresolvedEditListeners.add(listener);
  return () => {
    unresolvedEditListeners.delete(listener);
  };
}

export function registerEditStatusChecker(
  checker: (identityKey: string) => Promise<EditStatusCheckResult>
): () => void {
  registeredEditStatusChecker = checker;
  return () => {
    if (registeredEditStatusChecker === checker) {
      registeredEditStatusChecker = null;
    }
  };
}

export function requestEditStatusCheck(
  identityKey: string
): Promise<EditStatusCheckResult> {
  if (!registeredEditStatusChecker) {
    return Promise.resolve({
      ok: false,
      status: null,
      message: "Edit status check is not currently available.",
    });
  }
  return registeredEditStatusChecker(identityKey);
}

export function buildClientEditIdentityKey(params: {
  source: EditSourceRef;
  conversationId: string;
  prompt: string;
}): string {
  // Exact prompt string (no trim, no Unicode normalization) matching server hash contract.
  return JSON.stringify([
    params.source.responseId,
    params.conversationId,
    params.source.artifactId,
    params.source.fileIndex,
    params.prompt,
  ]);
}

export function acquireClientEditIdempotencyKey(
  identityKey: string,
  originatingLocalThreadId: string,
  createKey: () => string,
  metadata?: ClientEditMetadata
): { idempotencyKey: string; originatingLocalThreadId: string; reused: boolean } {
  const existing = unresolvedEdits.get(identityKey);
  if (existing) {
    if (!existing.source && metadata?.source) {
      existing.source = { ...metadata.source };
    }
    if (existing.conversationId === null && metadata?.conversationId !== undefined) {
      existing.conversationId = metadata.conversationId;
    }
    if (existing.prompt === null && metadata?.prompt !== undefined) {
      existing.prompt = metadata.prompt;
    }
    return {
      idempotencyKey: existing.idempotencyKey,
      originatingLocalThreadId: existing.originatingLocalThreadId,
      reused: true,
    };
  }
  const idempotencyKey = createKey();
  unresolvedEdits.set(identityKey, {
    identityKey,
    idempotencyKey,
    originatingLocalThreadId,
    status: "submitting",
    editId: null,
    source: metadata?.source ? { ...metadata.source } : null,
    conversationId: metadata?.conversationId ?? null,
    prompt: metadata?.prompt ?? null,
    lastError: null,
    lastStatusCheckMessage: null,
    unavailable: false,
    checkingStatus: false,
  });
  notifyUnresolvedEdits();
  return { idempotencyKey, originatingLocalThreadId, reused: false };
}

export function markClientEditUncertain(
  identityKey: string,
  editId: string | null = null,
  details?: {
    error?: string | null;
    unavailable?: boolean;
    expectedIdempotencyKey?: string;
  }
): boolean {
  const existing = unresolvedEdits.get(identityKey);
  if (!existing) return false;
  if (
    details?.expectedIdempotencyKey !== undefined &&
    existing.idempotencyKey !== details.expectedIdempotencyKey
  ) {
    return false;
  }
  existing.status = "uncertain";
  if (typeof editId === "string" && editId.length > 0) {
    existing.editId = editId;
  }
  if (details?.error !== undefined) {
    existing.lastError = details.error;
  }
  if (details?.unavailable === true) {
    existing.unavailable = true;
  }
  notifyUnresolvedEdits();
  return true;
}

export function tryAcquireEditStatusCheckToken(identityKey: string): number | null {
  const existing = unresolvedEdits.get(identityKey);
  if (!existing || !existing.editId) return null;
  if (inFlightEditChecks.has(identityKey)) return null;
  const token = ++nextEditCheckToken;
  inFlightEditChecks.set(identityKey, token);
  existing.checkingStatus = true;
  notifyUnresolvedEdits();
  return token;
}

export function isEditStatusCheckTokenCurrent(
  identityKey: string,
  token: number
): boolean {
  return inFlightEditChecks.get(identityKey) === token;
}

export function releaseEditStatusCheckToken(
  identityKey: string,
  token: number
): boolean {
  if (inFlightEditChecks.get(identityKey) !== token) {
    return false;
  }
  inFlightEditChecks.delete(identityKey);
  const existing = unresolvedEdits.get(identityKey);
  if (existing && existing.checkingStatus) {
    existing.checkingStatus = false;
  }
  notifyUnresolvedEdits();
  return true;
}

export function updateClientEditStatusCheck(
  identityKey: string,
  message: string,
  expectedToken?: number
): boolean {
  if (
    expectedToken !== undefined &&
    inFlightEditChecks.get(identityKey) !== expectedToken
  ) {
    return false;
  }
  const existing = unresolvedEdits.get(identityKey);
  if (!existing) return false;
  existing.lastStatusCheckMessage = message;
  notifyUnresolvedEdits();
  return true;
}

export function clearClientEditKey(
  identityKey: string,
  expectedIdempotencyKey?: string
): boolean {
  if (expectedIdempotencyKey !== undefined) {
    const existing = unresolvedEdits.get(identityKey);
    if (!existing || existing.idempotencyKey !== expectedIdempotencyKey) {
      return false;
    }
  }
  const hadEntry = unresolvedEdits.delete(identityKey);
  const hadCheck = inFlightEditChecks.delete(identityKey);
  if (hadEntry || hadCheck) {
    notifyUnresolvedEdits();
  }
  return hadEntry || hadCheck;
}

export function getClientEditEntry(identityKey: string): ClientEditKeyEntry | null {
  const e = unresolvedEdits.get(identityKey);
  return e ? cloneEntry(e) : null;
}

export function getAllUnresolvedEdits(): ClientEditKeyEntry[] {
  return Array.from(unresolvedEdits.values(), cloneEntry);
}

export function getUnresolvedEditsForSource(
  responseId: string,
  artifactId: string,
  fileIndex: number
): ClientEditKeyEntry[] {
  const matches: ClientEditKeyEntry[] = [];
  for (const entry of unresolvedEdits.values()) {
    if (
      entry.status === "uncertain" &&
      entry.source &&
      entry.source.responseId === responseId &&
      entry.source.artifactId === artifactId &&
      entry.source.fileIndex === fileIndex
    ) {
      matches.push(cloneEntry(entry));
    }
  }
  return matches;
}

export function resetClientEditSessionState(): void {
  unresolvedEdits.clear();
  inFlightEditChecks.clear();
  notifyUnresolvedEdits();
}
