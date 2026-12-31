import express, { Router, type NextFunction, type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import {
  EDIT_MODEL_ID,
  type ApiErrorResponse,
  type EditAcceptedResponse,
  type EditJobSnapshot,
  type EditRetrieveResponse,
} from "../../shared/types.js";
import {
  buildGptImage2EditRequest,
  computeCanonicalEditHash,
  EDIT_MOCK_TICK_DELAY_MS,
  editJobStore,
  resolveMockEditSource,
  scheduleMockEditLifecycle,
  validateEditRequestBody,
  validateRouteEditId,
  type EditJobStore,
  type EditQueueAdapter,
} from "../editService.js";
import { env } from "../env.js";
import { parseIdempotencyKeyHeader } from "../validation.js";

const HEARTBEAT_INTERVAL_MS = 15_000;

function safeEditJsonErrorHandler(
  err: unknown,
  _req: Request,
  res: Response,
  next: NextFunction
): void {
  if (typeof err === "object" && err !== null) {
    const e = err as { type?: unknown; status?: unknown };
    if (e.type === "entity.too.large" || e.status === 413) {
      res.status(413).json({
        error: "Edit request body exceeds the 64 KB limit.",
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

async function runEditSseStream(
  res: Response,
  streamFactory: (signal: AbortSignal) => AsyncIterable<EditJobSnapshot>
): Promise<void> {
  if (res.destroyed || res.writableEnded) return;

  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();

  const abortController = new AbortController();
  let closedByServer = false;
  let clientAborted = false;
  let cleanedUp = false;

  const canWrite = () => !closedByServer && !res.writableEnded && !res.destroyed;
  const writeEvent = (event: string, data: unknown) => {
    if (!canWrite()) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  // Client disconnect only aborts local observation — never claims upstream cancellation.
  const onClose = () => {
    if (!closedByServer && !res.writableEnded) {
      clientAborted = true;
      abortController.abort();
    }
  };
  res.once("close", onClose);

  const heartbeat = setInterval(() => {
    if (canWrite()) res.write(": keepalive\n\n");
  }, HEARTBEAT_INTERVAL_MS);

  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    clearInterval(heartbeat);
    res.off("close", onClose);
  };

  const finishNormally = () => {
    closedByServer = true;
    if (!res.writableEnded && !res.destroyed) res.end();
  };

  try {
    let lastSnap: EditJobSnapshot | null = null;
    for await (const snap of streamFactory(abortController.signal)) {
      if (clientAborted || !canWrite()) break;
      lastSnap = snap;
      writeEvent("snapshot", snap);
      if (snap.terminal) {
        writeEvent("done", {
          editId: snap.id,
          status: snap.status,
          phase: snap.phase,
          terminal: true,
        });
        finishNormally();
        return;
      }
    }
    if (!clientAborted && lastSnap && canWrite()) {
      writeEvent("done", {
        editId: lastSnap.id,
        status: lastSnap.status,
        phase: lastSnap.phase,
        terminal: lastSnap.terminal,
      });
      finishNormally();
    }
  } catch {
    if (!clientAborted && canWrite()) {
      writeEvent("error_event", {
        code: "stream_error",
        message: "Edit progress stream ended unexpectedly. Check status to refresh.",
      });
      finishNormally();
    }
  } finally {
    cleanup();
  }
}

export interface EditRouterOptions {
  store?: EditJobStore;
  mockTickDelayMs?: number;
  editRateLimitMax?: number;
  /** Optional stubbed adapter used strictly in tests — real SDK queue.submit() is never wired here. */
  mockDispatchOverride?: EditQueueAdapter;
  queueWaitBoundMs?: number;
}

/**
 * Dedicated Feature 3 edit router.
 * - Uses an INDEPENDENT POST rate limiter (10 req / 10 min / IP) — never shares chat/answer bucket.
 * - Live Mode editing is permanently DISABLED in this implementation (503 live_edit_disabled).
 * - Never calls agent.responses.retrieve() or real SDK queue.submit().
 */
export function createEditRouter(options: EditRouterOptions = {}): Router {
  const router = Router();
  const store = options.store ?? editJobStore;
  const tickDelayMs = options.mockTickDelayMs ?? EDIT_MOCK_TICK_DELAY_MS;
  const limitMax = options.editRateLimitMax ?? 10;

  // Separate edit POST bucket: 10 requests per 10 minutes per IP.
  const editPostRateLimiter = rateLimit({
    windowMs: 10 * 60 * 1000,
    limit: limitMax,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: {
      error: "Edit rate limit exceeded. Please wait before submitting more edits.",
      code: "rate_limited",
    } satisfies ApiErrorResponse,
  });

  const editGetRateLimiter = rateLimit({
    windowMs: 10 * 60 * 1000,
    limit: 120,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: {
      error: "Too many edit status checks. Please wait before refreshing.",
      code: "rate_limited",
    } satisfies ApiErrorResponse,
  });

  const jsonBodyParser = express.json({ limit: "64kb" });

  // ---------------------------------------------------------------------------
  // POST /api/edits (Live Mode disabled; deterministic Mock Mode enabled)
  // ---------------------------------------------------------------------------
  router.post(
    "/edits",
    editPostRateLimiter,
    jsonBodyParser,
    safeEditJsonErrorHandler,
    async (req: Request, res: Response) => {
      // Live Mode editing remains strictly disabled in this slice.
      if (!env.mockAgent) {
        res.status(503).json({
          error:
            "Live Mode image editing is disabled in this version. Use MOCK_AGENT=true to exercise the edit flow without consuming credits.",
          code: "live_edit_disabled",
        } satisfies ApiErrorResponse);
        return;
      }

      const keyRes = parseIdempotencyKeyHeader(req.rawHeaders);
      if (!keyRes.ok) {
        res.status(400).json({
          error: keyRes.message,
          code: keyRes.code,
        } satisfies ApiErrorResponse);
        return;
      }
      const idempotencyKey = keyRes.value;

      const bodyRes = validateEditRequestBody(req.body);
      if (!bodyRes.ok) {
        res.status(bodyRes.status).json({
          error: bodyRes.message,
          code: bodyRes.code,
        } satisfies ApiErrorResponse);
        return;
      }
      const parsedReq = bodyRes.value;

      // Authoritative server-side source resolution (Mock sessions / Mock edit jobs only).
      const sourceRes = resolveMockEditSource({
        request: parsedReq,
        editStore: store,
        queueWaitBoundMs: options.queueWaitBoundMs,
      });
      if (!sourceRes.ok) {
        res.status(sourceRes.status).json({
          error: sourceRes.message,
          code: sourceRes.code,
        } satisfies ApiErrorResponse);
        return;
      }

      const payloadHash = computeCanonicalEditHash(parsedReq);
      const reserved = store.checkAndReserve({
        idempotencyKey,
        payloadHash,
        conversationId: parsedReq.conversationId,
        source: parsedReq.source,
      });

      if (reserved.kind === "conflict") {
        res.status(409).json({
          error: "This Idempotency-Key was already used for a different edit request.",
          code: "idempotency_conflict",
        } satisfies ApiErrorResponse);
        return;
      }
      if (reserved.kind === "unavailable") {
        res.status(410).json({
          error:
            "The edit job for this Idempotency-Key is no longer available within its retention window.",
          code: "edit_unavailable",
        } satisfies ApiErrorResponse);
        return;
      }
      if (reserved.kind === "duplicate") {
        res.status(200).json({
          editId: reserved.editId,
          conversationId: reserved.conversationId,
          source: reserved.source,
          model: EDIT_MODEL_ID,
          mode: "mock",
          deduplicated: true,
        } satisfies EditAcceptedResponse);
        return;
      }
      if (reserved.kind === "uncertain") {
        res.status(409).json({
          error:
            "A previous edit submission with this Idempotency-Key had an ambiguous outcome. Check status before starting a new edit.",
          code: "edit_uncertain",
          ...(reserved.editId ? { editId: reserved.editId } : {}),
        } as ApiErrorResponse & { editId?: string });
        return;
      }
      if (reserved.kind === "in_flight") {
        res.status(409).json({
          error: "An edit request with this Idempotency-Key is already in progress.",
          code: "edit_in_flight",
          ...(reserved.editId ? { editId: reserved.editId } : {}),
        } as ApiErrorResponse & { editId?: string });
        return;
      }
      if (reserved.kind === "capacity_full") {
        res.status(503).json({
          error: "Edit job capacity is full because active or uncertain jobs cannot be evicted.",
          code: "edit_capacity_full",
        } satisfies ApiErrorResponse);
        return;
      }

      const { editId } = reserved;
      const sdkPayload = buildGptImage2EditRequest({
        sourceUrl: sourceRes.value.sourceUrl,
        prompt: parsedReq.prompt,
      });

      // Deterministic mock failure hooks (never log signed URLs or secrets).
      const lowerPrompt = parsedReq.prompt.toLowerCase();
      if (lowerPrompt.includes("[edit-pre-fail]")) {
        store.releaseReservation(idempotencyKey, editId);
        res.status(502).json({
          error: "Mock edit rejected before dispatch; capacity and key were released.",
          code: "mock_pre_dispatch_failed",
        } satisfies ApiErrorResponse);
        return;
      }
      if (lowerPrompt.includes("[edit-ambiguous]")) {
        store.markUncertain(
          idempotencyKey,
          editId,
          "Submission outcome was ambiguous after dispatch may have begun. Do not blindly retry with the same key."
        );
        res.status(504).json({
          error:
            "Submission outcome was ambiguous after dispatch may have begun. The record is retained to prevent blind resubmission.",
          code: "edit_uncertain",
        } satisfies ApiErrorResponse);
        return;
      }

      if (options.mockDispatchOverride) {
        try {
          await options.mockDispatchOverride.submitEdit(sdkPayload);
        } catch (err) {
          const isAmbiguous =
            typeof err === "object" &&
            err !== null &&
            "ambiguous" in err &&
            Boolean((err as { ambiguous?: unknown }).ambiguous);
          if (isAmbiguous) {
            store.markUncertain(
              idempotencyKey,
              editId,
              "Submission outcome was ambiguous after dispatch may have begun. Do not blindly retry with the same key."
            );
            res.status(504).json({
              error:
                "Submission outcome was ambiguous after dispatch may have begun. The record is retained to prevent blind resubmission.",
              code: "edit_uncertain",
            } satisfies ApiErrorResponse);
            return;
          }
          store.releaseReservation(idempotencyKey, editId);
          res.status(502).json({
            error: "Edit failed before dispatch; capacity and key were released.",
            code: "edit_pre_dispatch_failed",
          } satisfies ApiErrorResponse);
          return;
        }
      }

      store.markAccepted(idempotencyKey);
      if (options.mockDispatchOverride?.completeMockJob) {
        options.mockDispatchOverride.completeMockJob(
          editId,
          sdkPayload,
          parsedReq.source.responseId
        );
      } else {
        scheduleMockEditLifecycle({
          store,
          editId,
          prompt: parsedReq.prompt,
          sourceResponseId: parsedReq.source.responseId,
          tickDelayMs,
        });
      }

      res.status(202).json({
        editId,
        conversationId: parsedReq.conversationId,
        source: parsedReq.source,
        model: EDIT_MODEL_ID,
        mode: "mock",
        deduplicated: false,
      } satisfies EditAcceptedResponse);
    }
  );

  // ---------------------------------------------------------------------------
  // GET /api/edits/:editId (never calls agent.responses.retrieve())
  // ---------------------------------------------------------------------------
  router.get("/edits/:editId", editGetRateLimiter, (req: Request, res: Response) => {
    const idRes = validateRouteEditId(req.originalUrl, req.params.editId);
    if (!idRes.ok) {
      res.status(idRes.status).json({
        error: idRes.message,
        code: idRes.code,
      } satisfies ApiErrorResponse);
      return;
    }
    if (!env.mockAgent) {
      res.status(503).json({
        error: "Live Mode image editing is disabled in this version.",
        code: "live_edit_disabled",
      } satisfies ApiErrorResponse);
      return;
    }
    const now = Date.now();
    const snap = store.getSnapshot(idRes.value, now);
    if (!snap) {
      if (store.isTombstoned(idRes.value, now)) {
        res.status(410).json({
          error: "This edit job has been evicted and is no longer available within its retention window.",
          code: "edit_unavailable",
        } satisfies ApiErrorResponse);
        return;
      }
      res.status(404).json({
        error: "Edit job was not found (it may have expired or been cleared on server restart).",
        code: "edit_not_found",
      } satisfies ApiErrorResponse);
      return;
    }
    res.json({
      editId: snap.id,
      conversationId: snap.conversationId,
      snapshot: snap,
      mode: "mock",
    } satisfies EditRetrieveResponse);
  });

  // ---------------------------------------------------------------------------
  // GET /api/edits/:editId/stream (local observation only)
  // ---------------------------------------------------------------------------
  router.get("/edits/:editId/stream", async (req: Request, res: Response) => {
    const idRes = validateRouteEditId(req.originalUrl, req.params.editId);
    if (!idRes.ok) {
      res.status(idRes.status).json({
        error: idRes.message,
        code: idRes.code,
      } satisfies ApiErrorResponse);
      return;
    }
    if (!env.mockAgent) {
      res.status(503).json({
        error: "Live Mode image editing is disabled in this version.",
        code: "live_edit_disabled",
      } satisfies ApiErrorResponse);
      return;
    }
    const existing = store.getSnapshot(idRes.value);
    if (!existing) {
      res.status(404).json({
        error: "Edit job was not found.",
        code: "edit_not_found",
      } satisfies ApiErrorResponse);
      return;
    }
    await runEditSseStream(res, (signal) => store.streamSnapshots(idRes.value, signal));
  });

  return router;
}

export const editRouter = createEditRouter();
