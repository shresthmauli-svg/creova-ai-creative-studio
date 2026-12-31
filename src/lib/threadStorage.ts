import {
  EDIT_MODEL_ID,
  type AgentPhase,
  type AgentStatus,
  type EditJobSnapshot,
  type EditSourceRef,
  type HealthResponse,
  type ResponseSnapshot,
  type TurnKind,
} from "../../shared/types";
import {
  canResumeStream,
  shouldReplaceSnapshot,
  shouldReplaceSnapshotOnGet,
} from "./answerState";
import type {
  AppMode,
  ConversationTurn,
  LocalThread,
  PersistedThreadMetadata,
  PersistedThreadsPayloadV1,
  PersistedTurnMetadata,
  TurnHydrationState,
} from "./types";

export const THREAD_STORAGE_KEY = "creova.active_threads.v1";
export const THREAD_SCHEMA_VERSION = 1 as const;
export const MAX_PERSISTED_THREADS = 10;
export const MAX_PERSISTED_TURNS_PER_THREAD = 30;
export const MAX_AUTO_HYDRATE_TERMINAL_TURNS = 8;
export const MAX_CONCURRENT_HYDRATIONS = 2;
export const MAX_ACTIVE_STREAMS = 2;
export const MAX_THREAD_TITLE_LENGTH = 80;
export const MAX_OPAQUE_ID_LENGTH = 128;

export const PROMPT_NOT_SAVED_PLACEHOLDER =
  "Prompt text wasn’t saved on this device.";

const VALID_STATUSES: ReadonlySet<string> = new Set<AgentStatus>([
  "queued",
  "in_progress",
  "completed",
  "incomplete",
  "failed",
  "cancelled",
]);

const VALID_PHASES: ReadonlySet<string> = new Set<AgentPhase>([
  "queued",
  "running",
  "waiting_for_input",
  "cancelling",
  "finished",
]);

const VALID_MODES: ReadonlySet<string> = new Set<AppMode>(["mock", "live"]);

const VALID_TURN_KINDS: ReadonlySet<string> = new Set<TurnKind>(["agent", "edit"]);

export function isEditTurn(turn: { turnKind?: TurnKind } | null | undefined): boolean {
  return turn?.turnKind === "edit";
}

export function editJobSnapshotToResponseSnapshot(
  snap: EditJobSnapshot
): ResponseSnapshot {
  return {
    id: snap.id,
    conversationId: snap.conversationId,
    status: snap.status,
    phase: snap.phase,
    sequenceNumber: snap.sequenceNumber,
    outputText: snap.outputText,
    artifacts: snap.artifacts,
    operations: [],
    pendingInputs: [],
    pendingSubmission: null,
    error: snap.error,
    isMock: snap.isMock === true,
    terminal: snap.terminal,
    waitingForInput: false,
  };
}

const ROOT_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  "schemaVersion",
  "activeLocalThreadId",
  "threads",
]);

const THREAD_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  "localThreadId",
  "conversationId",
  "title",
  "createdAt",
  "updatedAt",
  "turns",
]);

const TURN_ALLOWED_KEYS: ReadonlySet<string> = new Set([
  "responseId",
  "conversationId",
  "createdAt",
  "mode",
  "status",
  "phase",
  "sequenceNumber",
  "terminal",
  "waitingForInput",
  "hasPendingSubmission",
  "turnKind",
  "parentResponseId",
  "sourceArtifactId",
  "sourceFileIndex",
  "editModel",
]);

const FORBIDDEN_PROTO_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const ENCODED_BAD_RE = /%(?:0a|0d|2f|5c|00)/i;
const UNSAFE_URL_SCHEME_RE = /(?:https?|data|blob|javascript|vbscript|file):|:\/\//i;
const UNSAFE_URL_SCHEME_GLOBAL_RE = /(?:https?|data|blob|javascript|vbscript|file):|:\/\//gi;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function getBrowserLocalStorage(): StorageLike | null {
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

export function isValidOpaqueId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length === 0 || value.length > MAX_OPAQUE_ID_LENGTH) return false;
  if (CONTROL_CHAR_RE.test(value)) return false;
  if (value.includes("/") || value.includes("\\")) return false;
  if (ENCODED_BAD_RE.test(value)) return false;
  if (value === "." || value === "..") return false;
  return true;
}

export function hasUnsafeUrlScheme(value: string): boolean {
  return UNSAFE_URL_SCHEME_RE.test(value);
}

export function isSafeDisplayTitle(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length === 0 || value.length > MAX_THREAD_TITLE_LENGTH) return false;
  if (CONTROL_CHAR_RE.test(value)) return false;
  if (hasUnsafeUrlScheme(value)) return false;
  return true;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>
): boolean {
  if (Object.getOwnPropertySymbols(obj).length > 0) return false;
  const keys = Object.getOwnPropertyNames(obj);
  for (const key of keys) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) return false;
    if (!allowed.has(key)) return false;
  }
  return true;
}

function isFiniteTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isValidSequenceNumber(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    Number.isSafeInteger(value) &&
    value >= 0
  );
}

function isQuotaExceededError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as { name?: unknown; code?: unknown };
  return (
    e.name === "QuotaExceededError" ||
    e.name === "NS_ERROR_DOM_QUOTA_REACHED" ||
    e.code === 22 ||
    e.code === 1014
  );
}

export function generateThreadTitle(conversationId: string): string {
  let cleaned = conversationId.replace(/[\x00-\x1f\x7f]/g, "");
  let prev: string;
  do {
    prev = cleaned;
    cleaned = cleaned.replace(UNSAFE_URL_SCHEME_GLOBAL_RE, "");
  } while (cleaned !== prev);
  const suffix = cleaned.slice(-8) || "active";
  const candidate = `Thread · ${suffix}`.slice(0, MAX_THREAD_TITLE_LENGTH);
  return isSafeDisplayTitle(candidate) ? candidate : "Thread · active";
}

export function createDraftThread(localThreadId: string, nowMs: number): LocalThread {
  return {
    localThreadId,
    conversationId: null,
    title: "New thread",
    createdAt: nowMs,
    updatedAt: nowMs,
    turns: [],
  };
}

export function isTurnProtectedForPruning(turn: {
  terminal: boolean;
  waitingForInput: boolean;
  hasPendingSubmission: boolean;
}): boolean {
  return !turn.terminal || turn.waitingForInput || turn.hasPendingSubmission;
}

function getEffectiveTurnFields(turn: ConversationTurn): {
  status: AgentStatus;
  phase: AgentPhase;
  sequenceNumber: number;
  terminal: boolean;
  waitingForInput: boolean;
  hasPendingSubmission: boolean;
} {
  const snapSeq =
    turn.snapshot &&
    Number.isSafeInteger(turn.snapshot.sequenceNumber) &&
    turn.snapshot.sequenceNumber >= 0
      ? turn.snapshot.sequenceNumber
      : null;
  const lastSeq =
    turn.lastKnownSequenceNumber !== undefined &&
    Number.isSafeInteger(turn.lastKnownSequenceNumber) &&
    turn.lastKnownSequenceNumber >= 0
      ? turn.lastKnownSequenceNumber
      : null;
  const effectiveTerminal =
    Boolean(turn.snapshot?.terminal) || Boolean(turn.lastKnownTerminal);

  if (turn.snapshot) {
    const useLastKnown =
      lastSeq !== null && (snapSeq === null || lastSeq > snapSeq);
    if (useLastKnown) {
      return {
        status: turn.lastKnownStatus ?? turn.snapshot.status,
        phase: turn.lastKnownPhase ?? turn.snapshot.phase,
        sequenceNumber: lastSeq,
        terminal: effectiveTerminal,
        waitingForInput: effectiveTerminal
          ? false
          : (turn.lastKnownWaitingForInput ?? turn.snapshot.waitingForInput),
        hasPendingSubmission:
          turn.lastKnownHasPendingSubmission ??
          Boolean(turn.snapshot.pendingSubmission),
      };
    }

    const promoteTerminalMeta =
      !turn.snapshot.terminal && Boolean(turn.lastKnownTerminal);
    return {
      status: promoteTerminalMeta
        ? (turn.lastKnownStatus ?? turn.snapshot.status)
        : turn.snapshot.status,
      phase: promoteTerminalMeta
        ? (turn.lastKnownPhase ?? turn.snapshot.phase)
        : turn.snapshot.phase,
      sequenceNumber: snapSeq ?? lastSeq ?? 0,
      terminal: effectiveTerminal,
      waitingForInput: promoteTerminalMeta
        ? false
        : turn.snapshot.waitingForInput,
      hasPendingSubmission: promoteTerminalMeta
        ? (turn.lastKnownHasPendingSubmission ??
          Boolean(turn.snapshot.pendingSubmission))
        : Boolean(turn.snapshot.pendingSubmission),
    };
  }
  return {
    status: turn.lastKnownStatus ?? "queued",
    phase: turn.lastKnownPhase ?? "queued",
    sequenceNumber: lastSeq ?? 0,
    terminal: Boolean(turn.lastKnownTerminal),
    waitingForInput: Boolean(turn.lastKnownWaitingForInput),
    hasPendingSubmission: Boolean(turn.lastKnownHasPendingSubmission),
  };
}

export function pruneTurnsForCap(
  turns: PersistedTurnMetadata[],
  maxTurns = MAX_PERSISTED_TURNS_PER_THREAD
): { turns: PersistedTurnMetadata[]; droppedActiveTurnIds: string[] } {
  const result = turns.slice();
  const droppedActiveTurnIds: string[] = [];

  while (result.length > maxTurns) {
    // 1. Evict oldest terminal turn (not waiting for input, no pending submission).
    let evictIdx = -1;
    let oldestTime = Infinity;
    for (let i = 0; i < result.length; i++) {
      const t = result[i];
      if (isTurnProtectedForPruning(t)) continue;
      if (t.createdAt < oldestTime) {
        oldestTime = t.createdAt;
        evictIdx = i;
      }
    }

    // 2. No terminal turns left -> evict oldest turn deterministically and report it.
    if (evictIdx === -1) {
      oldestTime = Infinity;
      for (let i = 0; i < result.length; i++) {
        const t = result[i];
        if (t.createdAt < oldestTime) {
          oldestTime = t.createdAt;
          evictIdx = i;
        }
      }
      if (evictIdx !== -1) {
        droppedActiveTurnIds.push(result[evictIdx].responseId);
      }
    }

    if (evictIdx === -1) break;
    result.splice(evictIdx, 1);
  }

  return { turns: result, droppedActiveTurnIds };
}

