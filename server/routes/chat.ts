import crypto from "node:crypto";
import express, { Router, type NextFunction, type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import type {
  AnswerAcceptedResponse,
  AnswerDuplicateResponse,
  AnswerPendingSubmissionResponse,
  ApiErrorResponse,
  ChatAcceptedResponse,
  ChatRequestBody,
  ResponseSnapshot,
  RetrieveResponse,
} from "../../shared/types.js";
import { getAgentClient } from "../agentClient.js";
import { answerStateStore, type AnswerStateStore } from "../answerStore.js";
import { env } from "../env.js";
import { classifyAnswerUpstreamError, normalizeAgentError } from "../errors.js";
import {
  chatRequestStore,
  computeCanonicalChatHash,
  type ChatIdempotencyStore,
} from "../idempotency.js";
import {
  addMockEvictListener,
  addMockLockChecker,
  addMockTerminalListener,
  answerMockSession,
  createMockSession,
  getMockSession,
  retrieveMockSnapshot,
  streamMockSnapshots,
} from "../mockAgent.js";
import { toResponseSnapshot } from "../snapshot.js";
import {
  computeCanonicalAnswerHash,
  parseIdempotencyKeyHeader,
  validateAnswerBodyLayerA,
  validateRouteResponseId,
} from "../validation.js";

const MAX_PROMPT_LENGTH = 2000;
const MAX_IDEMPOTENCY_KEY_LENGTH = 128;
const MAX_CONVERSATION_ID_LENGTH = 128;
const CREATE_TIMEOUT_MS = 30_000;
const ANSWER_TIMEOUT_MS = 45_000;
const RETRIEVE_TIMEOUT_MS = 15_000;
const STREAM_TIMEOUT_MS = 5 * 60 * 1000;
const HEARTBEAT_INTERVAL_MS = 15_000;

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
  if (res.destroyed || res.writableEnded) {
    return { closedByServer: false, clientAborted: false, cleanupCalls: 0 };
  }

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

  const canWrite = () => !closedByServer && !res.writableEnded && !res.destroyed;
  const writeEvent = (event: string, data: unknown) => {
    if (!canWrite()) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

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

      if (snapshot.terminal || snapshot.waitingForInput || snapshot.pendingSubmission) {
        writeEvent("done", {
          responseId: snapshot.id,
          status: snapshot.status,
          phase: snapshot.phase,
          terminal: snapshot.terminal,
          waitingForInput: snapshot.waitingForInput,
          pendingSubmission: Boolean(snapshot.pendingSubmission),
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
        pendingSubmission: Boolean(lastSnapshot.pendingSubmission),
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
  return value.length > 0 && value.length <= maxLen && !/[\r\n]/.test(value);
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const err = new Error(`${label} timed out after ${ms}ms`);
      err.name = "TimeoutError";
      reject(err);
    }, ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function safeJsonParserErrorHandler(
  err: unknown,
  _req: Request,
  res: Response,
  next: NextFunction
): void {
  if (typeof err === "object" && err !== null) {
    const e = err as { type?: unknown; status?: unknown };
    if (e.type === "entity.too.large" || e.status === 413) {
      res.status(413).json({
        error: "Request body exceeds the 256 KB limit.",
        code: "payload_too_large",
      } satisfies ApiErrorResponse);
      return;
    }
    if (e.type === "entity.parse.failed" || e.status === 400) {
      res.status(400).json({
        error: "Invalid JSON request body.",
        code: "invalid_request",
      } satisfies ApiErrorResponse);
      return;
    }
  }
  next(err);
}

export interface ChatRouterOptions {
  store?: AnswerStateStore;
  chatStore?: ChatIdempotencyStore;
  answerTimeoutMs?: number;
  retrieveTimeoutMs?: number;
  allowMockPendingSubmissionRetry?: boolean;
  /** Internal test hook: injected live client getter (never exposed over HTTP). */
  getLiveAgentOverride?: () => ReturnType<typeof getAgentClient>;
}

const CHAT_KEY_PRINTABLE_RE = /^[\x21-\x7e]+$/;

/**
 * Factory creating the API router with a SHARED POST rate limiter
 * (30 req / 10 min / IP across POST /api/chat and POST /api/responses/:id/answer)
 * and an INDEPENDENT GET rate limiter (120 req / 10 min / IP on GET /api/responses/:id).
 */
export function createChatRouter(options: ChatRouterOptions = {}): Router {
  const router = Router();
  const store = options.store ?? answerStateStore;
  const chatStore = options.chatStore ?? chatRequestStore;
  const answerTimeoutMs = options.answerTimeoutMs ?? ANSWER_TIMEOUT_MS;
  const retrieveTimeoutMs = options.retrieveTimeoutMs ?? RETRIEVE_TIMEOUT_MS;
  const resolveAgent = options.getLiveAgentOverride ?? getAgentClient;

  // Observe Mock completions/cancellations even with zero SSE/GET subscribers,
  // protect accepted_active/uncertain Chat records from eviction, and convert
  // evicted accepted_terminal records to tombstones before session deletion.
  addMockTerminalListener((responseId, nowMs) => {
    chatStore.markTerminalByResponseId(responseId, nowMs);
  });
  addMockLockChecker((responseId) => chatStore.isResponseProtected(responseId));
  addMockEvictListener((responseId, nowMs) => {
    chatStore.evictAcceptedTerminalByResponseId(responseId, nowMs);
  });

  // Shared middleware instance across BOTH POST mutation endpoints.
  const sharedPostRateLimiter = rateLimit({
    windowMs: 10 * 60 * 1000,
    limit: 30,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: {
      error: "Rate limit exceeded. Please wait before sending more requests.",
      code: "rate_limited",
    } satisfies ApiErrorResponse,
  });

  // Independent middleware instance for read-only GET reconciliation.
  const getResponseRateLimiter = rateLimit({
    windowMs: 10 * 60 * 1000,
    limit: 120,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: {
      error: "Too many status checks. Please wait a moment before refreshing.",
      code: "rate_limited",
    } satisfies ApiErrorResponse,
  });

  const jsonBodyParser = express.json({ limit: "256kb" });

  // ---------------------------------------------------------------------------
  // POST /api/chat (Phase 1 flow preserved)
  // ---------------------------------------------------------------------------
  router.post(
    "/chat",
    sharedPostRateLimiter,
    jsonBodyParser,
    safeJsonParserErrorHandler,
    async (req: Request, res: Response) => {
      const body = req.body as Partial<ChatRequestBody> | undefined;
      // Preserve unknown fields ignored (no API-breaking unknown-field rejection).
      const prompt = typeof body?.prompt === "string" ? body.prompt.trim() : "";

      if (!prompt) {
        res.status(400).json({
          error: "Please enter a prompt describing what you want to create.",
          code: "empty_prompt",
          dispatchInvoked: false,
          retryAllowed: true,
        } satisfies ApiErrorResponse);
        return;
      }

      if (prompt.length > MAX_PROMPT_LENGTH) {
        res.status(400).json({
          error: `Prompt must be ${MAX_PROMPT_LENGTH} characters or fewer.`,
          code: "prompt_too_long",
          dispatchInvoked: false,
          retryAllowed: true,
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
          dispatchInvoked: false,
          retryAllowed: true,
        } satisfies ApiErrorResponse);
        return;
      }

      // Omitted key preserves backward-compat server-generated UUID (explicitly unsafe
      // to retry after an ambiguous outcome because the caller never learns the key).
      let idempotencyKey: string;
      if (body?.idempotencyKey === undefined) {
        idempotencyKey = crypto.randomUUID();
      } else if (typeof body.idempotencyKey !== "string") {
        res.status(400).json({
          error: "Invalid idempotencyKey format.",
          code: "invalid_idempotency_key",
          dispatchInvoked: false,
          retryAllowed: true,
        } satisfies ApiErrorResponse);
        return;
      } else if (body.idempotencyKey.trim().length === 0) {
        res.status(400).json({
          error: "idempotencyKey must not be blank.",
          code: "invalid_idempotency_key",
          dispatchInvoked: false,
          retryAllowed: true,
        } satisfies ApiErrorResponse);
        return;
      } else if (
        body.idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LENGTH ||
        !CHAT_KEY_PRINTABLE_RE.test(body.idempotencyKey)
      ) {
        res.status(400).json({
          error: "Invalid idempotencyKey format.",
          code: "invalid_idempotency_key",
          dispatchInvoked: false,
          retryAllowed: true,
        } satisfies ApiErrorResponse);
        return;
      } else {
        idempotencyKey = body.idempotencyKey;
      }

      // Capture effective server mode ONCE before lookup and dispatch.
      const effectiveMode = env.getMode();

      if (effectiveMode === "live" && !env.isFalKeyConfigured()) {
        res.status(503).json({
          error:
            "Live generation is unavailable because FAL_KEY is not configured on the server.",
          code: "missing_api_key",
          dispatchInvoked: false,
          retryAllowed: true,
        } satisfies ApiErrorResponse);
        return;
      }

      const payloadHash = computeCanonicalChatHash({
        effectiveMode,
        normalizedPrompt: prompt,
        normalizedConversationId: conversationId ?? null,
      });

      const beginRes = chatStore.begin({
        idempotencyKey,
        effectiveMode,
        payloadHash,
      });

      if (beginRes.kind === "mode_conflict") {
        res.status(409).json({
          error: "This idempotency key was recorded under a different server mode.",
          code: "idempotency_mode_conflict",
          recordedMode: beginRes.recordedMode,
          currentMode: beginRes.currentMode,
          dispatchInvoked: false,
          retryAllowed: false,
        } satisfies ApiErrorResponse);
        return;
      }
      if (beginRes.kind === "payload_conflict") {
        res.status(409).json({
          error: "This idempotency key was already used for a different request.",
          code: "idempotency_conflict",
          dispatchInvoked: false,
          retryAllowed: false,
        } satisfies ApiErrorResponse);
        return;
      }
      if (beginRes.kind === "capacity_full") {
        res.status(503).json({
          error: "Server request-tracking capacity is full of active or retained requests.",
          code: "capacity_exceeded",
          dispatchInvoked: false,
          retryAllowed: true,
        } satisfies ApiErrorResponse);
        return;
      }
      if (beginRes.kind === "tombstone") {
        res.status(410).json({
          error: "This accepted request is no longer retained for replay.",
          code: "chat_unavailable",
          mode: beginRes.recordedMode,
          dispatchInvoked: true,
          retryAllowed: false,
        } satisfies ApiErrorResponse);
        return;
      }
      if (beginRes.kind === "uncertain") {
        const hasId = Boolean(beginRes.responseId);
        res.status(409).json({
          error: hasId
            ? "Submission outcome is uncertain. Check status before sending again."
            : "A previous attempt has an unknown outcome and cannot be checked automatically.",
          code: "chat_uncertain",
          mode: beginRes.recordedMode,
          outcome: "uncertain",
          dispatchInvoked: true,
          statusLookupAvailable: hasId,
          retryAllowed: false,
          ...(hasId ? { responseId: beginRes.responseId! } : {}),
        } satisfies ApiErrorResponse);
        return;
      }
      if (beginRes.kind === "replay") {
        res.status(202).json({
          responseId: beginRes.task.responseId,
          conversationId: beginRes.task.conversationId,
          mode: beginRes.recordedMode,
          deduplicated: true,
          replayed: true,
          serverInstanceId: env.serverInstanceId,
        } satisfies ChatAcceptedResponse);
        return;
      }
      if (beginRes.kind === "coalesced") {
        const outcome = await beginRes.promise;
        if (outcome.kind === "accepted") {
          res.status(202).json({
            responseId: outcome.task.responseId,
            conversationId: outcome.task.conversationId,
            mode: outcome.recordedMode,
            deduplicated: true,
            replayed: true,
            serverInstanceId: env.serverInstanceId,
          } satisfies ChatAcceptedResponse);
          return;
        }
        if (outcome.kind === "pre_dispatch_error") {
          res.status(outcome.httpStatus).json({
            error: outcome.message,
            code: outcome.code,
            dispatchInvoked: outcome.dispatchInvoked ?? false,
            retryAllowed: true,
          } satisfies ApiErrorResponse);
          return;
        }
        const hasId = Boolean(outcome.responseId);
        res.status(409).json({
          error: outcome.message,
          code: outcome.code,
          mode: outcome.recordedMode,
          outcome: "uncertain",
          dispatchInvoked: true,
          statusLookupAvailable: hasId,
          retryAllowed: false,
          ...(hasId ? { responseId: outcome.responseId! } : {}),
        } satisfies ApiErrorResponse);
        return;
      }

      // Acquired: execute create operation once for this key.
      if (effectiveMode === "mock") {
        const mock = createMockSession(
          prompt,
          conversationId,
          undefined,
          (rid) => store.isResponseLocked(rid) || chatStore.isResponseProtected(rid),
          (rid, nowMs) => {
            chatStore.evictAcceptedTerminalByResponseId(rid, nowMs);
          }
        );
        if (!mock) {
          const msg = "Mock session store is full of locked sessions. Please try again later.";
          // createMockSession() was invoked for this key, so dispatchInvoked is true
          // even though no session was created and retryAllowed remains true.
          beginRes.failPreDispatch(503, "capacity_exceeded", msg, true);
          res.status(503).json({
            error: msg,
            code: "capacity_exceeded",
            dispatchInvoked: true,
            retryAllowed: true,
          } satisfies ApiErrorResponse);
          return;
        }
        const task = { responseId: mock.responseId, conversationId: mock.conversationId };
        beginRes.completeAccepted(task);
        res.status(202).json({
          responseId: task.responseId,
          conversationId: task.conversationId,
          mode: effectiveMode,
          deduplicated: false,
          serverInstanceId: env.serverInstanceId,
        } satisfies ChatAcceptedResponse);
        return;
      }

      const agent = resolveAgent();
      if (!agent) {
        const msg = "Live generation is unavailable because FAL_KEY is not configured on the server.";
        beginRes.failPreDispatch(503, "missing_api_key", msg);
        res.status(503).json({
          error: msg,
          code: "missing_api_key",
          dispatchInvoked: false,
          retryAllowed: true,
        } satisfies ApiErrorResponse);
        return;
      }

      // Option A: keep SDK timeoutMs directly on responses.create() — no late-settlement path.
      try {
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

        if (
          !accepted ||
          typeof accepted.id !== "string" ||
          !accepted.id.trim() ||
          !accepted.fal ||
          typeof accepted.fal.conversation_id !== "string" ||
          !accepted.fal.conversation_id.trim()
        ) {
          const msg =
            "Submission outcome is uncertain; the server returned an incomplete acceptance response and cannot be checked automatically.";
          beginRes.markUncertain(502, msg, null);
          res.status(502).json({
            error: msg,
            code: "chat_uncertain",
            mode: effectiveMode,
            outcome: "uncertain",
            dispatchInvoked: true,
            statusLookupAvailable: false,
            retryAllowed: false,
          } satisfies ApiErrorResponse);
          return;
        }

        const task = {
          responseId: accepted.id,
          conversationId: accepted.fal.conversation_id,
        };
        beginRes.completeAccepted(task);
        res.status(202).json({
          responseId: task.responseId,
          conversationId: task.conversationId,
          mode: effectiveMode,
          deduplicated: false,
          serverInstanceId: env.serverInstanceId,
        } satisfies ChatAcceptedResponse);
      } catch (err) {
        const cls = classifyAnswerUpstreamError(err);
        const httpStatus = cls.httpStatus === 504 ? 504 : 502;
        const msg =
          httpStatus === 504
            ? "Submission timed out; the request may have started and cannot be checked automatically."
            : "Submission outcome is uncertain; the request may have started and cannot be checked automatically.";
        console.error(`[CREOVA] POST /api/chat failed (${httpStatus} chat_uncertain)`);
        beginRes.markUncertain(httpStatus, msg, null);
        res.status(httpStatus).json({
          error: msg,
          code: "chat_uncertain",
          mode: effectiveMode,
          outcome: "uncertain",
          dispatchInvoked: true,
          statusLookupAvailable: false,
          retryAllowed: false,
        } satisfies ApiErrorResponse);
      }
    }
  );

  // ---------------------------------------------------------------------------
  // POST /api/responses/:id/answer (EXACT Section 6 order 1 -> 7)
  // ---------------------------------------------------------------------------
  router.post(
    "/responses/:id/answer",
    sharedPostRateLimiter, // 1. Shared POST rate limiter
    jsonBodyParser, // 2. JSON body parser (256 KB)
    safeJsonParserErrorHandler,
    async (req: Request, res: Response) => {
      // 3. Layer A stateless validation (both mock and live modes)
      const pathRes = validateRouteResponseId(req.originalUrl, req.params.id);
      if (!pathRes.ok) {
        res.status(400).json({
          error: pathRes.message,
          code: pathRes.code,
        } satisfies ApiErrorResponse);
        return;
      }
      const responseId = pathRes.value;

      const keyRes = parseIdempotencyKeyHeader(req.rawHeaders);
      if (!keyRes.ok) {
        res.status(400).json({
          error: keyRes.message,
          code: keyRes.code,
        } satisfies ApiErrorResponse);
        return;
      }
      const idempotencyKey = keyRes.value;

      const bodyRes = validateAnswerBodyLayerA(req.body);
      if (!bodyRes.ok) {
        res.status(400).json({
          error: bodyRes.message,
          code: bodyRes.code,
        } satisfies ApiErrorResponse);
        return;
      }
      const { inputRequestId, answer } = bodyRes.value;

      // 4. Live-mode credential check (BEFORE touching any store!)
      if (!env.mockAgent && !env.isFalKeyConfigured()) {
        res.status(503).json({
          error:
            "Live generation is unavailable because FAL_KEY is not configured on the server.",
          code: "missing_api_key",
        } satisfies ApiErrorResponse);
        return;
      }

      const canonicalPayloadHash = computeCanonicalAnswerHash(answer);

      // 5. Atomic synchronous idempotency -> active lock / fallback block -> tombstone
      const acq = store.acquire({
        idempotencyKey,
        responseId,
        inputRequestId,
        canonicalPayloadHash,
        normalizedAnswer: answer,
        isLive: !env.mockAgent,
        allowMockPendingSubmissionRetry:
          options.allowMockPendingSubmissionRetry ?? true,
      });

      if (acq.kind === "duplicate_accepted") {
        res.status(200).json({
          accepted: true,
          responseId,
          mode: env.getMode(),
          deduplicated: true,
          refreshRequired: true,
        } satisfies AnswerDuplicateResponse);
        return;
      }

      if (acq.kind === "error") {
        const payload: ApiErrorResponse = {
          error: acq.message,
          code: acq.code,
          ...(acq.retryAfterSeconds !== undefined
            ? { retryAfterSeconds: acq.retryAfterSeconds }
            : {}),
          ...(acq.reconciliationRequired !== undefined
            ? { reconciliationRequired: acq.reconciliationRequired }
            : {}),
          ...(acq.refreshRequired !== undefined
            ? { refreshRequired: acq.refreshRequired }
            : {}),
          ...(acq.pendingSubmission !== undefined
            ? { pendingSubmission: acq.pendingSubmission }
            : {}),
        };
        res.status(acq.httpStatus).json(payload);
        return;
      }

      const { record, attemptEpoch, priorState } = acq;

      // 6 & 7. Dispatch (Mock Mode runs Layer B validation; Live Mode delegates to fal)
      if (env.mockAgent) {
        const outcome = answerMockSession(responseId, inputRequestId, answer);
        if (outcome.kind === "simulated_timeout") {
          store.markUncertain(record.recordKey, attemptEpoch);
          res.status(504).json({
            error:
              "Timed out waiting for confirmation. The server may still have accepted your answer — check status before retrying.",
            code: "input_uncertain",
            retryAfterSeconds: 30,
            reconciliationRequired: false,
            refreshRequired: true,
          } satisfies ApiErrorResponse);
          return;
        }

        const mockRes = outcome.result;
        if (!mockRes.ok) {
          if (
            mockRes.code === "input_not_pending" ||
            mockRes.code === "response_terminal" ||
            mockRes.code === "input_expired"
          ) {
            store.markReconciledResolved(record.recordKey, attemptEpoch, mockRes.code);
            res.status(mockRes.httpStatus).json({
              error: mockRes.message,
              code: mockRes.code,
              refreshRequired: true,
              lockRetained: false,
            } satisfies ApiErrorResponse);
            return;
          }
          const { lockRetained } = store.handleDefiniteRejection(
            record.recordKey,
            attemptEpoch,
            priorState
          );
          res.status(mockRes.httpStatus).json({
            error: mockRes.message,
            code: mockRes.code,
            lockRetained,
          } satisfies ApiErrorResponse);
          return;
        }

        const snap = mockRes.snapshot;
        if (snap.pendingSubmission) {
          const ps = store.markPendingSubmission(
            record.recordKey,
            attemptEpoch,
            snap.pendingSubmission.inputRequestId
          );
          if (ps.capacityExceeded) {
            res.status(503).json({
              error:
                "Server target-block capacity is full. The submission remains protected in pending_submission state.",
              code: "capacity_exceeded",
              refreshRequired: true,
              pendingSubmission: true,
            } satisfies ApiErrorResponse);
            return;
          }
          res.status(202).json({
            accepted: false,
            responseId,
            conversationId: snap.conversationId,
            snapshot: snap,
            mode: "mock",
            deduplicated: false,
            refreshRequired: true,
            pendingSubmission: true,
          } satisfies AnswerPendingSubmissionResponse);
          return;
        }

        store.markAccepted(record.recordKey, attemptEpoch);
        res.status(202).json({
          responseId,
          conversationId: snap.conversationId,
          snapshot: snap,
          mode: "mock",
          deduplicated: false,
          refreshRequired: false,
        } satisfies AnswerAcceptedResponse);
        return;
      }

      // Live mode — never run Layer B checks against cached snapshots!
      // Closing client req/res MUST NOT abort the upstream responses.answer() call.
      const agent = resolveAgent();
      if (!agent) {
        store.handleDefiniteRejection(record.recordKey, attemptEpoch, priorState);
        res.status(503).json({
          error:
            "Live generation is unavailable because FAL_KEY is not configured on the server.",
          code: "missing_api_key",
        } satisfies ApiErrorResponse);
        return;
      }

      let upstreamSettled = false;
      const upstreamPromise = agent.responses.answer(
        responseId,
        {
          input_request_id: inputRequestId,
          answer,
        },
        {
          idempotencyKey,
          timeoutMs: answerTimeoutMs,
        }
      );

      // Guard late settlement after local timeout using attemptEpoch.
      upstreamPromise.then(
        (lateView) => {
          if (upstreamSettled) return;
          const lateSnap = toResponseSnapshot(lateView, false);
          if (lateSnap.pendingSubmission) {
            store.markPendingSubmission(
              record.recordKey,
              attemptEpoch,
              lateSnap.pendingSubmission.inputRequestId
            );
          } else {
            store.markAccepted(record.recordKey, attemptEpoch);
          }
        },
        (lateErr) => {
          if (upstreamSettled) return;
          const cls = classifyAnswerUpstreamError(lateErr);
          if (cls.outcome === "authoritative_resolved" && cls.resolvedCode) {
            store.markReconciledResolved(
              record.recordKey,
              attemptEpoch,
              cls.resolvedCode
            );
          } else if (cls.outcome === "uncertain") {
            store.markUncertain(record.recordKey, attemptEpoch);
          } else {
            store.handleDefiniteRejection(record.recordKey, attemptEpoch, priorState);
          }
        }
      );

      try {
        const view = await withTimeout(
          upstreamPromise,
          answerTimeoutMs,
          "Agent answer request"
        );
        upstreamSettled = true;
        const snap = toResponseSnapshot(view, false);

        if (snap.pendingSubmission) {
          const ps = store.markPendingSubmission(
            record.recordKey,
            attemptEpoch,
            snap.pendingSubmission.inputRequestId
          );
          if (ps.capacityExceeded) {
            if (!res.writableEnded && !res.destroyed) {
              res.status(503).json({
                error:
                  "Server target-block capacity is full. The submission remains protected in pending_submission state.",
                code: "capacity_exceeded",
                refreshRequired: true,
                pendingSubmission: true,
              } satisfies ApiErrorResponse);
            }
            return;
          }
          if (!res.writableEnded && !res.destroyed) {
            res.status(202).json({
              accepted: false,
              responseId,
              conversationId: snap.conversationId,
              snapshot: snap,
              mode: "live",
              deduplicated: false,
              refreshRequired: true,
              pendingSubmission: true,
            } satisfies AnswerPendingSubmissionResponse);
          }
          return;
        }

        store.markAccepted(record.recordKey, attemptEpoch);
        if (!res.writableEnded && !res.destroyed) {
          res.status(202).json({
            responseId,
            conversationId: snap.conversationId,
            snapshot: snap,
            mode: "live",
            deduplicated: false,
            refreshRequired: false,
          } satisfies AnswerAcceptedResponse);
        }
      } catch (err) {
        const cls = classifyAnswerUpstreamError(err);
        if (cls.outcome !== "uncertain") {
          upstreamSettled = true;
        }

        console.error(
          `[CREOVA] POST /api/responses/${responseId}/answer failed (${cls.httpStatus} ${cls.code})`
        );

        if (cls.outcome === "authoritative_resolved" && cls.resolvedCode) {
          store.markReconciledResolved(
            record.recordKey,
            attemptEpoch,
            cls.resolvedCode
          );
          if (!res.writableEnded && !res.destroyed) {
            res.status(cls.httpStatus).json({
              error: cls.message,
              code: cls.code,
              refreshRequired: true,
              lockRetained: false,
            } satisfies ApiErrorResponse);
          }
          return;
        }

        if (cls.outcome === "uncertain") {
          store.markUncertain(record.recordKey, attemptEpoch);
          if (!res.writableEnded && !res.destroyed) {
            res.status(cls.httpStatus).json({
              error: cls.message,
              code: "input_uncertain",
              retryAfterSeconds: 30,
              reconciliationRequired: false,
              refreshRequired: true,
            } satisfies ApiErrorResponse);
          }
          return;
        }

        const { lockRetained } = store.handleDefiniteRejection(
          record.recordKey,
          attemptEpoch,
          priorState
        );
        if (!res.writableEnded && !res.destroyed) {
          res.status(cls.httpStatus).json({
            error: cls.message,
            code: cls.code,
            lockRetained,
          } satisfies ApiErrorResponse);
        }
      }
    }
  );

  // ---------------------------------------------------------------------------
  // GET /api/responses/:id (Read-only reconciliation, EXACT Section 6 order 1 -> 5)
  // ---------------------------------------------------------------------------
  router.get(
    "/responses/:id",
    getResponseRateLimiter, // 1. Independent GET rate limiter
    async (req: Request, res: Response) => {
      // 2. Decoded + raw :id validation
      const pathRes = validateRouteResponseId(req.originalUrl, req.params.id);
      if (!pathRes.ok) {
        res.status(400).json({
          error: pathRes.message,
          code: pathRes.code,
        } satisfies ApiErrorResponse);
        return;
      }
      const responseId = pathRes.value;

      // 3. Live-mode credential check
      if (!env.mockAgent && !env.isFalKeyConfigured()) {
        res.status(503).json({
          error:
            "Live retrieval is unavailable because FAL_KEY is not configured on the server.",
          code: "missing_api_key",
        } satisfies ApiErrorResponse);
        return;
      }

      // Capture reconcileStartedAt BEFORE invoking retrieve() / mock lookup.
      const reconcileStartedAt = Date.now();
      res.setHeader("Cache-Control", "no-store");

      if (env.mockAgent) {
        const snap = retrieveMockSnapshot(responseId);
        if (!snap) {
          res.status(404).json({
            error: "Mock response session not found.",
            code: "not_found",
          } satisfies ApiErrorResponse);
          return;
        }
        if (snap.terminal) {
          chatStore.markTerminalByResponseId(responseId);
        }
        const recRes = store.applyReconciliation(responseId, snap, reconcileStartedAt);
        if (recRes.capacityExceeded) {
          res.status(503).json({
            error:
              "Server target-block capacity is full. The pending submission remains protected.",
            code: "capacity_exceeded",
            refreshRequired: true,
            pendingSubmission: true,
          } satisfies ApiErrorResponse);
          return;
        }
        res.status(200).json({
          responseId: snap.id,
          conversationId: snap.conversationId,
          snapshot: snap,
          mode: "mock",
        } satisfies RetrieveResponse);
        return;
      }

      const agent = resolveAgent();
      if (!agent) {
        res.status(503).json({
          error:
            "Live retrieval is unavailable because FAL_KEY is not configured on the server.",
          code: "missing_api_key",
        } satisfies ApiErrorResponse);
        return;
      }

      const ac = new AbortController();
      try {
        const view = await withTimeout(
          agent.responses.retrieve(responseId, {
            signal: ac.signal,
            timeoutMs: retrieveTimeoutMs,
          }),
          retrieveTimeoutMs,
          "Agent retrieve request"
        );
        const snap = toResponseSnapshot(view, false);
        if (snap.terminal) {
          chatStore.markTerminalByResponseId(responseId);
        }
        const recRes = store.applyReconciliation(responseId, snap, reconcileStartedAt);
        if (recRes.capacityExceeded) {
          res.status(503).json({
            error:
              "Server target-block capacity is full. The pending submission remains protected.",
            code: "capacity_exceeded",
            refreshRequired: true,
            pendingSubmission: true,
          } satisfies ApiErrorResponse);
          return;
        }
        res.status(200).json({
          responseId: snap.id,
          conversationId: snap.conversationId,
          snapshot: snap,
          mode: "live",
        } satisfies RetrieveResponse);
      } catch (err) {
        ac.abort();
        // Failed GET must NEVER update reconcile timestamps or release/resolve locks.
        const cls = classifyAnswerUpstreamError(err);
        if (cls.httpStatus === 404) {
          res.status(404).json({
            error: "The requested agent response was not found.",
            code: "not_found",
          } satisfies ApiErrorResponse);
          return;
        }
        if (cls.httpStatus === 504) {
          res.status(504).json({
            error: "Timed out retrieving the response status. Please try again.",
            code: "retrieve_timeout",
          } satisfies ApiErrorResponse);
          return;
        }
        const norm = normalizeAgentError(err);
        res.status(norm.status).json({
          error: norm.message,
          code: norm.code,
        } satisfies ApiErrorResponse);
      }
    }
  );

  // ---------------------------------------------------------------------------
  // GET /api/responses/:id/stream (SSE snapshot stream)
  // ---------------------------------------------------------------------------
  router.get("/responses/:id/stream", async (req: Request, res: Response) => {
    const pathRes = validateRouteResponseId(req.originalUrl, req.params.id);
    if (!pathRes.ok) {
      res.status(400).json({
        error: pathRes.message,
        code: pathRes.code,
      } satisfies ApiErrorResponse);
      return;
    }
    const responseId = pathRes.value;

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

        const agent = resolveAgent();
        if (!agent) {
          throw new SseStreamError(
            "missing_api_key",
            "Live streaming is unavailable because FAL_KEY is not configured on the server."
          );
        }

        for await (const view of agent.responses.stream(responseId, {
          signal,
          timeoutMs: STREAM_TIMEOUT_MS,
          maxReconnects: 3,
          reconnectDelayMs: 750,
        })) {
          const snap = toResponseSnapshot(view, false);
          if (snap.terminal) {
            chatStore.markTerminalByResponseId(responseId);
          }
          yield snap;
        }
      },
      { errorLogLabel: responseId }
    );
  });

  return router;
}

export const chatRouter = createChatRouter();
