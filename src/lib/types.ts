import type {
  AgentPhase,
  AgentStatus,
  AnswerPayload,
  EditSourceRef,
  PendingSubmissionInfo,
  ResponseSnapshot,
  TurnKind,
} from "../../shared/types";

export type AppMode = "live" | "mock";

export type TurnHydrationState =
  | "idle"
  | "queued"
  | "loading"
  | "hydrated"
  | "deferred"
  | "mode_mismatch"
  | "unavailable"
  | "error";

export interface ConversationTurn {
  /** Keyed by Agent responseId so subsequent turns never overwrite prior turns. */
  responseId: string;
  conversationId: string;
  mode: AppMode;
  /**
   * Prompt text for turns created during this page session.
   * Always null for turns restored from local metadata persistence.
   */
  userPrompt: string | null;
  createdAt: number;
  snapshot: ResponseSnapshot | null;
  streamError: { code: string; message: string } | null;
  streamClosed: boolean;
  restored?: boolean;
  lastKnownStatus?: AgentStatus;
  lastKnownPhase?: AgentPhase;
  lastKnownSequenceNumber?: number;
  lastKnownTerminal?: boolean;
  lastKnownWaitingForInput?: boolean;
  lastKnownHasPendingSubmission?: boolean;
  hydrationState?: TurnHydrationState;
  hydrationError?: string | null;
  /** Optional turn discriminator; absent means "agent" for backward compatibility. */
  turnKind?: TurnKind;
  /** Optional lineage fields for edited images (preserved even if source turn is pruned). */
  parentResponseId?: string;
  sourceArtifactId?: string;
  sourceFileIndex?: number;
  editModel?: string;
}

export interface ActiveEditTarget {
  source: EditSourceRef;
  conversationId: string;
}

export interface LocalThread {
  /** Stable client-side identifier, separate from server conversationId. */
  localThreadId: string;
  /** Null until the first POST /api/chat returns 202 with a server conversationId. */
  conversationId: string | null;
  title: string;
  createdAt: number;
  updatedAt: number;
  turns: ConversationTurn[];
}

export interface PersistedTurnMetadata {
  responseId: string;
  conversationId: string;
  createdAt: number;
  mode: AppMode;
  status: AgentStatus;
  phase: AgentPhase;
  sequenceNumber: number;
  terminal: boolean;
  waitingForInput: boolean;
  hasPendingSubmission: boolean;
  /** Optional backward-compatible v1 discriminator; absent means "agent". */
  turnKind?: TurnKind;
  /** Optional backward-compatible v1 lineage fields for edited turns. */
  parentResponseId?: string;
  sourceArtifactId?: string;
  sourceFileIndex?: number;
  editModel?: string;
}

export interface PersistedThreadMetadata {
  localThreadId: string;
  conversationId: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  turns: PersistedTurnMetadata[];
}

export interface PersistedThreadsPayloadV1 {
  schemaVersion: 1;
  activeLocalThreadId: string | null;
  threads: PersistedThreadMetadata[];
}

export type AnswerSubmissionStatus =
  | "submitting"
  | "accepted"
  | "uncertain"
  | "pending_submission"
  | "error"
  | "resolved";

export interface ReconciliationMeta {
  /** Timestamp of the last SUCCESSFUL status check (never overwritten by failures). */
  lastCheckedAt: number | null;
  lastOutcome: "updated" | "unchanged" | "error";
  lastErrorAt?: number;
  lastErrorMessage?: string;
}

/**
 * In-memory per-(responseId, inputRequestId) submission state.
 * Never persisted to localStorage, sessionStorage, or IndexedDB.
 */
export interface AnswerSubmissionState {
  key: string;
  responseId: string;
  inputRequestId: string;
  idempotencyKey: string | null;
  submittedPayload: AnswerPayload | null;
  status: AnswerSubmissionStatus;
  errorCode: string | null;
  errorMessage: string | null;
  retryAfterSeconds: number | null;
  cooldownUntil: number | null;
  reconciliationRequired: boolean;
  refreshRequired: boolean;
  lockRetained: boolean;
  pendingSubmission: PendingSubmissionInfo | null;
  editLocked: boolean;
  reconciliationMeta: ReconciliationMeta | null;
  mode: "live" | "mock" | null;
}

export function answerSubmissionKey(
  responseId: string,
  inputRequestId: string
): string {
  return JSON.stringify([responseId, inputRequestId]);
}