export function pruneThreadsForCap(
  threads: PersistedThreadMetadata[],
  activeLocalThreadId: string | null,
  maxThreads = MAX_PERSISTED_THREADS
): {
  threads: PersistedThreadMetadata[];
  activeLocalThreadId: string | null;
  droppedThreadIds: string[];
} {
  const result = threads.slice();
  const droppedThreadIds: string[] = [];

  while (result.length > maxThreads) {
    let evictIdx = -1;
    let oldestTime = Infinity;
    for (let i = 0; i < result.length; i++) {
      const th = result[i];
      if (activeLocalThreadId && th.localThreadId === activeLocalThreadId) {
        continue;
      }
      if (th.updatedAt < oldestTime) {
        oldestTime = th.updatedAt;
        evictIdx = i;
      }
    }
    if (evictIdx === -1) {
      oldestTime = Infinity;
      for (let i = 0; i < result.length; i++) {
        const th = result[i];
        if (th.updatedAt < oldestTime) {
          oldestTime = th.updatedAt;
          evictIdx = i;
        }
      }
    }
    if (evictIdx === -1) break;
    droppedThreadIds.push(result[evictIdx].localThreadId);
    result.splice(evictIdx, 1);
  }

  const nextActive =
    activeLocalThreadId &&
    result.some((t) => t.localThreadId === activeLocalThreadId)
      ? activeLocalThreadId
      : null;

  return {
    threads: result,
    activeLocalThreadId: nextActive,
    droppedThreadIds,
  };
}

export function buildPersistedPayload(
  threads: LocalThread[],
  activeLocalThreadId: string | null
): {
  payload: PersistedThreadsPayloadV1;
  droppedActiveTurnIds: string[];
  droppedThreadActiveTurnIds: string[];
  droppedThreadIds: string[];
} {
  const seenLocalIds = new Set<string>();
  const seenConversationIds = new Set<string>();
  const converted: PersistedThreadMetadata[] = [];
  const droppedActiveTurnIds: string[] = [];

  for (const thread of threads) {
    // Never persist unbound drafts or threads with no server turns.
    if (!thread.conversationId || thread.turns.length === 0) continue;
    if (
      !isValidOpaqueId(thread.localThreadId) ||
      !isValidOpaqueId(thread.conversationId)
    ) {
      continue;
    }
    if (
      seenLocalIds.has(thread.localThreadId) ||
      seenConversationIds.has(thread.conversationId)
    ) {
      continue;
    }

    const seenRespIds = new Set<string>();
    const rawTurns: PersistedTurnMetadata[] = [];
    for (const turn of thread.turns) {
      if (
        !isValidOpaqueId(turn.responseId) ||
        turn.conversationId !== thread.conversationId ||
        seenRespIds.has(turn.responseId)
      ) {
        continue;
      }
      if (!VALID_MODES.has(turn.mode)) continue;
      if (!isFiniteTimestamp(turn.createdAt)) continue;
      seenRespIds.add(turn.responseId);
      const eff = getEffectiveTurnFields(turn);
      rawTurns.push({
        responseId: turn.responseId,
        conversationId: thread.conversationId,
        createdAt: turn.createdAt,
        mode: turn.mode,
        status: eff.status,
        phase: eff.phase,
        sequenceNumber: eff.sequenceNumber,
        terminal: eff.terminal,
        waitingForInput: eff.waitingForInput,
        hasPendingSubmission: eff.hasPendingSubmission,
        ...(turn.turnKind !== undefined ? { turnKind: turn.turnKind } : {}),
        ...(turn.parentResponseId !== undefined
          ? { parentResponseId: turn.parentResponseId }
          : {}),
        ...(turn.sourceArtifactId !== undefined
          ? { sourceArtifactId: turn.sourceArtifactId }
          : {}),
        ...(turn.sourceFileIndex !== undefined
          ? { sourceFileIndex: turn.sourceFileIndex }
          : {}),
        ...(turn.editModel !== undefined ? { editModel: turn.editModel } : {}),
      });
    }

    if (rawTurns.length === 0) continue;
    const prunedTurns = pruneTurnsForCap(rawTurns, MAX_PERSISTED_TURNS_PER_THREAD);
    droppedActiveTurnIds.push(...prunedTurns.droppedActiveTurnIds);

    seenLocalIds.add(thread.localThreadId);
    seenConversationIds.add(thread.conversationId);

    const safeTitle = isSafeDisplayTitle(thread.title)
      ? thread.title
      : generateThreadTitle(thread.conversationId);

    converted.push({
      localThreadId: thread.localThreadId,
      conversationId: thread.conversationId,
      title: safeTitle,
      createdAt: isFiniteTimestamp(thread.createdAt) ? thread.createdAt : 0,
      updatedAt: isFiniteTimestamp(thread.updatedAt) ? thread.updatedAt : 0,
      turns: prunedTurns.turns,
    });
  }

  const prunedThreads = pruneThreadsForCap(
    converted,
    activeLocalThreadId,
    MAX_PERSISTED_THREADS
  );

  // Use the exact same active/non-terminal predicate for turns inside dropped whole threads.
  const droppedThreadIdSet = new Set(prunedThreads.droppedThreadIds);
  const droppedThreadActiveTurnIds: string[] = [];
  for (const thread of converted) {
    if (!droppedThreadIdSet.has(thread.localThreadId)) continue;
    for (const turn of thread.turns) {
      if (isTurnProtectedForPruning(turn)) {
        droppedThreadActiveTurnIds.push(turn.responseId);
      }
    }
  }

  return {
    payload: {
      schemaVersion: THREAD_SCHEMA_VERSION,
      activeLocalThreadId: prunedThreads.activeLocalThreadId,
      threads: prunedThreads.threads,
    },
    droppedActiveTurnIds,
    droppedThreadActiveTurnIds,
    droppedThreadIds: prunedThreads.droppedThreadIds,
  };
}

export type ParseThreadsResult =
  | { ok: true; data: PersistedThreadsPayloadV1 }
  | { ok: false; reason: string };

