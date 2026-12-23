import crypto from "node:crypto";
import { Router, type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import type {
  ApiErrorResponse,
  ChatAcceptedResponse,
  ChatRequestBody,
  ResponseSnapshot,
} from "../../shared/types.js";
import { getAgentClient } from "../agentClient.js";
import { env } from "../env.js";
import { normalizeAgentError } from "../errors.js";
import { chatIdempotencyStore } from "../idempotency.js";
import {
  createMockSession,
  getMockSession,
  streamMockSnapshots,
} from "../mockAgent.js";
import { toResponseSnapshot } from "../snapshot.js";

const MAX_PROMPT_LENGTH = 2000;
const MAX_IDEMPOTENCY_KEY_LENGTH = 128;
const MAX_CONVERSATION_ID_LENGTH = 128;
const CREATE_TIMEOUT_MS = 30_000;
const STREAM_TIMEOUT_MS = 5 * 60 * 1000;
const HEARTBEAT_INTERVAL_MS = 15_000;

export const chatRouter = Router();

const chatRateLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 30,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: {
    error: "Rate limit exceeded. Please wait before sending more prompts.",
    code: "rate_limited",
  } satisfies ApiErrorResponse,
});

export interface SseLifecycleHooks {
  onHeartbeatCleared?: () => void;
  onCleanup?: () => void;
  onAbort?: () => void;
  onStreamSignal?: (signal: AbortSignal) => void;
  heartbeatIntervalMs?: number;
}

export interface SseStreamResult {
  closedByServer: boolean;
  clientAborted: boolean;
  cleanupCalls: number;
}

class SseStreamError extends Error {
  constructor(
    public readonly code: string,
    message: string
  ) {
    super(message);
  }
}

/**
 * Minimal, explicit SSE lifecycle helper shared by the production route and
 * zero-credit verification tests. Never calls `agent.responses.cancel()`.
 */
export async function runSseStream(
  res: Response,
  streamFactory: (signal: AbortSignal) => AsyncIterable<ResponseSnapshot>,
  options: {
    errorLogLabel: string;
    hooks?: SseLifecycleHooks;
  }
): Promise<SseStreamResult> {
  // 1. Bail out before starting the SDK stream if the response is already closed.
  if (res.destroyed || res.writableEnded) {
    return { closedByServer: false, clientAborted: false, cleanupCalls: 0 };
  }

  // Set required SSE headers before flushing.
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();

  const abortController = new AbortController();
  options.hooks?.onStreamSignal?.(abortController.signal);

  let closedByServer = false;
  let clientAborted = false;
  let cleanedUp = false;
  let cleanupCalls = 0;

  // 2. Guard every write with !closedByServer && !res.writableEnded && !res.destroyed.
  const canWrite = () => !closedByServer && !res.writableEnded && !res.destroyed;
  const writeEvent = (event: string, data: unknown) => {
    if (!canWrite()) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  // 3. Use res.once("close", onClose); abort ONLY on premature disconnect.
  const onClose = () => {
    if (!closedByServer && !res.writableEnded) {
      clientAborted = true;
      abortController.abort();
      options.hooks?.onAbort?.();
    }
  };
  res.once("close", onClose);

  const heartbeatMs = options.hooks?.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;
  const heartbeat = setInterval(() => {
    if (canWrite()) {
      res.write(": keepalive\n\n");
    }
  }, heartbeatMs);

  // 4. One-shot idempotent cleanup called in finally (no .unref() hiding leaks).
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    cleanupCalls += 1;
    clearInterval(heartbeat);
    options.hooks?.onHeartbeatCleared?.();
    res.off("close", onClose);
    options.hooks?.onCleanup?.();
  };

  const finishNormally = () => {
    closedByServer = true;
    if (!res.writableEnded && !res.destroyed) {
      res.end();
    }
  };

  try {
    let lastSnapshot: ResponseSnapshot | null = null;

    for await (const snapshot of streamFactory(abortController.signal)) {
      if (clientAborted || !canWrite()) break;
      lastSnapshot = snapshot;
      writeEvent("snapshot", snapshot);

      if (snapshot.terminal || snapshot.waitingForInput) {
        writeEvent("done", {
          responseId: snapshot.id,
          status: snapshot.status,
          phase: snapshot.phase,
          terminal: snapshot.terminal,
          waitingForInput: snapshot.waitingForInput,
        });
        finishNormally();
        return { closedByServer, clientAborted, cleanupCalls };
      }
    }

    if (!clientAborted && lastSnapshot && canWrite()) {
      writeEvent("done", {
        responseId: lastSnapshot.id,
        status: lastSnapshot.status,
        phase: lastSnapshot.phase,
        terminal: lastSnapshot.terminal,
        waitingForInput: lastSnapshot.waitingForInput,
      });
    }
    if (!clientAborted) {
      finishNormally();
    }
  } catch (err) {
    if (clientAborted || abortController.signal.aborted) {
      return { closedByServer, clientAborted, cleanupCalls };
    }
    if (err instanceof SseStreamError) {
      writeEvent("error_event", {
        error: err.message,
        code: err.code,
      } satisfies ApiErrorResponse);
      finishNormally();
      return { closedByServer, clientAborted, cleanupCalls };
    }
    const normalized = normalizeAgentError(err);
    console.error(
      `[CREOVA] SSE stream error for ${options.errorLogLabel} (${normalized.status} ${normalized.code})`
    );
    writeEvent("error_event", {
      error: normalized.message,
      code: normalized.code,
    } satisfies ApiErrorResponse);
    finishNormally();
  } finally {
    cleanup();
    if (!res.writableEnded && !res.destroyed) {
      closedByServer = true;
      res.end();
    }
  }

  return { closedByServer, clientAborted, cleanupCalls };
}

