import {
  isAgentTerminal,
  type AgentBlock,
  type AgentOperation,
  type AgentOutputItem,
  type AgentResponseView,
} from "@fal-ai/client";
import type {
  MediaArtifact,
  OperationSummary,
  PendingInputItem,
  PendingInputTargetSummary,
  PendingSubmissionInfo,
  ResponseSnapshot,
} from "../shared/types.js";
import { sanitizeDisplayLabel, sanitizeErrorCode, sanitizeErrorMessage } from "./errors.js";

function resolveTargetSummary(
  output: AgentOutputItem[],
  target: { item_id: string; revision: number }
): PendingInputTargetSummary {
  const matched = output.find((item) => {
    if (item.id !== target.item_id) return false;
    if (item.type === "fal.operation") {
      return typeof item.revision === "number" && item.revision === target.revision;
    }
    if (item.type === "fal.artifact") {
      return item.revision === target.revision;
    }
    if (item.type === "message") {
      return item.content.some(
        (part): part is AgentBlock =>
          part.type === "fal.block" && part.revision === target.revision
      );
    }
    return false;
  });

  if (!matched) {
    return {
      itemId: target.item_id,
      revision: target.revision,
      resolved: false,
    };
  }

  let kind: string = matched.type;
  let rawLabel = "";
  if (matched.type === "fal.operation") {
    kind = matched.kind || "operation";
    rawLabel = matched.name || matched.kind || "Pending operation";
  } else if (matched.type === "fal.artifact") {
    kind = matched.media_type || matched.kind || "artifact";
    rawLabel = `Artifact (${kind})`;
  } else if (matched.type === "message") {
    const block = matched.content.find(
      (part): part is AgentBlock =>
        part.type === "fal.block" && part.revision === target.revision
    );
    if (block) {
      kind = block.kind || "block";
      const dataObj =
        block.data && typeof block.data === "object" && !Array.isArray(block.data)
          ? (block.data as Record<string, unknown>)
          : null;
      rawLabel =
        (dataObj && typeof dataObj.title === "string" && dataObj.title) ||
        block.fallback_text ||
        "Pending plan step";
    }
  }

  return {
    itemId: target.item_id,
    revision: target.revision,
    kind: sanitizeDisplayLabel(kind, "item", 40),
    label: sanitizeDisplayLabel(rawLabel, "Approval target", 160),
    resolved: true,
  };
}

/**
 * Converts a full AgentResponseView snapshot from @fal-ai/client into the
 * compact, sanitized snapshot shape sent over SSE / REST to the CREOVA frontend.
 * Never exposes raw response.output or raw upstream error prose.
 */
export function toResponseSnapshot(
  view: AgentResponseView,
  isMock = false
): ResponseSnapshot {
  const operations: OperationSummary[] = view.output
    .filter((item): item is AgentOperation => item.type === "fal.operation")
    .map((op) => {
      const rawCompleted = op.progress?.completed;
      const rawTotal = op.progress?.total;
      const hasValidProgressPair =
        typeof rawCompleted === "number" &&
        typeof rawTotal === "number" &&
        Number.isFinite(rawCompleted) &&
        Number.isFinite(rawTotal) &&
        Number.isInteger(rawCompleted) &&
        Number.isInteger(rawTotal) &&
        rawTotal > 0 &&
        rawCompleted >= 0 &&
        rawCompleted <= rawTotal;
      return {
        id: op.id,
        kind: op.kind,
        name: sanitizeDisplayLabel(op.name, "operation", 120),
        status: op.status,
        progressMessage: op.progress?.message
          ? sanitizeDisplayLabel(op.progress.message, "", 200) || undefined
          : undefined,
        ...(hasValidProgressPair
          ? { progressCompleted: rawCompleted, progressTotal: rawTotal }
          : {}),
        errorMessage: op.error?.message
          ? sanitizeErrorMessage(op.error.message, "Operation failed.")
          : undefined,
      };
    });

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

  const pendingInputs: PendingInputItem[] = view.pending_inputs.map((req) => {
    if (req.kind === "clarification") {
      return {
        id: req.id,
        kind: "clarification",
        status: req.status,
        prompt: sanitizeDisplayLabel(req.prompt, "Please provide clarification.", 2000),
        expiresAt: req.expires_at ?? null,
        questions: (req.questions ?? []).map((q) => ({
          id: q.id,
          text: sanitizeDisplayLabel(q.text, "Question", 2000),
          multiple: Boolean(q.multiple),
          allowText: Boolean(q.allow_text),
          options: (q.options ?? []).map((opt) => ({
            id: opt.id,
            label: sanitizeDisplayLabel(opt.label, opt.id, 300),
            description: opt.description
              ? sanitizeDisplayLabel(opt.description, "", 500) || undefined
              : undefined,
          })),
        })),
      };
    }

    return {
      id: req.id,
      kind: "approval",
      status: req.status,
      prompt: sanitizeDisplayLabel(req.prompt, "Please review and approve.", 2000),
      expiresAt: req.expires_at ?? null,
      target: req.target
        ? { itemId: req.target.item_id, revision: req.target.revision }
        : undefined,
      targetSummary: req.target
        ? resolveTargetSummary(view.output, req.target)
        : undefined,
      acceptedAnswers: Array.isArray(req.accepted_answers)
        ? req.accepted_answers.filter(
            (a): a is "approve" | "reject" => a === "approve" || a === "reject"
          )
        : [],
    };
  });

  const rawPendingSub = view.fal.pending_submission;
  const pendingSubmission: PendingSubmissionInfo | null = rawPendingSub
    ? {
        inputRequestId: rawPendingSub.input_request_id,
        action: rawPendingSub.action,
        error: {
          code: sanitizeErrorCode(rawPendingSub.error?.code, "pending_submission"),
          message: sanitizeErrorMessage(
            rawPendingSub.error?.message,
            "A previous answer requires attention before continuing."
          ),
        },
      }
    : null;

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
    pendingSubmission,
    error: view.error
      ? {
          code: sanitizeErrorCode(view.error.code, "agent_error"),
          message: sanitizeErrorMessage(
            view.error.message,
            "Generation failed."
          ),
        }
      : null,
    isMock,
    terminal,
    waitingForInput,
  };
}