export function parsePersistedThreads(raw: string | null): ParseThreadsResult {
  if (raw === null) {
    return {
      ok: true,
      data: {
        schemaVersion: THREAD_SCHEMA_VERSION,
        activeLocalThreadId: null,
        threads: [],
      },
    };
  }
  if (typeof raw !== "string" || raw.trim().length === 0) {
    return { ok: false, reason: "Stored thread metadata is empty or invalid." };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "Stored thread metadata is corrupt JSON." };
  }

  if (!isPlainRecord(parsed)) {
    return { ok: false, reason: "Stored thread metadata must be an object." };
  }
  if (!hasOnlyAllowedKeys(parsed, ROOT_ALLOWED_KEYS)) {
    return { ok: false, reason: "Stored thread metadata contains unknown or forbidden keys." };
  }
  if (parsed.schemaVersion !== THREAD_SCHEMA_VERSION) {
    return { ok: false, reason: "Unsupported thread metadata schema version." };
  }
  if (
    parsed.activeLocalThreadId !== null &&
    !isValidOpaqueId(parsed.activeLocalThreadId)
  ) {
    return { ok: false, reason: "Invalid activeLocalThreadId." };
  }
  if (!Array.isArray(parsed.threads)) {
    return { ok: false, reason: "Stored threads field must be an array." };
  }
  if (parsed.threads.length > MAX_PERSISTED_THREADS) {
    return { ok: false, reason: "Stored threads array exceeds maximum cap." };
  }

  const seenLocalIds = new Set<string>();
  const seenConversationIds = new Set<string>();
  const threads: PersistedThreadMetadata[] = [];

  for (const item of parsed.threads) {
    if (!isPlainRecord(item)) {
      return { ok: false, reason: "Stored thread entry must be an object." };
    }
    if (!hasOnlyAllowedKeys(item, THREAD_ALLOWED_KEYS)) {
      return { ok: false, reason: "Stored thread entry contains unknown or forbidden keys." };
    }
    if (!isValidOpaqueId(item.localThreadId)) {
      return { ok: false, reason: "Invalid thread localThreadId." };
    }
    if (!isValidOpaqueId(item.conversationId)) {
      return { ok: false, reason: "Invalid thread conversationId." };
    }
    if (!isSafeDisplayTitle(item.title)) {
      return { ok: false, reason: "Invalid or unsafe thread title." };
    }
    if (!isFiniteTimestamp(item.createdAt) || !isFiniteTimestamp(item.updatedAt)) {
      return { ok: false, reason: "Invalid thread timestamps." };
    }
    if (!Array.isArray(item.turns)) {
      return { ok: false, reason: "Stored thread turns must be an array." };
    }
    if (item.turns.length > MAX_PERSISTED_TURNS_PER_THREAD) {
      return { ok: false, reason: "Stored thread turns array exceeds maximum cap." };
    }
    if (seenLocalIds.has(item.localThreadId)) {
      return { ok: false, reason: "Duplicate localThreadId in stored threads." };
    }
    if (seenConversationIds.has(item.conversationId)) {
      return { ok: false, reason: "Duplicate conversationId in stored threads." };
    }

    const seenRespIds = new Set<string>();
    const turns: PersistedTurnMetadata[] = [];
    for (const rawTurn of item.turns) {
      if (!isPlainRecord(rawTurn)) {
        return { ok: false, reason: "Stored turn entry must be an object." };
      }
      if (!hasOnlyAllowedKeys(rawTurn, TURN_ALLOWED_KEYS)) {
        return { ok: false, reason: "Stored turn entry contains unknown or forbidden keys." };
      }
      if (!isValidOpaqueId(rawTurn.responseId)) {
        return { ok: false, reason: "Invalid turn responseId." };
      }
      if (!isValidOpaqueId(rawTurn.conversationId)) {
        return { ok: false, reason: "Invalid turn conversationId." };
      }
      if (rawTurn.conversationId !== item.conversationId) {
        return { ok: false, reason: "Turn conversationId does not match parent thread." };
      }
      if (seenRespIds.has(rawTurn.responseId)) {
        return { ok: false, reason: "Duplicate responseId in stored thread." };
      }
      if (!isFiniteTimestamp(rawTurn.createdAt)) {
        return { ok: false, reason: "Invalid turn createdAt timestamp." };
      }
      if (typeof rawTurn.mode !== "string" || !VALID_MODES.has(rawTurn.mode)) {
        return { ok: false, reason: "Invalid or missing turn mode." };
      }
      if (typeof rawTurn.status !== "string" || !VALID_STATUSES.has(rawTurn.status)) {
        return { ok: false, reason: "Invalid turn status." };
      }
      if (typeof rawTurn.phase !== "string" || !VALID_PHASES.has(rawTurn.phase)) {
        return { ok: false, reason: "Invalid turn phase." };
      }
      if (!isValidSequenceNumber(rawTurn.sequenceNumber)) {
        return { ok: false, reason: "Invalid turn sequenceNumber." };
      }
      if (
        typeof rawTurn.terminal !== "boolean" ||
        typeof rawTurn.waitingForInput !== "boolean" ||
        typeof rawTurn.hasPendingSubmission !== "boolean"
      ) {
        return { ok: false, reason: "Invalid turn boolean flags." };
      }
      if (
        rawTurn.turnKind !== undefined &&
        (typeof rawTurn.turnKind !== "string" || !VALID_TURN_KINDS.has(rawTurn.turnKind))
      ) {
        return { ok: false, reason: "Invalid turnKind discriminator." };
      }
      if (
        rawTurn.parentResponseId !== undefined &&
        !isValidOpaqueId(rawTurn.parentResponseId)
      ) {
        return { ok: false, reason: "Invalid turn parentResponseId." };
      }
      if (
        rawTurn.sourceArtifactId !== undefined &&
        !isValidOpaqueId(rawTurn.sourceArtifactId)
      ) {
        return { ok: false, reason: "Invalid turn sourceArtifactId." };
      }
      if (
        rawTurn.sourceFileIndex !== undefined &&
        (typeof rawTurn.sourceFileIndex !== "number" ||
          !Number.isSafeInteger(rawTurn.sourceFileIndex) ||
          rawTurn.sourceFileIndex < 0)
      ) {
        return { ok: false, reason: "Invalid turn sourceFileIndex." };
      }
      if (
        rawTurn.editModel !== undefined &&
        rawTurn.editModel !== EDIT_MODEL_ID
      ) {
        return { ok: false, reason: "Invalid turn editModel." };
      }

      seenRespIds.add(rawTurn.responseId);
      turns.push({
        responseId: rawTurn.responseId,
        conversationId: rawTurn.conversationId,
        createdAt: rawTurn.createdAt,
        mode: rawTurn.mode as AppMode,
        status: rawTurn.status as AgentStatus,
        phase: rawTurn.phase as AgentPhase,
        sequenceNumber: rawTurn.sequenceNumber,
        terminal: rawTurn.terminal,
        waitingForInput: rawTurn.waitingForInput,
        hasPendingSubmission: rawTurn.hasPendingSubmission,
        ...(rawTurn.turnKind !== undefined
          ? { turnKind: rawTurn.turnKind as TurnKind }
          : {}),
        ...(rawTurn.parentResponseId !== undefined
          ? { parentResponseId: rawTurn.parentResponseId as string }
          : {}),
        ...(rawTurn.sourceArtifactId !== undefined
          ? { sourceArtifactId: rawTurn.sourceArtifactId as string }
          : {}),
        ...(rawTurn.sourceFileIndex !== undefined
          ? { sourceFileIndex: rawTurn.sourceFileIndex as number }
          : {}),
        ...(rawTurn.editModel !== undefined
          ? { editModel: rawTurn.editModel as string }
          : {}),
      });
    }

    seenLocalIds.add(item.localThreadId);
    seenConversationIds.add(item.conversationId);
    threads.push({
      localThreadId: item.localThreadId,
      conversationId: item.conversationId,
      title: item.title,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      turns,
    });
  }

  const activeLocalThreadId =
    parsed.activeLocalThreadId &&
    threads.some((t) => t.localThreadId === parsed.activeLocalThreadId)
      ? parsed.activeLocalThreadId
      : null;

  return {
    ok: true,
    data: {
      schemaVersion: THREAD_SCHEMA_VERSION,
      activeLocalThreadId,
      threads,
    },
  };
}

export function persistedThreadToLocal(meta: PersistedThreadMetadata): LocalThread {
  return {
    localThreadId: meta.localThreadId,
    conversationId: meta.conversationId,
    title: meta.title,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    turns: meta.turns.map((t) => ({
      responseId: t.responseId,
      conversationId: t.conversationId,
      mode: t.mode,
      userPrompt: null,
      createdAt: t.createdAt,
      snapshot: null,
      streamError: null,
      streamClosed: true,
      restored: true,
      lastKnownStatus: t.status,
      lastKnownPhase: t.phase,
      lastKnownSequenceNumber: t.sequenceNumber,
      lastKnownTerminal: t.terminal,
      lastKnownWaitingForInput: t.waitingForInput,
      lastKnownHasPendingSubmission: t.hasPendingSubmission,
      hydrationState: "idle",
      hydrationError: null,
      ...(t.turnKind !== undefined ? { turnKind: t.turnKind } : {}),
      ...(t.parentResponseId !== undefined
        ? { parentResponseId: t.parentResponseId }
        : {}),
      ...(t.sourceArtifactId !== undefined
        ? { sourceArtifactId: t.sourceArtifactId }
        : {}),
      ...(t.sourceFileIndex !== undefined
        ? { sourceFileIndex: t.sourceFileIndex }
        : {}),
      ...(t.editModel !== undefined ? { editModel: t.editModel } : {}),
    })),
  };
}

export function loadPersistedThreads(storage: StorageLike | null): {
  data: PersistedThreadsPayloadV1;
  storageUnavailable: boolean;
  parseError: string | null;
} {
  const empty: PersistedThreadsPayloadV1 = {
    schemaVersion: THREAD_SCHEMA_VERSION,
    activeLocalThreadId: null,
    threads: [],
  };
  if (!storage) {
    return { data: empty, storageUnavailable: true, parseError: null };
  }
  let raw: string | null;
  try {
    raw = storage.getItem(THREAD_STORAGE_KEY);
  } catch {
    return { data: empty, storageUnavailable: true, parseError: null };
  }
  const parsed = parsePersistedThreads(raw);
  if (!parsed.ok) {
    return { data: empty, storageUnavailable: false, parseError: parsed.reason };
  }
  return { data: parsed.data, storageUnavailable: false, parseError: null };
}

function pruneOnceForQuota(
  payload: PersistedThreadsPayloadV1
): {
  payload: PersistedThreadsPayloadV1;
  droppedActiveTurnIds: string[];
  droppedThreadActiveTurnIds: string[];
  droppedThreadIds: string[];
} | null {
  if (payload.threads.length > 1) {
    const pruned = pruneThreadsForCap(
      payload.threads,
      payload.activeLocalThreadId,
      payload.threads.length - 1
    );
    const droppedSet = new Set(pruned.droppedThreadIds);
    const droppedThreadActiveTurnIds: string[] = [];
    for (const th of payload.threads) {
      if (!droppedSet.has(th.localThreadId)) continue;
      for (const turn of th.turns) {
        if (isTurnProtectedForPruning(turn)) {
          droppedThreadActiveTurnIds.push(turn.responseId);
        }
      }
    }
    return {
      payload: {
        schemaVersion: THREAD_SCHEMA_VERSION,
        activeLocalThreadId: pruned.activeLocalThreadId,
        threads: pruned.threads,
      },
      droppedActiveTurnIds: [],
      droppedThreadActiveTurnIds,
      droppedThreadIds: pruned.droppedThreadIds,
    };
  }
  if (payload.threads.length === 1 && payload.threads[0].turns.length > 1) {
    const th = payload.threads[0];
    const prunedTurns = pruneTurnsForCap(th.turns, th.turns.length - 1);
    return {
      payload: {
        schemaVersion: THREAD_SCHEMA_VERSION,
        activeLocalThreadId: payload.activeLocalThreadId,
        threads: [{ ...th, turns: prunedTurns.turns }],
      },
      droppedActiveTurnIds: prunedTurns.droppedActiveTurnIds,
      droppedThreadActiveTurnIds: [],
      droppedThreadIds: [],
    };
  }
  return null;
}

function detectUnsupportedFutureSchemaVersion(raw: string | null): number | null {
  if (typeof raw !== "string" || raw.trim().length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainRecord(parsed)) return null;
  if (!Object.hasOwn(parsed, "schemaVersion")) return null;
  const ver = parsed.schemaVersion;
  if (
    typeof ver === "number" &&
    Number.isSafeInteger(ver) &&
    ver > THREAD_SCHEMA_VERSION
  ) {
    return ver;
  }
  return null;
}

function mergePersistedTurnMetadata(
  current: PersistedTurnMetadata,
  incoming: PersistedTurnMetadata
): PersistedTurnMetadata {
  const curSeq = current.sequenceNumber;
  const incSeq = incoming.sequenceNumber;
  if (incSeq < curSeq) {
    return { ...current };
  }
  if (incSeq === curSeq && current.terminal && !incoming.terminal) {
    return { ...current };
  }
  if (incSeq === curSeq && !current.terminal && incoming.terminal) {
    return {
      ...current,
      status: incoming.status,
      phase: incoming.phase,
      sequenceNumber: incSeq,
      terminal: true,
      waitingForInput: false,
      hasPendingSubmission: incoming.hasPendingSubmission,
    };
  }
  if (incSeq > curSeq) {
    const keepTerminalMeta = current.terminal && !incoming.terminal;
    return {
      ...current,
      status: keepTerminalMeta ? current.status : incoming.status,
      phase: keepTerminalMeta ? current.phase : incoming.phase,
      sequenceNumber: incSeq,
      terminal: current.terminal ? true : incoming.terminal,
      waitingForInput: current.terminal ? false : incoming.waitingForInput,
      hasPendingSubmission: incoming.hasPendingSubmission,
    };
  }
  return { ...current };
}