function isValidSingleLineId(value: string, maxLen: number): boolean {
  return (
    value.length > 0 &&
    value.length <= maxLen &&
    !/[\r\n]/.test(value)
  );
}

/**
 * Step 1 of the two-step async architecture.
 * Submits the prompt via `agent.responses.create()` (which sets `background: true`
 * inside @fal-ai/client@1.11.0-alpha.4) and returns 202 Accepted immediately.
 */
chatRouter.post("/chat", chatRateLimiter, async (req: Request, res: Response) => {
  const body = req.body as Partial<ChatRequestBody> | undefined;
  const prompt = typeof body?.prompt === "string" ? body.prompt.trim() : "";

  if (!prompt) {
    res.status(400).json({
      error: "Please enter a prompt describing what you want to create.",
      code: "empty_prompt",
    } satisfies ApiErrorResponse);
    return;
  }

  if (prompt.length > MAX_PROMPT_LENGTH) {
    res.status(400).json({
      error: `Prompt must be ${MAX_PROMPT_LENGTH} characters or fewer.`,
      code: "prompt_too_long",
    } satisfies ApiErrorResponse);
    return;
  }

  const conversationId =
    typeof body?.conversationId === "string" && body.conversationId.trim()
      ? body.conversationId.trim()
      : undefined;

  if (
    conversationId !== undefined &&
    !isValidSingleLineId(conversationId, MAX_CONVERSATION_ID_LENGTH)
  ) {
    res.status(400).json({
      error: "Invalid conversationId format.",
      code: "invalid_conversation_id",
    } satisfies ApiErrorResponse);
    return;
  }

  const rawKey =
    typeof body?.idempotencyKey === "string" && body.idempotencyKey.trim()
      ? body.idempotencyKey.trim()
      : undefined;

  if (
    rawKey !== undefined &&
    !isValidSingleLineId(rawKey, MAX_IDEMPOTENCY_KEY_LENGTH)
  ) {
    res.status(400).json({
      error: "Invalid idempotencyKey format.",
      code: "invalid_idempotency_key",
    } satisfies ApiErrorResponse);
    return;
  }

  const idempotencyKey = rawKey ?? crypto.randomUUID();

  // Live mode without FAL_KEY must return HTTP 503 — never silently switch to mock mode.
  if (!env.mockAgent && !env.isFalKeyConfigured()) {
    res.status(503).json({
      error:
        "Live generation is unavailable because FAL_KEY is not configured on the server.",
      code: "missing_api_key",
    } satisfies ApiErrorResponse);
    return;
  }

  try {
    const { task, deduplicated } = await chatIdempotencyStore.runOnce(
      idempotencyKey,
      async () => {
        if (env.mockAgent) {
          const mock = createMockSession(prompt, conversationId);
          return {
            responseId: mock.responseId,
            conversationId: mock.conversationId,
          };
        }

        const agent = getAgentClient();
        if (!agent) {
          throw new Error("Agent client unavailable");
        }

        // Do NOT force on_ambiguity: "ask" or reviewBeforeGenerating in Tier 1.
        const accepted = await agent.responses.create(
          {
            input: prompt,
            ...(conversationId ? { conversation: conversationId } : {}),
          },
          {
            idempotencyKey,
            timeoutMs: CREATE_TIMEOUT_MS,
          }
        );

        return {
          responseId: accepted.id,
          conversationId: accepted.fal.conversation_id,
        };
      }
    );

    res.status(202).json({
      responseId: task.responseId,
      conversationId: task.conversationId,
      mode: env.getMode(),
      deduplicated,
    } satisfies ChatAcceptedResponse);
  } catch (err) {
    // Errors are NOT cached by chatIdempotencyStore.
    const normalized = normalizeAgentError(err);
    console.error(`[CREOVA] POST /api/chat failed (${normalized.status} ${normalized.code})`);
    res.status(normalized.status).json({
      error: normalized.message,
      code: normalized.code,
    } satisfies ApiErrorResponse);
  }
});

/**
 * Step 2 of the two-step async architecture.
 * Streams full response snapshots to the frontend via Server-Sent Events.
 * Disconnecting this SSE connection aborts ONLY local observation — it never
 * calls agent.responses.cancel() on the remote generation task.
 */
chatRouter.get("/responses/:id/stream", async (req: Request, res: Response) => {
  const rawId = req.params.id;
  const responseId = typeof rawId === "string" ? rawId.trim() : "";
  if (!isValidSingleLineId(responseId, 160)) {
    res.status(400).json({
      error: "Invalid response ID.",
      code: "invalid_response_id",
    } satisfies ApiErrorResponse);
    return;
  }

  await runSseStream(
    res,
    async function* (signal) {
      if (env.mockAgent) {
        const mockSession = getMockSession(responseId);
        if (!mockSession) {
          throw new SseStreamError(
            "not_found",
            "Mock response session not found."
          );
        }
        yield* streamMockSnapshots(mockSession, signal);
        return;
      }

      const agent = getAgentClient();
      if (!agent) {
        throw new SseStreamError(
          "missing_api_key",
          "Live streaming is unavailable because FAL_KEY is not configured on the server."
        );
      }

      // agent.responses.stream yields full AgentResponseView snapshots and stops
      // on terminal states or waiting_for_input (via isAgentStopped).
      for await (const view of agent.responses.stream(responseId, {
        signal,
        timeoutMs: STREAM_TIMEOUT_MS,
        maxReconnects: 3,
        reconnectDelayMs: 750,
      })) {
        yield toResponseSnapshot(view, false);
      }
    },
    { errorLogLabel: responseId }
  );
});
