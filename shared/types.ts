export type AgentStatus =
  | "queued"
  | "in_progress"
  | "completed"
  | "incomplete"
  | "failed"
  | "cancelled";

export type AgentPhase =
  | "queued"
  | "running"
  | "waiting_for_input"
  | "cancelling"
  | "finished";

export interface MediaFile {
  role: string;
  url: string;
  mimeType: string;
  urlExpiresAt: string | null;
}

export interface MediaArtifact {
  id: string;
  kind: "media" | "file" | "data" | "composition";
  mediaType?: "image" | "video" | "audio" | "3d";
  files: MediaFile[];
}

export interface OperationSummary {
  id: string;
  kind: string;
  name: string;
  status: "queued" | "in_progress" | "completed" | "failed" | "cancelled";
  progressMessage?: string;
  progressCompleted?: number;
  progressTotal?: number;
  errorMessage?: string;
}

export interface PendingInputQuestion {
  id: string;
  text: string;
  multiple: boolean;
  allowText: boolean;
  options: Array<{ id: string; label: string; description?: string }>;
}

export interface PendingInputTargetSummary {
  itemId: string;
  revision: number;
  kind?: string;
  label?: string;
  resolved: boolean;
}

export interface PendingInputItem {
  id: string;
  kind: "clarification" | "approval";
  status: "pending" | "answered" | "rejected" | "expired" | "cancelled";
  prompt: string;
  expiresAt?: string | null;
  questions?: PendingInputQuestion[];
  target?: { itemId: string; revision: number };
  targetSummary?: PendingInputTargetSummary;
  acceptedAnswers?: Array<"approve" | "reject">;
}

export interface ResponseErrorInfo {
  code: string;
  message: string;
}

export interface PendingSubmissionInfo {
  inputRequestId: string;
  action: "retry_input";
  error: ResponseErrorInfo;
}

export interface ResponseSnapshot {
  id: string;
  conversationId: string;
  status: AgentStatus;
  phase: AgentPhase;
  sequenceNumber: number;
  outputText: string;
  artifacts: MediaArtifact[];
  operations: OperationSummary[];
  pendingInputs: PendingInputItem[];
  pendingSubmission: PendingSubmissionInfo | null;
  error: ResponseErrorInfo | null;
  isMock: boolean;
  terminal: boolean;
  waitingForInput: boolean;
}

export const EDIT_MODEL_ID = "openai/gpt-image-2/edit" as const;

export type TurnKind = "agent" | "edit";

export interface EditSourceRef {
  responseId: string;
  artifactId: string;
  fileIndex: number;
}

export interface EditRequestBody {
  source: EditSourceRef;
  conversationId: string;
  prompt: string;
}

export interface EditAcceptedResponse {
  editId: string;
  conversationId: string;
  source: EditSourceRef;
  model: typeof EDIT_MODEL_ID;
  mode: "mock";
  deduplicated: boolean;
}

export interface EditJobSnapshot {
  id: string;
  kind: "edit";
  conversationId: string;
  source: EditSourceRef;
  model: typeof EDIT_MODEL_ID;
  status: "queued" | "in_progress" | "completed" | "failed";
  phase: "queued" | "running" | "finished";
  sequenceNumber: number;
  outputText: string;
  artifacts: MediaArtifact[];
  error: ResponseErrorInfo | null;
  isMock: boolean;
  terminal: boolean;
}

export interface EditRetrieveResponse {
  editId: string;
  conversationId: string;
  snapshot: EditJobSnapshot;
  mode: "mock";
}

export interface HealthResponse {
  ok: true;
  mode: "live" | "mock";
  falKeyConfigured: boolean;
  liveEditEnabled?: boolean;
  mockEditEnabled?: boolean;
  serverInstanceId?: string;
}

export interface ChatAcceptedResponse {
  responseId: string;
  conversationId: string;
  mode: "live" | "mock";
  deduplicated: boolean;
  replayed?: boolean;
  serverInstanceId?: string;
}

export interface ChatRequestBody {
  prompt: string;
  conversationId?: string;
  idempotencyKey?: string;
}

export interface ClarificationAnswerEntry {
  question_id: string;
  selected_option_ids: string[];
  text?: string;
}

export type AnswerPayload =
  | { kind: "answers"; answers: ClarificationAnswerEntry[] }
  | { kind: "approval"; decision: "approve" | "reject" };

export interface AnswerRequestBody {
  input_request_id: string;
  answer: AnswerPayload;
}

export interface AnswerAcceptedResponse {
  responseId: string;
  conversationId: string;
  snapshot: ResponseSnapshot;
  mode: "live" | "mock";
  deduplicated: false;
  refreshRequired: false;
}

export interface AnswerPendingSubmissionResponse {
  accepted: false;
  responseId: string;
  conversationId: string;
  snapshot: ResponseSnapshot;
  mode: "live" | "mock";
  deduplicated: false;
  refreshRequired: true;
  pendingSubmission: true;
}

export interface AnswerDuplicateResponse {
  accepted: true;
  responseId: string;
  mode: "live" | "mock";
  deduplicated: true;
  refreshRequired: true;
}

export type AnswerSuccessResponse =
  | AnswerAcceptedResponse
  | AnswerPendingSubmissionResponse
  | AnswerDuplicateResponse;

export interface RetrieveResponse {
  responseId: string;
  conversationId: string;
  snapshot: ResponseSnapshot;
  mode: "live" | "mock";
}

export interface ApiErrorResponse {
  error: string;
  code: string;
  retryAfterSeconds?: number;
  reconciliationRequired?: boolean;
  refreshRequired?: boolean;
  lockRetained?: boolean;
  pendingSubmission?: boolean;
  mode?: "live" | "mock";
  recordedMode?: "live" | "mock";
  currentMode?: "live" | "mock";
  dispatchInvoked?: boolean;
  outcome?: "uncertain";
  statusLookupAvailable?: boolean;
  retryAllowed?: boolean;
  responseId?: string;
}