/**
 * Binds an accepted edit job strictly to its originating `localThreadId`,
 * keeping the original turn intact and preventing attachment to a newly active thread
 * after a thread switch during async submission.
 */
export function bindAcceptedEditResponse(params: {
  threads: LocalThread[];
  originatingLocalThreadId: string;
  editId: string;
  conversationId: string;
  source: EditSourceRef;
  model: string;
  mode: AppMode;
  userPrompt: string;
  createdAt: number;
}): { threads: LocalThread[]; attached: boolean } {
  const {
    threads,
    originatingLocalThreadId,
    editId,
    conversationId,
    source,
    model,
    mode,
    userPrompt,
    createdAt,
  } = params;

  const idx = threads.findIndex(
    (t) => t.localThreadId === originatingLocalThreadId
  );
  if (idx === -1) {
    return { threads, attached: false };
  }
  const target = threads[idx];
  if (target.conversationId !== conversationId) {
    return { threads, attached: false };
  }
  if (target.turns.some((t) => t.responseId === editId)) {
    return { threads, attached: true };
  }

  const editTurn: ConversationTurn = {
    responseId: editId,
    conversationId,
    mode,
    userPrompt,
    createdAt,
    snapshot: null,
    streamError: null,
    streamClosed: false,
    restored: false,
    lastKnownStatus: "queued",
    lastKnownPhase: "queued",
    lastKnownSequenceNumber: 0,
    lastKnownTerminal: false,
    lastKnownWaitingForInput: false,
    lastKnownHasPendingSubmission: false,
    hydrationState: "idle",
    hydrationError: null,
    turnKind: "edit",
    parentResponseId: source.responseId,
    sourceArtifactId: source.artifactId,
    sourceFileIndex: source.fileIndex,
    editModel: model,
  };

  const nextThreads = threads.map((t, i) =>
    i === idx
      ? {
          ...t,
          updatedAt: Math.max(t.updatedAt, createdAt),
          turns: [...t.turns, editTurn],
        }
      : t
  );
  return { threads: nextThreads, attached: true };
}

/**
 * Pure persisted-metadata merge + cap enforcement helper.
 * - Never mutates callerPayload or storedPayload.
 * - Preserves callerPayload.activeLocalThreadId (including null for active drafts).
 * - Applies monotonic sequence/terminal merge rules and normal thread/turn caps.
 */
export function mergePersistedPayloads(params: {
  callerPayload: PersistedThreadsPayloadV1;
  storedPayload: PersistedThreadsPayloadV1;
}): {
  payload: PersistedThreadsPayloadV1;
  droppedActiveTurnIds: string[];
  droppedThreadActiveTurnIds: string[];
  droppedThreadIds: string[];
} {
  const { callerPayload, storedPayload } = params;

  const mergedThreads: PersistedThreadMetadata[] = callerPayload.threads.map(
    (th) => ({
      ...th,
      turns: th.turns.map((t) => ({ ...t })),
    })
  );

  for (const storedThread of storedPayload.threads) {
    const matchIdx = mergedThreads.findIndex(
      (t) =>
        t.localThreadId === storedThread.localThreadId ||
        (t.conversationId !== null &&
          storedThread.conversationId !== null &&
          t.conversationId === storedThread.conversationId)
    );
    if (matchIdx === -1) {
      mergedThreads.push({
        ...storedThread,
        turns: storedThread.turns.map((t) => ({ ...t })),
      });
      continue;
    }

    const existing = mergedThreads[matchIdx];
    const effectiveConversationId =
      existing.conversationId ?? storedThread.conversationId;
    const effectiveTitle =
      existing.conversationId === null && storedThread.conversationId !== null
        ? storedThread.title
        : existing.title;
    const mergedTurns = existing.turns.slice();
    const indexByRespId = new Map<string, number>();
    for (let i = 0; i < mergedTurns.length; i++) {
      indexByRespId.set(mergedTurns[i].responseId, i);
    }
    for (const storedTurn of storedThread.turns) {
      if (
        effectiveConversationId === null ||
        storedTurn.conversationId !== effectiveConversationId
      ) {
        continue;
      }
      const existingIdx = indexByRespId.get(storedTurn.responseId);
      if (existingIdx === undefined) {
        indexByRespId.set(storedTurn.responseId, mergedTurns.length);
        mergedTurns.push({ ...storedTurn });
        continue;
      }
      mergedTurns[existingIdx] = mergePersistedTurnMetadata(
        mergedTurns[existingIdx],
        storedTurn
      );
    }
    mergedThreads[matchIdx] = {
      ...existing,
      conversationId: effectiveConversationId,
      title: effectiveTitle,
      createdAt: Math.min(existing.createdAt, storedThread.createdAt),
      updatedAt: Math.max(existing.updatedAt, storedThread.updatedAt),
      turns: mergedTurns,
    };
  }

  const droppedActiveTurnIds: string[] = [];
  const turnCappedThreads: PersistedThreadMetadata[] = mergedThreads.map((th) => {
    const prunedTurns = pruneTurnsForCap(th.turns, MAX_PERSISTED_TURNS_PER_THREAD);
    droppedActiveTurnIds.push(...prunedTurns.droppedActiveTurnIds);
    return {
      ...th,
      turns: prunedTurns.turns,
    };
  });

  const prunedThreads = pruneThreadsForCap(
    turnCappedThreads,
    callerPayload.activeLocalThreadId,
    MAX_PERSISTED_THREADS
  );

  const droppedThreadIdSet = new Set(prunedThreads.droppedThreadIds);
  const droppedThreadActiveTurnIds: string[] = [];
  for (const th of turnCappedThreads) {
    if (!droppedThreadIdSet.has(th.localThreadId)) continue;
    for (const turn of th.turns) {
      if (isTurnProtectedForPruning(turn)) {
        droppedThreadActiveTurnIds.push(turn.responseId);
      }
    }
  }

  return {
    payload: {
      schemaVersion: THREAD_SCHEMA_VERSION,
      activeLocalThreadId:
        callerPayload.activeLocalThreadId === null
          ? null
          : prunedThreads.activeLocalThreadId,
      threads: prunedThreads.threads,
    },
    droppedActiveTurnIds,
    droppedThreadActiveTurnIds,
    droppedThreadIds: prunedThreads.droppedThreadIds,
  };
}

export function savePersistedThreads(
  storage: StorageLike | null,
  payload: PersistedThreadsPayloadV1,
  options?: { clearFailedActive?: boolean }
): {
  ok: boolean;
  quotaFallbackUsed: boolean;
  storageUnavailable: boolean;
  unsupportedSchemaVersion: boolean;
  storedVersion: number | null;
  persistedPayload: PersistedThreadsPayloadV1 | null;
  mergedDroppedActiveTurnIds: string[];
  mergedDroppedThreadActiveTurnIds: string[];
  mergedDroppedThreadIds: string[];
  quotaDroppedActiveTurnIds: string[];
  quotaDroppedThreadActiveTurnIds: string[];
  quotaDroppedThreadIds: string[];
  error: string | null;
} {
  if (!storage) {
    return {
      ok: false,
      quotaFallbackUsed: false,
      storageUnavailable: true,
      unsupportedSchemaVersion: false,
      storedVersion: null,
      persistedPayload: null,
      mergedDroppedActiveTurnIds: [],
      mergedDroppedThreadActiveTurnIds: [],
      mergedDroppedThreadIds: [],
      quotaDroppedActiveTurnIds: [],
      quotaDroppedThreadActiveTurnIds: [],
      quotaDroppedThreadIds: [],
      error: "Local storage is unavailable; continuing in memory only.",
    };
  }

  let rawExisting: string | null;
  try {
    rawExisting = storage.getItem(THREAD_STORAGE_KEY);
  } catch {
    return {
      ok: false,
      quotaFallbackUsed: false,
      storageUnavailable: true,
      unsupportedSchemaVersion: false,
      storedVersion: null,
      persistedPayload: null,
      mergedDroppedActiveTurnIds: [],
      mergedDroppedThreadActiveTurnIds: [],
      mergedDroppedThreadIds: [],
      quotaDroppedActiveTurnIds: [],
      quotaDroppedThreadActiveTurnIds: [],
      quotaDroppedThreadIds: [],
      error: "Local storage is unavailable; continuing in memory only.",
    };
  }

  // Never overwrite a valid future schema version blob.
  const futureVersion = detectUnsupportedFutureSchemaVersion(rawExisting);
  if (futureVersion !== null) {
    return {
      ok: false,
      quotaFallbackUsed: false,
      storageUnavailable: false,
      unsupportedSchemaVersion: true,
      storedVersion: futureVersion,
      persistedPayload: null,
      mergedDroppedActiveTurnIds: [],
      mergedDroppedThreadActiveTurnIds: [],
      mergedDroppedThreadIds: [],
      quotaDroppedActiveTurnIds: [],
      quotaDroppedThreadActiveTurnIds: [],
      quotaDroppedThreadIds: [],
      error: `Saved browser metadata uses a newer schema version (v${futureVersion}). This tab left it untouched and is keeping changes in memory only.`,
    };
  }

  // Best-effort read-merge-write (skipped while clear_failed is active so
  // uncleared stored threads cannot be merged back in). Always clones & caps.
  const emptyStored: PersistedThreadsPayloadV1 = {
    schemaVersion: THREAD_SCHEMA_VERSION,
    activeLocalThreadId: null,
    threads: [],
  };
  let storedToMerge: PersistedThreadsPayloadV1 = emptyStored;
  if (!options?.clearFailedActive && rawExisting !== null) {
    const parsedStored = parsePersistedThreads(rawExisting);
    if (parsedStored.ok) {
      storedToMerge = parsedStored.data;
    }
  }

  const merged = mergePersistedPayloads({
    callerPayload: payload,
    storedPayload: storedToMerge,
  });
  const payloadToWrite = merged.payload;

  try {
    storage.setItem(THREAD_STORAGE_KEY, JSON.stringify(payloadToWrite));
    return {
      ok: true,
      quotaFallbackUsed: false,
      storageUnavailable: false,
      unsupportedSchemaVersion: false,
      storedVersion: null,
      persistedPayload: payloadToWrite,
      mergedDroppedActiveTurnIds: merged.droppedActiveTurnIds,
      mergedDroppedThreadActiveTurnIds: merged.droppedThreadActiveTurnIds,
      mergedDroppedThreadIds: merged.droppedThreadIds,
      quotaDroppedActiveTurnIds: [],
      quotaDroppedThreadActiveTurnIds: [],
      quotaDroppedThreadIds: [],
      error: null,
    };
  } catch (err) {
    if (isQuotaExceededError(err)) {
      // Reuse the already-merged, already-capped payload (never reread/remerge on retry).
      const pruned = pruneOnceForQuota(payloadToWrite);
      if (pruned) {
        try {
          storage.setItem(THREAD_STORAGE_KEY, JSON.stringify(pruned.payload));
          return {
            ok: true,
            quotaFallbackUsed: true,
            storageUnavailable: false,
            unsupportedSchemaVersion: false,
            storedVersion: null,
            persistedPayload: pruned.payload,
            mergedDroppedActiveTurnIds: merged.droppedActiveTurnIds,
            mergedDroppedThreadActiveTurnIds: merged.droppedThreadActiveTurnIds,
            mergedDroppedThreadIds: merged.droppedThreadIds,
            quotaDroppedActiveTurnIds: pruned.droppedActiveTurnIds,
            quotaDroppedThreadActiveTurnIds: pruned.droppedThreadActiveTurnIds,
            quotaDroppedThreadIds: pruned.droppedThreadIds,
            error: null,
          };
        } catch {
          return {
            ok: false,
            quotaFallbackUsed: true,
            storageUnavailable: true,
            unsupportedSchemaVersion: false,
            storedVersion: null,
            persistedPayload: null,
            mergedDroppedActiveTurnIds: merged.droppedActiveTurnIds,
            mergedDroppedThreadActiveTurnIds: merged.droppedThreadActiveTurnIds,
            mergedDroppedThreadIds: merged.droppedThreadIds,
            quotaDroppedActiveTurnIds: [],
            quotaDroppedThreadActiveTurnIds: [],
            quotaDroppedThreadIds: [],
            error: "Local storage quota is full; continuing in memory only.",
          };
        }
      }
      return {
        ok: false,
        quotaFallbackUsed: true,
        storageUnavailable: true,
        unsupportedSchemaVersion: false,
        storedVersion: null,
        persistedPayload: null,
        mergedDroppedActiveTurnIds: merged.droppedActiveTurnIds,
        mergedDroppedThreadActiveTurnIds: merged.droppedThreadActiveTurnIds,
        mergedDroppedThreadIds: merged.droppedThreadIds,
        quotaDroppedActiveTurnIds: [],
        quotaDroppedThreadActiveTurnIds: [],
        quotaDroppedThreadIds: [],
        error: "Local storage quota is full; continuing in memory only.",
      };
    }
    return {
      ok: false,
      quotaFallbackUsed: false,
      storageUnavailable: true,
      unsupportedSchemaVersion: false,
      storedVersion: null,
      persistedPayload: null,
      mergedDroppedActiveTurnIds: merged.droppedActiveTurnIds,
      mergedDroppedThreadActiveTurnIds: merged.droppedThreadActiveTurnIds,
      mergedDroppedThreadIds: merged.droppedThreadIds,
      quotaDroppedActiveTurnIds: [],
      quotaDroppedThreadActiveTurnIds: [],
      quotaDroppedThreadIds: [],
      error: "Local storage is unavailable; continuing in memory only.",
    };
  }
}

