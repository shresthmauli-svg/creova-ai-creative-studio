import {
  isAgentTerminal,
  type AgentOperation,
  type AgentResponseView,
} from "@fal-ai/client";
import type {
  MediaArtifact,
  OperationSummary,
  PendingInputItem,
  ResponseSnapshot,
} from "../shared/types.js";

/**
 * Converts a full AgentResponseView snapshot from @fal-ai/client into the
 * compact snapshot shape sent over SSE to the CREOVA frontend.
 */
export function toResponseSnapshot(
  view: AgentResponseView,
  isMock = false
): ResponseSnapshot {
  const operations: OperationSummary[] = view.output
    .filter((item): item is AgentOperation => item.type === "fal.operation")
    .map((op) => ({
      id: op.id,
      kind: op.kind,
      name: op.name,
      status: op.status,
      progressMessage: op.progress?.message,
      errorMessage: op.error?.message,
    }));

  const artifacts: MediaArtifact[] = view.artifacts.map((art) => ({
    id: art.id,
    kind: art.kind,
    mediaType: art.media_type,
    files: (art.files ?? []).map((f) => ({
      role: f.role,
      url: f.url,
      mimeType: f.mime_type,
      urlExpiresAt: f.url_expires_at ?? null,
    })),
  }));

  const pendingInputs: PendingInputItem[] = view.pending_inputs.map((req) => ({
    id: req.id,
    kind: req.kind,
    prompt: req.prompt,
    questions:
      req.kind === "clarification"
        ? req.questions.map((q) => ({
            id: q.id,
            text: q.text,
            options: q.options.map((opt) => ({
              id: opt.id,
              label: opt.label,
              description: opt.description,
            })),
          }))
        : undefined,
  }));

  const terminal = isAgentTerminal(view);
  const waitingForInput = view.fal.phase === "waiting_for_input";

  return {
    id: view.id,
    conversationId: view.fal.conversation_id,
    status: view.status,
    phase: view.fal.phase,
    sequenceNumber: view.fal.sequence_number,
    outputText: view.output_text,
    artifacts,
    operations,
    pendingInputs,
    error: view.error
      ? { code: view.error.code, message: view.error.message }
      : null,
    isMock,
    terminal,
    waitingForInput,
  };
}
