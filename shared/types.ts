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
  errorMessage?: string;
}

export interface PendingInputQuestion {
  id: string;
  text: string;
  options: Array<{ id: string; label: string; description?: string }>;
}

export interface PendingInputItem {
  id: string;
  kind: "clarification" | "approval";
  prompt: string;
  questions?: PendingInputQuestion[];
}

export interface ResponseErrorInfo {
  code: string;
  message: string;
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
  error: ResponseErrorInfo | null;
  isMock: boolean;
  terminal: boolean;
  waitingForInput: boolean;
}

export interface HealthResponse {
  ok: true;
  mode: "live" | "mock";
  falKeyConfigured: boolean;
}

export interface ChatAcceptedResponse {
  responseId: string;
  conversationId: string;
  mode: "live" | "mock";
  deduplicated: boolean;
}

export interface ChatRequestBody {
  prompt: string;
  conversationId?: string;
  idempotencyKey?: string;
}

export interface ApiErrorResponse {
  error: string;
  code: string;
}