export function clearPersistedThreads(storage: StorageLike | null): {
  ok: boolean;
  storageUnavailable: boolean;
} {
  if (!storage) {
    return { ok: false, storageUnavailable: true };
  }
  try {
    storage.removeItem(THREAD_STORAGE_KEY);
    return { ok: true, storageUnavailable: false };
  } catch {
    return { ok: false, storageUnavailable: true };
  }
}

// ---------------------------------------------------------------------------
// Pure thread binding / cross-tab merge / hydration / snapshot helpers
// ---------------------------------------------------------------------------

export type ThreadModeSubmissionDecision =
  | { allowed: true; threadMode: AppMode | null }
  | {
      allowed: false;
      reason:
        | "health_unavailable"
        | "thread_mode_unknown"
        | "thread_mode_mixed"
        | "mode_mismatch";
      threadMode: AppMode | null;
      message: string;
    };

/**
 * Pure pre-POST guard used by sendPrompt().
 * - Unbound drafts (conversationId === null) follow existing health/key gating.
 * - Bound threads fail closed unless serverMode is known AND every turn in the
 *   thread shares that exact mode.
 */
export function checkThreadModeForSubmission(
  thread: LocalThread | null | undefined,
  serverMode: AppMode | null | undefined
): ThreadModeSubmissionDecision {
  if (!thread || thread.conversationId === null) {
    return { allowed: true, threadMode: null };
  }

  if (serverMode !== "mock" && serverMode !== "live") {
    return {
      allowed: false,
      reason: "health_unavailable",
      threadMode: null,
      message:
        "Cannot send a follow-up until the server mode is confirmed. Refresh status or start a new thread in the current mode.",
    };
  }

  if (thread.turns.length === 0) {
    return {
      allowed: false,
      reason: "thread_mode_unknown",
      threadMode: null,
      message:
        "This thread has no known mode. Start a new thread to send a prompt in the current mode.",
    };
  }

  const modes = new Set<AppMode>();
  for (const turn of thread.turns) {
    if (turn.mode !== "mock" && turn.mode !== "live") {
      return {
        allowed: false,
        reason: "thread_mode_unknown",
        threadMode: null,
        message:
          "This thread contains a turn with an unknown mode. Start a new thread to send a prompt in the current mode.",
      };
    }
    modes.add(turn.mode);
  }

  if (modes.size > 1) {
    return {
      allowed: false,
      reason: "thread_mode_mixed",
      threadMode: null,
      message:
        "This thread contains turns from both mock and live modes. Start a new thread to continue in the current mode.",
    };
  }

  const [threadMode] = modes;
  if (threadMode !== serverMode) {
    return {
      allowed: false,
      reason: "mode_mismatch",
      threadMode,
      message: `This thread was created in ${threadMode} mode, but the server is currently running in ${serverMode} mode. Start a new thread to send a prompt in ${serverMode} mode.`,
    };
  }

  return { allowed: true, threadMode };
}

export function checkUnboundDraftHealthMode(
  serverMode: AppMode | null | undefined
):
  | { allowed: true; serverMode: AppMode }
  | { allowed: false; reason: "health_unavailable"; message: string } {
  if (serverMode !== "mock" && serverMode !== "live") {
    return {
      allowed: false,
      reason: "health_unavailable",
      message:
        "Cannot send a prompt until the server mode is confirmed. Refresh status and try again.",
    };
  }
  return { allowed: true, serverMode };
}

export function validateAcceptedChatResponse(
  value: unknown
):
  | { ok: true; responseId: string; conversationId: string; mode: AppMode }
  | { ok: false; message: string } {
  if (!isPlainRecord(value)) {
    return {
      ok: false,
      message: "Server returned an invalid accepted response.",
    };
  }
  if (!isValidOpaqueId(value.responseId) || !isValidOpaqueId(value.conversationId)) {
    return {
      ok: false,
      message: "Server returned invalid response identifiers.",
    };
  }
  if (value.mode !== "mock" && value.mode !== "live") {
    return {
      ok: false,
      message:
        "Server did not return a valid execution mode (mock or live). The response was not bound locally.",
    };
  }
  return {
    ok: true,
    responseId: value.responseId,
    conversationId: value.conversationId,
    mode: value.mode,
  };
}

export type TurnReadModeDecision =
  | { allowed: true }
  | { allowed: false; reason: "health_unavailable" | "mode_mismatch" };

export function checkTurnModeForRead(
  turn: Pick<ConversationTurn, "mode"> | null | undefined,
  healthMode: AppMode | null | undefined
): TurnReadModeDecision {
  if (!turn) return { allowed: true };
  if (healthMode !== "mock" && healthMode !== "live") {
    return { allowed: false, reason: "health_unavailable" };
  }
  if (turn.mode !== healthMode) {
    return { allowed: false, reason: "mode_mismatch" };
  }
  return { allowed: true };
}

export type StreamOpenDecision =
  | { allowed: true }
  | {
      allowed: false;
      reason:
        | "turn_not_found"
        | "inactive_thread"
        | "health_unavailable"
        | "mode_mismatch";
    };

export function canOpenStreamForTurn(params: {
  turn: Pick<ConversationTurn, "mode" | "hydrationState"> | null | undefined;
  ownerLocalThreadId: string | null | undefined;
  activeLocalThreadId: string;
  healthMode: AppMode | null | undefined;
}): StreamOpenDecision {
  const { turn, ownerLocalThreadId, activeLocalThreadId, healthMode } = params;
  if (!turn || !ownerLocalThreadId) {
    return { allowed: false, reason: "turn_not_found" };
  }
  if (ownerLocalThreadId !== activeLocalThreadId) {
    return { allowed: false, reason: "inactive_thread" };
  }
  if (healthMode !== "mock" && healthMode !== "live") {
    return { allowed: false, reason: "health_unavailable" };
  }
  if (turn.hydrationState === "mode_mismatch" || turn.mode !== healthMode) {
    return { allowed: false, reason: "mode_mismatch" };
  }
  return { allowed: true };
}

export function markStreamsClosedForThreadSwitch(
  threads: LocalThread[],
  closedResponseIds: Iterable<string>
): { threads: LocalThread[]; changed: boolean } {
  const closedSet = new Set(closedResponseIds);
  if (closedSet.size === 0) {
    return { threads, changed: false };
  }
  let changed = false;
  const nextThreads = threads.map((thread) => {
    let threadChanged = false;
    const nextTurns = thread.turns.map((turn) => {
      if (!closedSet.has(turn.responseId)) return turn;
      if (turn.snapshot?.terminal === true || turn.lastKnownTerminal === true) {
        return turn;
      }
      if (turn.streamError !== null) {
        return turn;
      }
      const needsIdleHydration =
        turn.snapshot === null && turn.hydrationState === "hydrated";
      if (turn.streamClosed && !needsIdleHydration) {
        return turn;
      }
      threadChanged = true;
      changed = true;
      return {
        ...turn,
        streamClosed: true,
        ...(needsIdleHydration ? { hydrationState: "idle" as const } : {}),
      };
    });
    return threadChanged ? { ...thread, turns: nextTurns } : thread;
  });
  return { threads: changed ? nextThreads : threads, changed };
}

export function planActiveThreadStreamResumes(
  thread: LocalThread | null | undefined,
  health: HealthResponse | null
): string[] {
  if (!thread || !health) return [];
  if (health.mode === "live" && !health.falKeyConfigured) return [];
  const ids: string[] = [];
  for (const turn of thread.turns) {
    if (!turn.snapshot) continue;
    if (turn.mode !== health.mode) continue;
    if (
      turn.hydrationState === "mode_mismatch" ||
      turn.hydrationState === "unavailable"
    ) {
      continue;
    }
    if (turn.streamError !== null) continue;
    if (!turn.streamClosed) continue;
    if (!canResumeStream(turn.snapshot)) continue;
    ids.push(turn.responseId);
  }
  return ids;
}

export function bindAcceptedChatResponse(params: {
  threads: LocalThread[];
  activeLocalThreadId: string;
  originatingLocalThreadId: string;
  responseId: string;
  conversationId: string;
  mode: AppMode;
  expectedMode?: AppMode | null;
  userPrompt: string;
  createdAt: number;
}): {
  threads: LocalThread[];
  activeLocalThreadId: string;
  modeMismatch: boolean;
} {
  const {
    threads,
    activeLocalThreadId,
    originatingLocalThreadId,
    responseId,
    conversationId,
    mode,
    expectedMode = null,
    userPrompt,
    createdAt,
  } = params;

  const modeMismatch = expectedMode !== null && mode !== expectedMode;

  const newTurn: ConversationTurn = {
    responseId,
    conversationId,
    mode,
    userPrompt,
    createdAt,
    snapshot: null,
    streamError: modeMismatch
      ? {
          code: "mode_mismatch",
          message: `The server accepted this response in ${mode} mode, which differs from the expected ${expectedMode} mode. Streaming was not started.`,
        }
      : null,
    streamClosed: modeMismatch,
    restored: false,
    lastKnownStatus: "queued",
    lastKnownPhase: "queued",
    lastKnownSequenceNumber: 0,
    lastKnownTerminal: false,
    lastKnownWaitingForInput: false,
    lastKnownHasPendingSubmission: false,
    hydrationState: modeMismatch ? "mode_mismatch" : "hydrated",
    hydrationError: null,
  };

  const idx = threads.findIndex(
    (t) => t.localThreadId === originatingLocalThreadId
  );

  // If the originating thread still exists, bind ONLY to it — never touch active thread!
  if (idx !== -1) {
    const target = threads[idx];
    if (target.turns.some((t) => t.responseId === responseId)) {
      return { threads, activeLocalThreadId, modeMismatch };
    }
    const updatedThread: LocalThread = {
      ...target,
      conversationId: target.conversationId ?? conversationId,
      title:
        target.conversationId === null
          ? generateThreadTitle(conversationId)
          : target.title,
      updatedAt: createdAt,
      turns: [...target.turns, newTurn],
    };
    const nextThreads = threads.slice();
    nextThreads[idx] = updatedThread;
    return { threads: nextThreads, activeLocalThreadId, modeMismatch };
  }

  // Originating thread was cleared while POST was pending: append it separately
  // without mutating whichever thread is currently active.
  const recreated: LocalThread = {
    localThreadId: originatingLocalThreadId,
    conversationId,
    title: generateThreadTitle(conversationId),
    createdAt,
    updatedAt: createdAt,
    turns: [newTurn],
  };
  return {
    threads: [...threads, recreated],
    activeLocalThreadId,
    modeMismatch,
  };
}

export function mergeStorageEventUpdate(params: {
  currentThreads: LocalThread[];
  currentActiveLocalThreadId: string;
  rawNewValue: string | null;
  clearFailedActive?: boolean;
}): {
  threads: LocalThread[];
  activeLocalThreadId: string;
  ignoredClear: boolean;
  parseError: string | null;
  changedResponseIds: string[];
} {
  const {
    currentThreads,
    currentActiveLocalThreadId,
    rawNewValue,
    clearFailedActive = false,
  } = params;

  // While clear_failed is active, ignore incoming storage payloads so uncleared
  // threads cannot resurrect into in-memory state before removeItem() succeeds.
  if (clearFailedActive) {
    return {
      threads: currentThreads,
      activeLocalThreadId: currentActiveLocalThreadId,
      ignoredClear: false,
      parseError: null,
      changedResponseIds: [],
    };
  }

  // Cross-tab clear / remove MUST NOT wipe unsaved draft state or active streams.
  if (rawNewValue === null) {
    return {
      threads: currentThreads,
      activeLocalThreadId: currentActiveLocalThreadId,
      ignoredClear: true,
      parseError: null,
      changedResponseIds: [],
    };
  }

  const parsed = parsePersistedThreads(rawNewValue);
  if (!parsed.ok) {
    return {
      threads: currentThreads,
      activeLocalThreadId: currentActiveLocalThreadId,
      ignoredClear: false,
      parseError: parsed.reason,
      changedResponseIds: [],
    };
  }

  const nextThreads: LocalThread[] = currentThreads.map((t) => ({
    ...t,
    turns: t.turns.slice(),
  }));
  const changedResponseIds: string[] = [];

  for (const incomingMeta of parsed.data.threads) {
    const incoming = persistedThreadToLocal(incomingMeta);
    const matchIdx = nextThreads.findIndex(
      (t) =>
        t.localThreadId === incoming.localThreadId ||
        (t.conversationId !== null &&
          t.conversationId === incoming.conversationId)
    );
    if (matchIdx === -1) {
      nextThreads.push(incoming);
      for (const t of incoming.turns) {
        changedResponseIds.push(t.responseId);
      }
      continue;
    }

    const existing = nextThreads[matchIdx];
    const mergedTurns = existing.turns.slice();
    const indexByRespId = new Map<string, number>();
    for (let i = 0; i < mergedTurns.length; i++) {
      indexByRespId.set(mergedTurns[i].responseId, i);
    }
    for (const incomingTurn of incoming.turns) {
      const existingIdx = indexByRespId.get(incomingTurn.responseId);
      if (existingIdx === undefined) {
        indexByRespId.set(incomingTurn.responseId, mergedTurns.length);
        mergedTurns.push(incomingTurn);
        changedResponseIds.push(incomingTurn.responseId);
        continue;
      }
      // Existing turn: strictly monotonic merge on lastKnown metadata;
      // never regress sequence, never flip terminal -> non-terminal at <= seq,
      // and never overwrite in-memory prompt/snapshot/stream state.
      const cur = mergedTurns[existingIdx];
      const curEff = getEffectiveTurnFields(cur);
      const incSeq = incomingTurn.lastKnownSequenceNumber ?? 0;
      if (incSeq < curEff.sequenceNumber) continue;
      if (
        incSeq === curEff.sequenceNumber &&
        curEff.terminal &&
        !incomingTurn.lastKnownTerminal
      ) {
        continue;
      }
      if (
        incSeq === curEff.sequenceNumber &&
        !curEff.terminal &&
        incomingTurn.lastKnownTerminal
      ) {
        mergedTurns[existingIdx] = {
          ...cur,
          lastKnownStatus: incomingTurn.lastKnownStatus,
          lastKnownPhase: incomingTurn.lastKnownPhase,
          lastKnownSequenceNumber: incSeq,
          lastKnownTerminal: true,
          lastKnownWaitingForInput: false,
          lastKnownHasPendingSubmission:
            incomingTurn.lastKnownHasPendingSubmission,
        };
        changedResponseIds.push(incomingTurn.responseId);
        continue;
      }
      if (incSeq > curEff.sequenceNumber) {
        const keepTerminalMeta =
          curEff.terminal && !incomingTurn.lastKnownTerminal;
        mergedTurns[existingIdx] = {
          ...cur,
          lastKnownStatus: keepTerminalMeta
            ? curEff.status
            : incomingTurn.lastKnownStatus,
          lastKnownPhase: keepTerminalMeta
            ? curEff.phase
            : incomingTurn.lastKnownPhase,
          lastKnownSequenceNumber: incSeq,
          lastKnownTerminal: curEff.terminal ? true : incomingTurn.lastKnownTerminal,
          lastKnownWaitingForInput: curEff.terminal
            ? false
            : incomingTurn.lastKnownWaitingForInput,
          lastKnownHasPendingSubmission:
            incomingTurn.lastKnownHasPendingSubmission,
        };
        changedResponseIds.push(incomingTurn.responseId);
      }
    }
    nextThreads[matchIdx] = {
      ...existing,
      conversationId: existing.conversationId ?? incoming.conversationId,
      updatedAt: Math.max(existing.updatedAt, incoming.updatedAt),
      turns: mergedTurns,
    };
  }

  return {
    threads: nextThreads,
    activeLocalThreadId: currentActiveLocalThreadId,
    ignoredClear: false,
    parseError: null,
    changedResponseIds,
  };
}

export interface HydrationPlan {
  autoQueue: string[];
  deferredIds: string[];
  modeMismatchIds: string[];
  skippedReason: "health_unavailable" | "missing_api_key" | null;
}

export function planThreadHydration(
  thread: LocalThread | null | undefined,
  health: HealthResponse | null
): HydrationPlan {
  if (!thread || thread.turns.length === 0) {
    return {
      autoQueue: [],
      deferredIds: [],
      modeMismatchIds: [],
      skippedReason: null,
    };
  }
  if (!health) {
    return {
      autoQueue: [],
      deferredIds: [],
      modeMismatchIds: [],
      skippedReason: "health_unavailable",
    };
  }
  if (health.mode === "live" && !health.falKeyConfigured) {
    return {
      autoQueue: [],
      deferredIds: [],
      modeMismatchIds: [],
      skippedReason: "missing_api_key",
    };
  }

  const modeMismatchIds: string[] = [];
  const activeToHydrate: ConversationTurn[] = [];
  const terminalToConsider: ConversationTurn[] = [];

  for (const turn of thread.turns) {
    if (turn.mode !== health.mode) {
      modeMismatchIds.push(turn.responseId);
      continue;
    }
    if (turn.snapshot !== null || turn.hydrationState === "unavailable") {
      continue;
    }
    const eff = getEffectiveTurnFields(turn);
    if (isTurnProtectedForPruning(eff)) {
      activeToHydrate.push(turn);
    } else {
      terminalToConsider.push(turn);
    }
  }

  // Newest terminal turns first; auto-hydrate at most MAX_AUTO_HYDRATE_TERMINAL_TURNS.
  terminalToConsider.sort((a, b) => b.createdAt - a.createdAt);
  const autoTerminal = terminalToConsider.slice(0, MAX_AUTO_HYDRATE_TERMINAL_TURNS);
  const deferredTerminal = terminalToConsider.slice(MAX_AUTO_HYDRATE_TERMINAL_TURNS);

  return {
    autoQueue: [
      ...activeToHydrate.map((t) => t.responseId),
      ...autoTerminal.map((t) => t.responseId),
    ],
    deferredIds: deferredTerminal.map((t) => t.responseId),
    modeMismatchIds,
    skippedReason: null,
  };
}

export type StorageWarningKind =
  | "clear_failed"
  | "unsupported_schema_version"
  | "storage_unavailable"
  | "active_pruned"
  | "history_pruned";

export interface StorageWarningState {
  kind: StorageWarningKind;
  severity: 1 | 2 | 3; // 3 = highest, 1 = lowest
  message: string;
}

const STORAGE_WARNING_PRIORITY: Record<StorageWarningKind, number> = {
  history_pruned: 1,
  active_pruned: 2,
  storage_unavailable: 3,
  unsupported_schema_version: 4,
  clear_failed: 5,
};

export function buildClearFailedWarning(): StorageWarningState {
  return {
    kind: "clear_failed",
    severity: 3,
    message:
      "Saved browser metadata could not be removed and may reappear after reload. Remote work and backend answer locks were not affected.",
  };
}

export function buildUnsupportedSchemaWarning(
  storedVersion: number
): StorageWarningState {
  return {
    kind: "unsupported_schema_version",
    severity: 3,
    message: `Saved browser metadata uses a newer schema version (v${storedVersion}). This tab left it untouched and is keeping changes in memory only.`,
  };
}

export function buildStorageUnavailableWarning(message: string): StorageWarningState {
  return {
    kind: "storage_unavailable",
    severity: 3,
    message,
  };
}

export function buildPruningWarning(params: {
  droppedActiveTurnIds: string[];
  droppedThreadActiveTurnIds: string[];
  droppedThreadIds: string[];
  quotaFallbackUsed?: boolean;
}): StorageWarningState | null {
  const activeCount = new Set([
    ...params.droppedActiveTurnIds,
    ...params.droppedThreadActiveTurnIds,
  ]).size;

  if (activeCount > 0) {
    return {
      kind: "active_pruned",
      severity: 2,
      message: `${activeCount} active or paused turn(s) exceeded browser storage caps and were omitted from saved browser metadata. They remain visible in this tab, but may not be accessible after reload. Remote work and backend answer locks are unaffected.`,
    };
  }

  if (params.droppedThreadIds.length > 0 || params.quotaFallbackUsed) {
    return {
      kind: "history_pruned",
      severity: 1,
      message: params.quotaFallbackUsed
        ? "Browser storage quota was reached; older saved thread metadata was pruned and may not be accessible after reload. Remote work and backend answer locks are unaffected."
        : "Older thread metadata exceeded browser storage caps and was omitted from saved browser metadata. It remains visible in this tab, and remote work is unaffected.",
    };
  }

  return null;
}

export function selectStorageWarning(params: {
  current: StorageWarningState | null;
  next: StorageWarningState | null;
  clearCurrentIfResolved?: boolean;
}): StorageWarningState | null {
  const { current, next, clearCurrentIfResolved = false } = params;
  if (clearCurrentIfResolved) return next;
  if (!next) return current;
  if (!current) return next;
  // Explicit precedence: clear_failed > unsupported_schema_version >
  // storage_unavailable > active_pruned > history_pruned.
  return STORAGE_WARNING_PRIORITY[next.kind] >=
    STORAGE_WARNING_PRIORITY[current.kind]
    ? next
    : current;
}

export function shouldClearComposerDraft(
  submittedRevision: number,
  currentRevision: number
): boolean {
  return submittedRevision === currentRevision;
}

export function resolvePostSubmitDraftAction(params: {
  accepted: boolean;
  submittedRevision: number;
  currentRevision: number;
}): "clear" | "preserve" {
  if (!params.accepted) return "preserve";
  return shouldClearComposerDraft(params.submittedRevision, params.currentRevision)
    ? "clear"
    : "preserve";
}

export type ReconcileArbitrationPhase = "success_200" | "failure";

export function shouldApplyReconcileResult(params: {
  requestClearGen: number;
  currentClearGen: number;
  requestGetRev: number;
  latestGetRev: number;
  requestAnswerRev: number;
  latestAnswerRev: number;
  requestSnapshotRev: number;
  latestSnapshotRev: number;
  phase: ReconcileArbitrationPhase;
}): boolean {
  if (params.requestClearGen !== params.currentClearGen) return false;
  if (params.requestGetRev !== params.latestGetRev) return false;
  if (params.requestAnswerRev !== params.latestAnswerRev) return false;
  if (params.phase === "failure") {
    return params.requestSnapshotRev === params.latestSnapshotRev;
  }
  // For valid 200 GETs, allow snapshotRev drift so an equal-sequence GET can
  // reconcile submissions against the latest in-memory turn and snapshot.
  return true;
}

export function shouldApplyAnswerOutcome(params: {
  requestClearGen: number;
  currentClearGen: number;
}): boolean {
  return params.requestClearGen === params.currentClearGen;
}

export function resolveRejectedGetMutation(params: {
  hasLoadedSnapshot: boolean;
  canApplyFailure: boolean;
  requestClearGen: number;
  currentClearGen: number;
  requestGetRev: number;
  latestGetRev: number;
  requestAnswerRev: number;
  latestAnswerRev: number;
  currentHydrationState?: TurnHydrationState;
}): "write_error" | "reset_loading_to_idle" | "ignore" {
  if (params.hasLoadedSnapshot) return "ignore";
  if (params.canApplyFailure) return "write_error";
  const stillOwnsLoading =
    params.requestClearGen === params.currentClearGen &&
    params.requestGetRev === params.latestGetRev &&
    params.requestAnswerRev === params.latestAnswerRev;
  if (stillOwnsLoading && params.currentHydrationState === "loading") {
    return "reset_loading_to_idle";
  }
  return "ignore";
}

export function canStartHydrationRequest(
  inFlight: ReadonlySet<string> | ReadonlyMap<string, unknown>,
  responseId: string,
  maxConcurrency = MAX_CONCURRENT_HYDRATIONS
): boolean {
  if (inFlight.has(responseId)) return false;
  return inFlight.size < maxConcurrency;
}

export interface InFlightReconcileEntry {
  token: number;
  generation?: number;
}

export function releaseReconcileEntry(
  map: Map<string, InFlightReconcileEntry>,
  responseId: string,
  token: number
): boolean {
  const current = map.get(responseId);
  if (!current || current.token !== token) return false;
  map.delete(responseId);
  return true;
}

export function invalidateStaleHydrationEntries(
  map: Map<string, InFlightReconcileEntry>,
  currentGeneration: number
): string[] {
  const removed: string[] = [];
  for (const [responseId, entry] of map.entries()) {
    if (entry.generation !== undefined && entry.generation < currentGeneration) {
      map.delete(responseId);
      removed.push(responseId);
    }
  }
  return removed;
}

export interface GetReconciliationDecision {
  acceptTurnSnapshot: boolean;
  shouldSyncSubmissions: boolean;
  shouldResumeStream: boolean;
  nextHydrationState: TurnHydrationState;
  errorMessage: string | null;
  reason:
    | "accepted"
    | "equal_sequence"
    | "invalid_snapshot"
    | "conversation_mismatch"
    | "stale_sequence"
    | "terminal_regression";
  outcome: "updated" | "unchanged" | "error";
}

function isValidResponseSnapshotShape(value: unknown): value is ResponseSnapshot {
  if (!isPlainRecord(value)) return false;
  if (!isValidOpaqueId(value.id) || !isValidOpaqueId(value.conversationId)) {
    return false;
  }
  if (typeof value.status !== "string" || !VALID_STATUSES.has(value.status)) {
    return false;
  }
  if (typeof value.phase !== "string" || !VALID_PHASES.has(value.phase)) {
    return false;
  }
  if (!isValidSequenceNumber(value.sequenceNumber)) return false;
  if (
    typeof value.terminal !== "boolean" ||
    typeof value.waitingForInput !== "boolean"
  ) {
    return false;
  }
  if (!Array.isArray(value.pendingInputs)) return false;
  return true;
}

/**
 * Unified GET reconciliation decision helper (Fixes 1 & 2).
 * - Invalid snapshot or conversationId mismatch: rejects snapshot, skips submission sync,
 *   transitions hydration UI to "error" (never hangs on loading).
 * - Strictly older sequence: rejects snapshot & skips submission sync; transitions to "error"
 *   when no snapshot is loaded yet (cold manual load), preserving any already-loaded snapshot.
 * - Equal sequence with loaded snapshot: keeps existing snapshot while allowing submission sync
 *   (preserves Feature 1 reconciliation-gate clearing on current equal-sequence GETs).
 * - Cold restore (snapshot === null): allows incoming seq >= lastKnownSequenceNumber.
 */
export function evaluateGetReconciliation(params: {
  turn: ConversationTurn;
  snapshot: unknown;
}): GetReconciliationDecision {
  const { turn, snapshot } = params;

  if (!isValidResponseSnapshotShape(snapshot)) {
    return {
      acceptTurnSnapshot: false,
      shouldSyncSubmissions: false,
      shouldResumeStream: false,
      nextHydrationState: "error",
      errorMessage: "Server returned an invalid response snapshot.",
      reason: "invalid_snapshot",
      outcome: "error",
    };
  }

  if (snapshot.conversationId !== turn.conversationId) {
    return {
      acceptTurnSnapshot: false,
      shouldSyncSubmissions: false,
      shouldResumeStream: false,
      nextHydrationState: "error",
      errorMessage:
        "Server returned a snapshot for a different conversation ID. Snapshot ignored.",
      reason: "conversation_mismatch",
      outcome: "error",
    };
  }

  const snapSeq =
    turn.snapshot &&
    typeof turn.snapshot.sequenceNumber === "number" &&
    Number.isFinite(turn.snapshot.sequenceNumber)
      ? turn.snapshot.sequenceNumber
      : null;
  const lastSeq =
    typeof turn.lastKnownSequenceNumber === "number" &&
    Number.isFinite(turn.lastKnownSequenceNumber)
      ? turn.lastKnownSequenceNumber
      : null;
  const effectiveCurrentSeq =
    snapSeq !== null && lastSeq !== null
      ? Math.max(snapSeq, lastSeq)
      : snapSeq ?? lastSeq;
  const currentEffectiveTerminal =
    turn.snapshot?.terminal === true || turn.lastKnownTerminal === true;
  const preservedHydrationState: TurnHydrationState =
    turn.hydrationState ?? "hydrated";

  // Uniform terminal-monotonicity policy across equal-seq, catch-up, cold-restore,
  // and strictly newer GETs: never let a non-terminal GET regress terminal state.
  if (currentEffectiveTerminal && !snapshot.terminal) {
    if (turn.snapshot !== null) {
      return {
        acceptTurnSnapshot: false,
        shouldSyncSubmissions: false,
        shouldResumeStream: false,
        nextHydrationState: preservedHydrationState,
        errorMessage: null,
        reason: "terminal_regression",
        outcome: "unchanged",
      };
    }
    return {
      acceptTurnSnapshot: false,
      shouldSyncSubmissions: false,
      shouldResumeStream: false,
      nextHydrationState: "error",
      errorMessage:
        "Reconciliation returned a non-terminal snapshot for a turn previously recorded as terminal.",
      reason: "terminal_regression",
      outcome: "error",
    };
  }

  // Strictly older than effective sequence (checking both live snapshot & lastKnownSequenceNumber).
  if (effectiveCurrentSeq !== null && snapshot.sequenceNumber < effectiveCurrentSeq) {
    if (turn.snapshot !== null) {
      return {
        acceptTurnSnapshot: false,
        shouldSyncSubmissions: false,
        shouldResumeStream: false,
        nextHydrationState: preservedHydrationState,
        errorMessage: null,
        reason: "stale_sequence",
        outcome: "unchanged",
      };
    }
    return {
      acceptTurnSnapshot: false,
      shouldSyncSubmissions: false,
      shouldResumeStream: false,
      nextHydrationState: "error",
      errorMessage:
        "Server returned an older response snapshot than saved metadata.",
      reason: "stale_sequence",
      outcome: "unchanged",
    };
  }

  // Equal to effective sequence:
  // - Sub-case A: live snapshot already at this sequence -> keep currentSnapshot untouched
  //   (including equal-seq terminal: false -> true non-promotion policy), allow submission sync.
  // - Sub-case B: cold restore (snapshot === null) or catch-up (live snapshot behind lastKnownSequenceNumber)
  //   -> accept GET snapshot to populate/catch up turn.snapshot.
  if (effectiveCurrentSeq !== null && snapshot.sequenceNumber === effectiveCurrentSeq) {
    if (turn.snapshot !== null && snapSeq !== null && snapshot.sequenceNumber === snapSeq) {
      return {
        acceptTurnSnapshot: false,
        shouldSyncSubmissions: true,
        shouldResumeStream: false,
        nextHydrationState: "hydrated",
        errorMessage: null,
        reason: "equal_sequence",
        outcome: "unchanged",
      };
    }
    return {
      acceptTurnSnapshot: true,
      shouldSyncSubmissions: true,
      shouldResumeStream: canResumeStream(snapshot),
      nextHydrationState: "hydrated",
      errorMessage: null,
      reason: "accepted",
      outcome: "updated",
    };
  }

  // Strictly newer than effective state (or no prior finite sequence).
  return {
    acceptTurnSnapshot: true,
    shouldSyncSubmissions: true,
    shouldResumeStream: canResumeStream(snapshot),
    nextHydrationState: "hydrated",
    errorMessage: null,
    reason: "accepted",
    outcome: "updated",
  };
}

export function evaluateSnapshotUpdate(params: {
  turn: ConversationTurn;
  snapshot: ResponseSnapshot;
  source: "get" | "sse";
}): { accept: boolean; reason: "accepted" | "conversation_mismatch" | "stale_sequence" } {
  const { turn, snapshot, source } = params;
  if (
    !isValidOpaqueId(snapshot.conversationId) ||
    snapshot.conversationId !== turn.conversationId
  ) {
    return { accept: false, reason: "conversation_mismatch" };
  }
  if (!Number.isSafeInteger(snapshot.sequenceNumber) || snapshot.sequenceNumber < 0) {
    return { accept: false, reason: "stale_sequence" };
  }

  const currentEffectiveTerminal =
    turn.snapshot?.terminal === true || turn.lastKnownTerminal === true;
  if (currentEffectiveTerminal && !snapshot.terminal) {
    return { accept: false, reason: "stale_sequence" };
  }

  const lastSeq =
    turn.lastKnownSequenceNumber !== undefined &&
    Number.isSafeInteger(turn.lastKnownSequenceNumber) &&
    turn.lastKnownSequenceNumber >= 0
      ? turn.lastKnownSequenceNumber
      : null;

  if (turn.snapshot) {
    const snapOk =
      source === "get"
        ? shouldReplaceSnapshotOnGet(turn.snapshot, snapshot)
        : shouldReplaceSnapshot(turn.snapshot, snapshot);
    if (!snapOk) {
      return { accept: false, reason: "stale_sequence" };
    }
  }

  if (lastSeq !== null) {
    const metaOk =
      source === "get"
        ? snapshot.sequenceNumber > lastSeq
        : snapshot.sequenceNumber >= lastSeq;
    if (!metaOk) {
      return { accept: false, reason: "stale_sequence" };
    }
  }

  return { accept: true, reason: "accepted" };
}

export interface AnswerSnapshotArbitration {
  acceptSnapshot: boolean;
  shouldUpdateTurn: boolean;
  shouldBumpSnapshotRevision: boolean;
  shouldSyncSubmissions: boolean;
  shouldConsiderResumeStream: boolean;
  reason: "no_snapshot" | "accepted" | "conversation_mismatch" | "stale_sequence";
}

/**
 * Pure arbitration helper for POST /api/responses/:id/answer snapshots in submitAnswer().
 * Uses evaluateSnapshotUpdate(..., source: "sse") so equal-sequence, stale-sequence,
 * conversation-mismatch, and terminal-protection semantics stay aligned with existing policy.
 */
export function evaluateAnswerSnapshotForCommit(params: {
  turn: ConversationTurn | null | undefined;
  snapshot: ResponseSnapshot | null | undefined;
}): AnswerSnapshotArbitration {
  const { turn, snapshot } = params;
  if (!snapshot) {
    return {
      acceptSnapshot: false,
      shouldUpdateTurn: false,
      shouldBumpSnapshotRevision: false,
      shouldSyncSubmissions: false,
      shouldConsiderResumeStream: false,
      reason: "no_snapshot",
    };
  }
  if (!turn) {
    return {
      acceptSnapshot: false,
      shouldUpdateTurn: false,
      shouldBumpSnapshotRevision: false,
      shouldSyncSubmissions: false,
      shouldConsiderResumeStream: false,
      reason: "conversation_mismatch",
    };
  }
  const evalRes = evaluateSnapshotUpdate({
    turn,
    snapshot,
    source: "sse",
  });
  if (!evalRes.accept) {
    return {
      acceptSnapshot: false,
      shouldUpdateTurn: false,
      shouldBumpSnapshotRevision: false,
      shouldSyncSubmissions: false,
      shouldConsiderResumeStream: false,
      reason: evalRes.reason,
    };
  }
  return {
    acceptSnapshot: true,
    shouldUpdateTurn: true,
    shouldBumpSnapshotRevision: true,
    shouldSyncSubmissions: true,
    shouldConsiderResumeStream: true,
    reason: "accepted",
  };
}

export function canOpenAdditionalStream(
  activeIds: ReadonlySet<string>,
  responseId: string,
  maxStreams = MAX_ACTIVE_STREAMS
): boolean {
  if (activeIds.has(responseId)) return true;
  return activeIds.size < maxStreams;
}

export function classifyStreamError(params: {
  closedIntentionally: boolean;
  reachedTerminal: boolean;
  isCurrentSource: boolean;
}): "ignore" | "connection_interrupted" {
  if (
    params.closedIntentionally ||
    params.reachedTerminal ||
    !params.isCurrentSource
  ) {
    return "ignore";
  }
  return "connection_interrupted";
}

export async function runHydrationQueue(params: {
  queue: string[];
  maxConcurrency?: number;
  isAborted: () => boolean;
  worker: (responseId: string) => Promise<{ httpStatus: number | null; aborted: boolean }>;
  onRemainingIdle?: (remainingIds: string[]) => void;
}): Promise<{
  haltedReason: "rate_limited" | "service_unavailable" | null;
  startedIds: string[];
}> {
  const {
    queue,
    maxConcurrency = MAX_CONCURRENT_HYDRATIONS,
    isAborted,
    worker,
    onRemainingIdle,
  } = params;

  let nextIdx = 0;
  let haltedReason: "rate_limited" | "service_unavailable" | null = null;
  const startedIds: string[] = [];

  const loop = async () => {
    while (!haltedReason && !isAborted()) {
      const respId = queue[nextIdx++];
      if (!respId) break;
      startedIds.push(respId);

      const res = await worker(respId);
      if (res.aborted || isAborted()) break;

      if (res.httpStatus === 429) {
        haltedReason = "rate_limited";
        break;
      }
      if (res.httpStatus === 503) {
        haltedReason = "service_unavailable";
        break;
      }
    }
  };

  const count = Math.min(Math.max(1, maxConcurrency), queue.length);
  await Promise.all(Array.from({ length: count }, () => loop()));

  if (haltedReason && nextIdx < queue.length && onRemainingIdle) {
    onRemainingIdle(queue.slice(nextIdx));
  }

  return { haltedReason, startedIds };
}
