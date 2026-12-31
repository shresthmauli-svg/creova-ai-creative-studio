import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { AgentProtocolError, AgentRequestError, ApiError } from "@fal-ai/client";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Helper: raw HTTP request (allows duplicate headers, raw %0A/%2F URLs, exact payloads)
function rawRequest({ port, method, path: reqPath, headers = {}, rawHeaders, body }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: "127.0.0.1", port, method, path: reqPath, headers: rawHeaders ?? headers },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on("error", reject);
    if (body !== undefined) {
      req.write(typeof body === "string" ? body : JSON.stringify(body));
    }
    req.end();
  });
}

async function startTestApp(routerOptions) {
  const { createApp } = await import("../dist-server/server/index.js");
  const app = createApp(routerOptions);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  return { server, port: server.address().port };
}

function makeSnap(overrides = {}) {
  return {
    id: "resp_1",
    conversationId: "conv_1",
    status: "in_progress",
    phase: "waiting_for_input",
    sequenceNumber: 2,
    outputText: "",
    artifacts: [],
    operations: [],
    pendingInputs: [
      {
        id: "inp_A",
        kind: "clarification",
        status: "pending",
        prompt: "Pick one",
        questions: [
          {
            id: "q1",
            text: "Style?",
            multiple: false,
            allowText: true,
            options: [{ id: "o1", label: "Opt 1" }],
          },
        ],
      },
    ],
    pendingSubmission: null,
    error: null,
    isMock: true,
    terminal: false,
    waitingForInput: true,
    ...overrides,
  };
}

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`PASS [${passed}]: ${name}`);
}

// Import compiled server modules once
const {
  validateOpaqueId,
  validateRouteResponseId,
  parseIdempotencyKeyHeader,
  validateAnswerBodyLayerA,
  computeCanonicalAnswerHash,
} = await import("../dist-server/server/validation.js");

const {
  classifyAnswerUpstreamError,
  extractUpstreamStatus,
  sanitizeErrorCode,
  sanitizeErrorMessage,
  sanitizeDisplayLabel,
} = await import("../dist-server/server/errors.js");

const { toResponseSnapshot } = await import("../dist-server/server/snapshot.js");

const {
  AnswerStateStore,
  MAX_ACTIVE_LOCKS,
  MAX_FALLBACK_BLOCKS,
} = await import("../dist-server/server/answerStore.js");

const {
  configureMockAgent,
  resetMockState,
  createPausedMockSessionForTest,
  createMockSession,
  getMockSession,
  getMockSessionCount,
  answerMockSession,
  streamMockSnapshots,
} = await import("../dist-server/server/mockAgent.js");

const { env } = await import("../dist-server/server/env.js");
const {
  buildGptImage2EditRequest,
  computeCanonicalEditHash,
  EDIT_JOB_RETENTION_MS,
  EDIT_QUEUE_WAIT_BOUND_MS,
  EditJobStore,
  isEditJobId,
  resolveSourceImageFromSnapshot,
  validateEditImageUrl,
  validateEditRequestBody,
  validateEditResult,
  validateRouteEditId,
  validateSourceUrlExpiry,
} = await import("../dist-server/server/editService.js");
const { createApp } = await import("../dist-server/server/index.js");
const { EDIT_MODEL_ID } = await import("../dist-server/shared/types.js");
const {
  CHAT_EARLY_TERMINAL_TTL_MS,
  CHAT_MAX_ENTRIES,
  CHAT_TERMINAL_RETENTION_MS,
  ChatIdempotencyStore,
  computeCanonicalChatHash,
} = await import("../dist-server/server/idempotency.js");

let f1Passed = 0;
let f3Passed = 0;
let f4Passed = 0;
async function testF3(name, fn) {
  await fn();
  passed += 1;
  f3Passed += 1;
  console.log(`PASS [${passed}]: ${name}`);
}
async function testF4(name, fn) {
  await fn();
  passed += 1;
  f4Passed += 1;
  console.log(`PASS [${passed}]: ${name}`);
}

console.log("=== Combined Feature 1 + Feature 3 + Feature 4 Backend Verification Suite ===\n");

// -----------------------------------------------------------------------------
// 1. Layer A Validation Tests
// -----------------------------------------------------------------------------
await test("Layer A: opaque IDs un-normalized & reject bad chars/encoded/%0A/%2F", async () => {
  assert.equal(validateOpaqueId("resp_abc-123", "id").ok, true);
  // Combining mark preserved without NFC normalization
  const nfd = "e\u0301";
  const resNfd = validateOpaqueId(nfd, "id");
  assert.equal(resNfd.ok, true);
  assert.equal(resNfd.value, nfd);
  assert.equal(validateOpaqueId("", "id").ok, false);
  assert.equal(validateOpaqueId("a".repeat(129), "id").ok, false);
  assert.equal(validateOpaqueId("a/b", "id").ok, false);
  assert.equal(validateOpaqueId("a\\b", "id").ok, false);
  assert.equal(validateOpaqueId("a\nb", "id").ok, false);
  assert.equal(validateOpaqueId("..", "id").ok, false);
  assert.equal(validateRouteResponseId("/api/responses/foo%2Fbar/answer", "foo/bar").ok, false);
  assert.equal(validateRouteResponseId("/api/responses/foo%0Abar/answer", "foo\nbar").ok, false);
  assert.equal(validateRouteResponseId("/api/responses/foo%5Cbar/answer", "foo\\bar").ok, false);
  assert.equal(validateRouteResponseId("/api/responses/resp_ok/answer", "resp_ok").ok, true);
});

await test("Layer A: Idempotency-Key rawHeaders rules", async () => {
  assert.equal(parseIdempotencyKeyHeader([]).ok, false);
  assert.equal(
    parseIdempotencyKeyHeader(["Idempotency-Key", "k1", "idempotency-key", "k2"]).ok,
    false
  );
  assert.equal(parseIdempotencyKeyHeader(["Idempotency-Key", "a,b"]).ok, false);
  assert.equal(parseIdempotencyKeyHeader(["Idempotency-Key", " a"]).ok, false);
  assert.equal(parseIdempotencyKeyHeader(["Idempotency-Key", "a "]).ok, false);
  assert.equal(parseIdempotencyKeyHeader(["Idempotency-Key", ""]).ok, false);
  assert.equal(parseIdempotencyKeyHeader(["Idempotency-Key", "a".repeat(129)]).ok, false);
  assert.equal(parseIdempotencyKeyHeader(["Idempotency-Key", "caf\u00e9"]).ok, false);
  const ok = parseIdempotencyKeyHeader(["idempotency-key", "Key_123-abc.!"]);
  assert.equal(ok.ok, true);
  assert.equal(ok.value, "Key_123-abc.!");
});

await test("Layer A: strict snake_case allowlist, NFC text, combined option+text, dup/limits", async () => {
  // Unknown / camelCase rejected
  assert.equal(
    validateAnswerBodyLayerA({ inputRequestId: "i1", answer: { kind: "approval", decision: "approve" } }).ok,
    false
  );
  assert.equal(
    validateAnswerBodyLayerA({
      input_request_id: "i1",
      extra: true,
      answer: { kind: "approval", decision: "approve" },
    }).ok,
    false
  );

  // Combined option + text allowed; NFC normalized
  const combined = validateAnswerBodyLayerA({
    input_request_id: "i1",
    answer: {
      kind: "answers",
      answers: [
        {
          question_id: "q1",
          selected_option_ids: ["o1", "o2"],
          text: "  cafe\u0301  ",
        },
      ],
    },
  });
  assert.equal(combined.ok, true);
  assert.equal(combined.value.answer.answers[0].text, "caf\u00e9");

  // Whitespace-only text with no options rejected
  assert.equal(
    validateAnswerBodyLayerA({
      input_request_id: "i1",
      answer: {
        kind: "answers",
        answers: [{ question_id: "q1", selected_option_ids: [], text: "   " }],
      },
    }).ok,
    false
  );

  // Duplicate question_id & duplicate option IDs rejected
  assert.equal(
    validateAnswerBodyLayerA({
      input_request_id: "i1",
      answer: {
        kind: "answers",
        answers: [
          { question_id: "q1", selected_option_ids: ["o1"] },
          { question_id: "q1", selected_option_ids: ["o2"] },
        ],
      },
    }).ok,
    false
  );
  assert.equal(
    validateAnswerBodyLayerA({
      input_request_id: "i1",
      answer: {
        kind: "answers",
        answers: [{ question_id: "q1", selected_option_ids: ["o1", "o1"] }],
      },
    }).ok,
    false
  );

  // >20 answers / >20 options / >1000 UTF-16 text rejected
  assert.equal(
    validateAnswerBodyLayerA({
      input_request_id: "i1",
      answer: {
        kind: "answers",
        answers: Array.from({ length: 21 }, (_, i) => ({
          question_id: `q${i}`,
          selected_option_ids: ["o1"],
        })),
      },
    }).ok,
    false
  );
  assert.equal(
    validateAnswerBodyLayerA({
      input_request_id: "i1",
      answer: {
        kind: "answers",
        answers: [
          {
            question_id: "q1",
            selected_option_ids: Array.from({ length: 21 }, (_, i) => `o${i}`),
          },
        ],
      },
    }).ok,
    false
  );
  assert.equal(
    validateAnswerBodyLayerA({
      input_request_id: "i1",
      answer: {
        kind: "answers",
        answers: [
          { question_id: "q1", selected_option_ids: [], text: "a".repeat(1001) },
        ],
      },
    }).ok,
    false
  );

  // Option order CHANGES canonical hash
  const h1 = computeCanonicalAnswerHash({
    kind: "answers",
    answers: [{ question_id: "q1", selected_option_ids: ["a", "b"] }],
  });
  const h2 = computeCanonicalAnswerHash({
    kind: "answers",
    answers: [{ question_id: "q1", selected_option_ids: ["b", "a"] }],
  });
  assert.notEqual(h1, h2);
});

// -----------------------------------------------------------------------------
// 2. Upstream Error Classification & Snapshot Sanitization
// -----------------------------------------------------------------------------
await test("Errors: double-wrapped AgentRequestError, 408/410/413/503/409, ProtocolError", async () => {
  const api408 = new ApiError({ message: "timeout", status: 408, body: null, requestId: "req_408" });
  const inner408 = new AgentRequestError(api408, { responseId: "r1" });
  const outer408 = new AgentRequestError(inner408, { responseId: "r1" });
  assert.equal(extractUpstreamStatus(outer408), 408);
  const c408 = classifyAnswerUpstreamError(outer408);
  assert.equal(c408.httpStatus, 504);
  assert.equal(c408.code, "input_uncertain");
  assert.equal(c408.outcome, "uncertain");

  // 410 -> definite HTTP 410 (never fabricates input_expired)
  const c410 = classifyAnswerUpstreamError(
    new AgentRequestError(new ApiError({ message: "gone", status: 410, body: null, requestId: "req_410" }))
  );
  assert.equal(c410.httpStatus, 410);
  assert.equal(c410.code, "gone");
  assert.equal(c410.outcome, "definite");

  // 413 -> definite HTTP 413 payload_too_large
  const c413 = classifyAnswerUpstreamError(
    new AgentRequestError(new ApiError({ message: "big", status: 413, body: null, requestId: "req_413" }))
  );
  assert.equal(c413.httpStatus, 413);
  assert.equal(c413.code, "payload_too_large");
  assert.equal(c413.outcome, "definite");

  // Upstream 503 -> 502 input_uncertain
  const c503 = classifyAnswerUpstreamError(
    new AgentRequestError(new ApiError({ message: "down", status: 503, body: null, requestId: "req_503" }))
  );
  assert.equal(c503.httpStatus, 502);
  assert.equal(c503.code, "input_uncertain");
  assert.equal(c503.outcome, "uncertain");

  // AgentProtocolError -> 502 input_uncertain
  const cProto = classifyAnswerUpstreamError(new AgentProtocolError("bad json"));
  assert.equal(cProto.httpStatus, 502);
  assert.equal(cProto.code, "input_uncertain");
  assert.equal(cProto.outcome, "uncertain");

  // Arbitrary 409 does NOT fabricate input_not_pending/input_expired
  const c409 = classifyAnswerUpstreamError(
    new AgentRequestError(new ApiError({ message: "conflict", status: 409, body: null, requestId: "req_409" }))
  );
  assert.equal(c409.httpStatus, 409);
  assert.equal(c409.outcome, "definite");
  assert.equal(c409.resolvedCode, undefined);

  // Structured 409 with explicit input_expired -> authoritative_resolved
  const api409 = new ApiError({
    message: "expired",
    status: 409,
    body: { error: { code: "input_expired" } },
    requestId: "req_1",
  });
  const c409Exp = classifyAnswerUpstreamError(
    new AgentRequestError(api409, { responseId: "r1" })
  );
  assert.equal(c409Exp.outcome, "authoritative_resolved");
  assert.equal(c409Exp.resolvedCode, "input_expired");

  // Sanitization strips URLs / Bearer / Authorization headers
  assert.equal(sanitizeErrorCode("bad\ncode!", "fallback"), "fallback");
  const msg = sanitizeErrorMessage("Failed https://secret.example?token=xyz Authorization: Key abc123456789");
  assert.ok(!msg.includes("token=xyz"));
  assert.ok(!msg.includes("abc123456789"));
  assert.ok(!sanitizeDisplayLabel("Hi\x00https://evil.test?x=1").includes("evil.test"));
});

await test("Snapshot normalization: urlExpiresAt=null, targetSummary rev match & sanitization", async () => {
  const snap = toResponseSnapshot(
    {
      id: "resp_norm",
      status: "in_progress",
      output: [
        {
          id: "plan_1",
          type: "message",
          role: "assistant",
          content: [
            {
              type: "fal.block",
              kind: "plan",
              revision: 2,
              fallback_text: "Plan https://evil.test?sig=secret\n",
              data: { title: "Plan https://evil.test?sig=secret\n" },
            },
          ],
        },
      ],
      artifacts: [
        {
          id: "art_1",
          kind: "media",
          media_type: "image",
          files: [
            {
              role: "primary",
              url: "https://example.invalid/img.png",
              mime_type: "image/png",
              url_expires_at: null,
            },
          ],
        },
      ],
      pending_inputs: [
        {
          id: "pi_match",
          kind: "approval",
          status: "pending",
          prompt: "Approve plan?",
          target: { item_id: "plan_1", revision: 2 },
          accepted_answers: ["approve", "reject"],
        },
        {
          id: "pi_mismatch",
          kind: "approval",
          status: "pending",
          prompt: "Approve old rev?",
          target: { item_id: "plan_1", revision: 1 },
          accepted_answers: ["approve"],
        },
      ],
      fal: {
        conversation_id: "conv_norm",
        phase: "waiting_for_input",
        sequence_number: 5,
        pending_submission: {
          input_request_id: "pi_match",
          action: "retry_input",
          error: {
            code: "bad code\n",
            message: "Bearer secret_token_123456",
          },
        },
      },
    },
    false
  );

  assert.equal(snap.artifacts[0].files[0].urlExpiresAt, null);
  assert.equal(snap.pendingInputs[0].targetSummary.resolved, true);
  assert.ok(!snap.pendingInputs[0].targetSummary.label.includes("evil.test"));
  assert.equal(snap.pendingInputs[1].targetSummary.resolved, false);
  assert.equal(snap.pendingSubmission.error.code, "pending_submission");
  assert.ok(!snap.pendingSubmission.error.message.includes("secret_token_123456"));
});

// -----------------------------------------------------------------------------
// 3. AnswerStateStore Unit Tests (All 4 Corrections + Eviction + Saturation)
// -----------------------------------------------------------------------------
await test("AnswerStateStore: accepted tombstone blocks different key without using lock cap", async () => {
  let t = 1_000_000;
  const s = new AnswerStateStore({ now: () => t });
  const hash = computeCanonicalAnswerHash({ kind: "approval", decision: "approve" });

  const a1 = s.acquire({
    idempotencyKey: "k1",
    responseId: "r1",
    inputRequestId: "i1",
    canonicalPayloadHash: hash,
    normalizedAnswer: { kind: "approval", decision: "approve" },
    isLive: true,
    allowMockPendingSubmissionRetry: false,
  });
  assert.equal(a1.kind, "acquired");
  assert.equal(s.getStats().activeLocks, 1);

  assert.equal(s.markAccepted(a1.record.recordKey, a1.attemptEpoch), true);
  assert.equal(s.getStats().activeLocks, 0); // lock released!
  assert.equal(s.getStats().tombstones, 1); // tombstone installed!

  // Same key + same tuple -> duplicate_accepted
  const dup = s.acquire({
    idempotencyKey: "k1",
    responseId: "r1",
    inputRequestId: "i1",
    canonicalPayloadHash: hash,
    normalizedAnswer: { kind: "approval", decision: "approve" },
    isLive: true,
    allowMockPendingSubmissionRetry: false,
  });
  assert.equal(dup.kind, "duplicate_accepted");

  // Same key + different tuple -> 409 idempotency_conflict
  const conflict = s.acquire({
    idempotencyKey: "k1",
    responseId: "r1",
    inputRequestId: "i1",
    canonicalPayloadHash: "different_hash",
    normalizedAnswer: { kind: "approval", decision: "reject" },
    isLive: true,
    allowMockPendingSubmissionRetry: false,
  });
  assert.equal(conflict.kind, "error");
  assert.equal(conflict.code, "idempotency_conflict");

  // Different key -> 409 input_not_pending via tombstone!
  const diffKey = s.acquire({
    idempotencyKey: "k2",
    responseId: "r1",
    inputRequestId: "i1",
    canonicalPayloadHash: hash,
    normalizedAnswer: { kind: "approval", decision: "approve" },
    isLive: true,
    allowMockPendingSubmissionRetry: false,
  });
  assert.equal(diffKey.kind, "error");
  assert.equal(diffKey.httpStatus, 409);
  assert.equal(diffKey.code, "input_not_pending");
});

await test("AnswerStateStore: uncertain cooldown, fresh GET, second timeout, lockRetained", async () => {
  let t = 1_000_000;
  const s = new AnswerStateStore({ now: () => t });
  const ans = { kind: "approval", decision: "approve" };
  const hash = computeCanonicalAnswerHash(ans);

  const a1 = s.acquire({
    idempotencyKey: "uk1",
    responseId: "r1",
    inputRequestId: "i1",
    canonicalPayloadHash: hash,
    normalizedAnswer: ans,
    isLive: true,
    allowMockPendingSubmissionRetry: false,
  });
  assert.equal(a1.kind, "acquired");
  s.markUncertain(a1.record.recordKey, a1.attemptEpoch);

  // Immediately blocked with cooldown
  const rCool = s.acquire({
    idempotencyKey: "uk1",
    responseId: "r1",
    inputRequestId: "i1",
    canonicalPayloadHash: hash,
    normalizedAnswer: ans,
    isLive: true,
    allowMockPendingSubmissionRetry: false,
  });
  assert.equal(rCool.kind, "error");
  assert.equal(rCool.code, "input_uncertain");
  assert.ok(rCool.retryAfterSeconds > 0);

  // Stale GET started BEFORE uncertainAt does NOT qualify
  const staleStarted = t - 500;
  t += 31_000;
  s.applyReconciliation("r1", makeSnap({ id: "r1", pendingInputs: [{ id: "i1", kind: "approval", status: "pending", prompt: "p" }] }), staleStarted);
  const rStale = s.acquire({
    idempotencyKey: "uk1",
    responseId: "r1",
    inputRequestId: "i1",
    canonicalPayloadHash: hash,
    normalizedAnswer: ans,
    isLive: true,
    allowMockPendingSubmissionRetry: false,
  });
  assert.equal(rStale.kind, "error");
  assert.equal(rStale.reconciliationRequired, true);

  // Qualifying GET started AFTER uncertainAt unlocks retry
  const freshStarted = t;
  s.applyReconciliation("r1", makeSnap({ id: "r1", pendingInputs: [{ id: "i1", kind: "approval", status: "pending", prompt: "p" }] }), freshStarted);
  const rRetry = s.acquire({
    idempotencyKey: "uk1",
    responseId: "r1",
    inputRequestId: "i1",
    canonicalPayloadHash: hash,
    normalizedAnswer: ans,
    isLive: true,
    allowMockPendingSubmissionRetry: false,
  });
  assert.equal(rRetry.kind, "acquired");
  assert.equal(rRetry.isRetry, true);
  assert.equal(rRetry.priorState, "uncertain");
  assert.equal(rRetry.attemptEpoch, 2);

  // Non-authoritative rejection on uncertain retry RETAINS lock!
  const defRej = s.handleDefiniteRejection(rRetry.record.recordKey, rRetry.attemptEpoch, rRetry.priorState);
  assert.equal(defRej.lockRetained, true);
  assert.equal(s.getRecord("uk1").state, "uncertain");
  assert.equal(s.getStats().activeLocks, 1);

  // Stale epoch settlement ignored
  assert.equal(s.markAccepted(rRetry.record.recordKey, 1), false);
});

await test("AnswerStateStore: uncertain->pending_submission & accepted->pending_submission via GET", async () => {
  let t = 2_000_000;
  const s = new AnswerStateStore({ now: () => t });
  const ans = { kind: "approval", decision: "approve" };
  const hash = computeCanonicalAnswerHash(ans);

  // uncertain -> pending_submission
  const u1 = s.acquire({
    idempotencyKey: "up1",
    responseId: "rU",
    inputRequestId: "iA",
    canonicalPayloadHash: hash,
    normalizedAnswer: ans,
    isLive: true,
    allowMockPendingSubmissionRetry: false,
  });
  s.markUncertain(u1.record.recordKey, u1.attemptEpoch);
  const epochBefore = s.getRecord("up1").attemptEpoch;
  t += 1000;
  s.applyReconciliation(
    "rU",
    makeSnap({
      id: "rU",
      pendingInputs: [{ id: "iA", kind: "approval", status: "pending", prompt: "p" }],
      pendingSubmission: {
        inputRequestId: "iA",
        action: "retry_input",
        error: { code: "pending", message: "still pending" },
      },
    }),
    t
  );
  const recU = s.getRecord("up1");
  assert.equal(recU.state, "pending_submission");
  assert.equal(recU.attemptEpoch, epochBefore + 1);
  assert.equal(recU.lastReconciledAt, undefined);
  // Live retry stays blocked
  const blockedLive = s.acquire({
    idempotencyKey: "up1",
    responseId: "rU",
    inputRequestId: "iA",
    canonicalPayloadHash: hash,
    normalizedAnswer: ans,
    isLive: true,
    allowMockPendingSubmissionRetry: false,
  });
  assert.equal(blockedLive.kind, "error");
  assert.equal(blockedLive.code, "pending_submission");

  // accepted -> pending_submission (removes tombstone!)
  const a1 = s.acquire({
    idempotencyKey: "ap1",
    responseId: "rA",
    inputRequestId: "iA",
    canonicalPayloadHash: hash,
    normalizedAnswer: ans,
    isLive: true,
    allowMockPendingSubmissionRetry: false,
  });
  s.markAccepted(a1.record.recordKey, a1.attemptEpoch);
  assert.equal(s.getStats().tombstones, 1);
  t += 1000;
  s.applyReconciliation(
    "rA",
    makeSnap({
      id: "rA",
      pendingInputs: [{ id: "iA", kind: "approval", status: "pending", prompt: "p" }],
      pendingSubmission: {
        inputRequestId: "iA",
        action: "retry_input",
        error: { code: "pending", message: "pending discovered" },
      },
    }),
    t
  );
  assert.equal(s.getRecord("ap1").state, "pending_submission");
  assert.equal(s.getStats().tombstones, 0);
  assert.equal(s.isResponseLocked("rA"), true);
});

await test("AnswerStateStore: cross-input uncontested, contention (multi-owner fallback), and saturation", async () => {
  const t = 3_000_000;
  const ans = { kind: "approval", decision: "approve" };
  const hash = computeCanonicalAnswerHash(ans);

  // 1. Uncontested cross-input -> pending_submission_target lock on B
  {
    const s = new AnswerStateStore({ now: () => t });
    const a1 = s.acquire({
      idempotencyKey: "cA",
      responseId: "respX",
      inputRequestId: "inpA",
      canonicalPayloadHash: hash,
      normalizedAnswer: ans,
      isLive: true,
      allowMockPendingSubmissionRetry: false,
    });
    const ps = s.markPendingSubmission(a1.record.recordKey, a1.attemptEpoch, "inpB");
    assert.deepEqual(ps, { ok: true, capacityExceeded: false });
    assert.equal(s.getRecord("cA").state, "pending_submission");
    assert.equal(s.getStats().activeLocks, 2);
    const tryB = s.acquire({
      idempotencyKey: "cB",
      responseId: "respX",
      inputRequestId: "inpB",
      canonicalPayloadHash: hash,
      normalizedAnswer: ans,
      isLive: true,
      allowMockPendingSubmissionRetry: false,
    });
    assert.equal(tryB.kind, "error");
    assert.equal(tryB.code, "pending_submission");
  }

  // 2. Contention -> B already locked, multi-owner fallback block preserves B's lock
  {
    const s = new AnswerStateStore({ now: () => t });
    const b1 = s.acquire({
      idempotencyKey: "ownB",
      responseId: "respC",
      inputRequestId: "inpB",
      canonicalPayloadHash: hash,
      normalizedAnswer: ans,
      isLive: true,
      allowMockPendingSubmissionRetry: false,
    });
    const a1 = s.acquire({
      idempotencyKey: "ownA1",
      responseId: "respC",
      inputRequestId: "inpA1",
      canonicalPayloadHash: hash,
      normalizedAnswer: ans,
      isLive: true,
      allowMockPendingSubmissionRetry: false,
    });
    const a2 = s.acquire({
      idempotencyKey: "ownA2",
      responseId: "respC",
      inputRequestId: "inpA2",
      canonicalPayloadHash: hash,
      normalizedAnswer: ans,
      isLive: true,
      allowMockPendingSubmissionRetry: false,
    });
    assert.equal(s.markPendingSubmission(a1.record.recordKey, a1.attemptEpoch, "inpB").ok, true);
    assert.equal(s.markPendingSubmission(a2.record.recordKey, a2.attemptEpoch, "inpB").ok, true);
    assert.equal(s.getStats().fallbackBlocks, 2);

    // Release B's own lock via definite rejection -> B MUST stay blocked by fallback blocks!
    s.handleDefiniteRejection(b1.record.recordKey, b1.attemptEpoch, null);
    const tryB1 = s.acquire({
      idempotencyKey: "newB",
      responseId: "respC",
      inputRequestId: "inpB",
      canonicalPayloadHash: hash,
      normalizedAnswer: ans,
      isLive: true,
      allowMockPendingSubmissionRetry: false,
    });
    assert.equal(tryB1.kind, "error");
    assert.equal(tryB1.code, "pending_submission");

    // Clear A1 -> removes ONLY A1's block; A2 still blocks B!
    s.markReconciledResolved(a1.record.recordKey, a1.attemptEpoch, "input_not_pending");
    assert.equal(s.getStats().fallbackBlocks, 1);
    const tryB2 = s.acquire({
      idempotencyKey: "newB2",
      responseId: "respC",
      inputRequestId: "inpB",
      canonicalPayloadHash: hash,
      normalizedAnswer: ans,
      isLive: true,
      allowMockPendingSubmissionRetry: false,
    });
    assert.equal(tryB2.kind, "error");
    assert.equal(tryB2.code, "pending_submission");

    // Clear A2 -> B is finally unblocked!
    s.markReconciledResolved(a2.record.recordKey, a2.attemptEpoch, "input_not_pending");
    assert.equal(s.getStats().fallbackBlocks, 0);
  }

  // 3. Capacity saturation (500 active locks full -> fallback block installed; fallback full -> 503)
  {
    const s = new AnswerStateStore({
      now: () => t,
      maxRecords: 600,
      maxActiveLocks: MAX_ACTIVE_LOCKS,
      maxFallbackBlocks: 2,
    });
    for (let i = 0; i < MAX_ACTIVE_LOCKS; i++) {
      const r = s.acquire({
        idempotencyKey: `sat_${i}`,
        responseId: `rSat_${i}`,
        inputRequestId: "i1",
        canonicalPayloadHash: hash,
        normalizedAnswer: ans,
        isLive: true,
        allowMockPendingSubmissionRetry: false,
      });
      assert.equal(r.kind, "acquired");
    }
    assert.equal(s.getStats().activeLocks, MAX_ACTIVE_LOCKS);
    const rec0 = s.getRecord("sat_0");
    assert.equal(s.markPendingSubmission(rec0.recordKey, rec0.attemptEpoch, "iTarget").ok, true);
    assert.equal(s.getStats().fallbackBlocks, 1);
    assert.equal(s.isResponseLocked("rSat_0"), true);

    const rec1 = s.getRecord("sat_1");
    assert.equal(s.markPendingSubmission(rec1.recordKey, rec1.attemptEpoch, "iTarget2").ok, true);
    assert.equal(s.getStats().fallbackBlocks, 2);

    const rec2 = s.getRecord("sat_2");
    const overflow = s.markPendingSubmission(rec2.recordKey, rec2.attemptEpoch, "iTarget3");
    assert.deepEqual(overflow, { ok: false, capacityExceeded: true });
    assert.equal(s.getRecord("sat_2").state, "pending_submission");
  }
});

// -----------------------------------------------------------------------------
// 4. Mock Agent Direct Tests (101-session eviction, Cases A/B/C, Layer B, reject)
// -----------------------------------------------------------------------------
await test("mockAgent: 101-session eviction honors isLocked & rejects all-locked", async () => {
  resetMockState();
  configureMockAgent({ tickDelayMs: 5000 });
  const lockedIds = new Set();
  for (let i = 0; i < 100; i++) {
    const s = createPausedMockSessionForTest(`p${i}`, "approval", (id) => lockedIds.has(id));
    assert.ok(s);
    if (i < 100) lockedIds.add(s.responseId);
  }
  assert.equal(getMockSessionCount(), 100);
  // All 100 locked -> returns null (503 capacity_exceeded)
  assert.equal(createMockSession("overflow", undefined, "image", (id) => lockedIds.has(id)), null);
  // Unlock one -> succeeds and keeps size at 100
  const firstId = Array.from(lockedIds)[0];
  lockedIds.delete(firstId);
  const next = createMockSession("ok", undefined, "image", (id) => lockedIds.has(id));
  assert.ok(next);
  assert.equal(getMockSession(firstId), null);
  assert.equal(getMockSessionCount(), 100);
  resetMockState();
});

await test("mockAgent: Cases A/B/C, multi_pending, approval reject (0 media), SSE disconnect", async () => {
  resetMockState();
  configureMockAgent({ tickDelayMs: 80 });

  // Approval reject -> cancelled with 0 media
  const sRej = createPausedMockSessionForTest("approve?", "approval");
  const rRej = answerMockSession(sRej.responseId, sRej.pendingInputs[0].id, {
    kind: "approval",
    decision: "reject",
  });
  assert.equal(rRej.kind, "result");
  assert.equal(rRej.result.ok, true);
  assert.equal(rRej.result.snapshot.status, "cancelled");
  assert.equal(rRej.result.snapshot.artifacts.length, 0);

  // Multi-pending keeps second input open
  const sMulti = createPausedMockSessionForTest("multi", "multi_pending");
  assert.equal(sMulti.pendingInputs.length, 2);
  const rM1 = answerMockSession(sMulti.responseId, sMulti.pendingInputs[0].id, {
    kind: "answers",
    answers: [{ question_id: "subject_mood", selected_option_ids: ["minimal"] }],
  });
  assert.equal(rM1.result.snapshot.waitingForInput, true);
  assert.equal(rM1.result.snapshot.pendingInputs.length, 1);

  const clarAns = {
    kind: "answers",
    answers: [{ question_id: "style", selected_option_ids: ["soft"] }],
  };

  // Case A: mutates state first then returns simulated_timeout
  const sA = createPausedMockSessionForTest("case a", "case_a");
  const rA = answerMockSession(sA.responseId, sA.pendingInputs[0].id, clarAns);
  assert.equal(rA.kind, "simulated_timeout");
  assert.equal(getMockSession(sA.responseId).pendingInputs.length, 0);

  // Case B: returns pending_submission on first try, succeeds on second
  const sB = createPausedMockSessionForTest("case b", "case_b");
  const rB1 = answerMockSession(sB.responseId, sB.pendingInputs[0].id, clarAns);
  assert.equal(Boolean(rB1.result.snapshot.pendingSubmission), true);
  const rB2 = answerMockSession(sB.responseId, sB.pendingInputs[0].id, clarAns);
  assert.equal(rB2.result.snapshot.pendingSubmission, null);

  // Case C: simulated_timeout without mutating
  const sC = createPausedMockSessionForTest("case c", "case_c");
  const inpC = sC.pendingInputs[0].id;
  const rC = answerMockSession(sC.responseId, inpC, clarAns);
  assert.equal(rC.kind, "simulated_timeout");
  assert.equal(getMockSession(sC.responseId).pendingInputs.length, 1);

  // SSE disconnect doesn't stop mock progression
  const sImg = createMockSession("sse disconnect test", undefined, "image");
  const ac = new AbortController();
  const iter = streamMockSnapshots(sImg, ac.signal);
  await iter.next();
  ac.abort();
  await sleep(320);
  assert.equal(getMockSession(sImg.responseId).status, "completed");

  resetMockState();
});

// -----------------------------------------------------------------------------
// 5. HTTP Route Tests: Rate Limiter, 256 KB 413, Live Disconnect, Missing Key
// -----------------------------------------------------------------------------
await test("HTTP: combined POST rate limiter (15+15 -> 31st is 429) while GET stays 200", async () => {
  resetMockState();
  configureMockAgent({ tickDelayMs: 5000 });
  const prevMock = env.mockAgent;
  env.mockAgent = true;
  const { server, port } = await startTestApp({ store: new AnswerStateStore() });
  try {
    const s = createPausedMockSessionForTest("rl", "approval");
    // 15 POST /api/chat (empty prompts still count toward shared limiter!)
    for (let i = 0; i < 15; i++) {
      const r = await rawRequest({
        port,
        method: "POST",
        path: "/api/chat",
        headers: { "Content-Type": "application/json" },
        body: { prompt: "" },
      });
      assert.equal(r.status, 400);
    }
    // 15 POST /api/responses/:id/answer
    for (let i = 0; i < 15; i++) {
      const r = await rawRequest({
        port,
        method: "POST",
        path: `/api/responses/${s.responseId}/answer`,
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": `rl_key_${i}`,
        },
        body: { input_request_id: "i1", answer: { kind: "approval", decision: "bad" } },
      });
      assert.equal(r.status, 400);
    }
    // 31st POST -> 429!
    const r31 = await rawRequest({
      port,
      method: "POST",
      path: `/api/responses/${s.responseId}/answer`,
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": "rl_key_31",
      },
      body: { input_request_id: "i1", answer: { kind: "approval", decision: "approve" } },
    });
    assert.equal(r31.status, 429);

    // >256 KB safe JSON 413 check on fresh server below; here verify independent GET still 200!
    const rGet = await rawRequest({
      port,
      method: "GET",
      path: `/api/responses/${s.responseId}`,
    });
    assert.equal(rGet.status, 200);
  } finally {
    env.mockAgent = prevMock;
    server.close();
    resetMockState();
  }
});

await test("HTTP: >256 KB body returns safe JSON 413; case_c_reveal_pending via HTTP", async () => {
  resetMockState();
  const prevMock = env.mockAgent;
  env.mockAgent = true;
  const localStore = new AnswerStateStore();
  const { server, port } = await startTestApp({ store: localStore });
  try {
    const big = "x".repeat(270 * 1024);
    const rBig = await rawRequest({
      port,
      method: "POST",
      path: "/api/responses/r1/answer",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": "big_key",
      },
      body: JSON.stringify({ input_request_id: "i1", pad: big }),
    });
    assert.equal(rBig.status, 413);
    assert.equal(rBig.json?.code, "payload_too_large");

    // Case C->B: POST times out (504 uncertain), GET discovers pending_submission!
    const sCB = createPausedMockSessionForTest("cb", "case_c_reveal_pending");
    const inpId = sCB.pendingInputs[0].id;
    const rPost = await rawRequest({
      port,
      method: "POST",
      path: `/api/responses/${sCB.responseId}/answer`,
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": "cb_key_1",
      },
      body: {
        input_request_id: inpId,
        answer: {
          kind: "answers",
          answers: [{ question_id: "style", selected_option_ids: ["soft"] }],
        },
      },
    });
    assert.equal(rPost.status, 504);
    assert.equal(rPost.json?.code, "input_uncertain");
    assert.equal(localStore.getRecord("cb_key_1").state, "uncertain");

    const rGet = await rawRequest({
      port,
      method: "GET",
      path: `/api/responses/${sCB.responseId}`,
    });
    assert.equal(rGet.status, 200);
    assert.equal(Boolean(rGet.json?.snapshot?.pendingSubmission), true);
    assert.equal(localStore.getRecord("cb_key_1").state, "pending_submission");
  } finally {
    env.mockAgent = prevMock;
    server.close();
    resetMockState();
  }
});

await test("HTTP live mode: client disconnect does NOT abort upstream answer(); post-timeout late settlement guarded by epoch; GET timeout 504", async () => {
  const prevMock = env.mockAgent;
  const prevIsFalKey = env.isFalKeyConfigured;
  env.mockAgent = false;
  env.isFalKeyConfigured = () => true;

  let resolveFirst;
  let resolveSecond;
  let upstreamAborted = false;
  let answerCalls = 0;
  let t = 9_000_000;
  const localStore = new AnswerStateStore({ now: () => t });

  const { server, port } = await startTestApp({
    store: localStore,
    answerTimeoutMs: 120,
    retrieveTimeoutMs: 120,
    getLiveAgentOverride: () => ({
      responses: {
        answer: async (_id, _body, opts) => {
          answerCalls += 1;
          opts?.signal?.addEventListener("abort", () => {
            upstreamAborted = true;
          });
          return await new Promise((resolve) => {
            if (answerCalls === 1) resolveFirst = resolve;
            else resolveSecond = resolve;
          });
        },
        retrieve: async () => {
          await sleep(500);
          return {};
        },
      },
    }),
  });

  try {
    // 1. Send POST and disconnect early (60ms) — upstream MUST NOT abort and stays in_flight until answerTimeoutMs (120ms)
    await new Promise((resolve) => {
      const req = http.request({
        hostname: "127.0.0.1",
        port,
        method: "POST",
        path: "/api/responses/live_r1/answer",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": "live_disc_key",
        },
      });
      req.on("error", () => {
        // Expected ECONNRESET on intentional premature disconnect.
      });
      req.write(
        JSON.stringify({
          input_request_id: "i1",
          answer: { kind: "approval", decision: "approve" },
        })
      );
      req.end();
      setTimeout(() => {
        req.destroy();
        resolve();
      }, 60);
    });

    // Wait PAST answerTimeoutMs (120ms) so the route genuinely hits timeout -> uncertain!
    await sleep(160);
    assert.equal(answerCalls, 1);
    assert.equal(upstreamAborted, false);
    assert.equal(localStore.getRecord("live_disc_key").state, "uncertain");
    const epoch1 = localStore.getRecord("live_disc_key").attemptEpoch;

    // 2. Advance store clock past cooldown + qualifying GET -> start retry attempt (epoch2 > epoch1)
    t += 31_000;
    localStore.applyReconciliation(
      "live_r1",
      makeSnap({
        id: "live_r1",
        pendingInputs: [{ id: "i1", kind: "approval", status: "pending", prompt: "p" }],
      }),
      t
    );
    const retryPromise = rawRequest({
      port,
      method: "POST",
      path: "/api/responses/live_r1/answer",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": "live_disc_key",
      },
      body: {
        input_request_id: "i1",
        answer: { kind: "approval", decision: "approve" },
      },
    });
    await sleep(30);
    assert.equal(answerCalls, 2);
    assert.equal(localStore.getRecord("live_disc_key").state, "in_flight");
    const epoch2 = localStore.getRecord("live_disc_key").attemptEpoch;
    assert.ok(epoch2 > epoch1);

    // 3. OLD post-timeout promise settles AFTER retry started -> MUST NOT mutate attempt 2!
    resolveFirst({
      id: "live_r1",
      status: "in_progress",
      output: [],
      artifacts: [],
      pending_inputs: [],
      text: "",
      fal: { conversation_id: "c1", phase: "running", sequence_number: 4 },
    });
    await sleep(40);
    assert.equal(localStore.getRecord("live_disc_key").state, "in_flight");
    assert.equal(localStore.getRecord("live_disc_key").attemptEpoch, epoch2);

    // 4. Current attempt 2 settles cleanly -> marks accepted!
    resolveSecond({
      id: "live_r1",
      status: "in_progress",
      output: [],
      artifacts: [],
      pending_inputs: [],
      text: "",
      fal: { conversation_id: "c1", phase: "running", sequence_number: 5 },
    });
    const retryRes = await retryPromise;
    assert.equal(retryRes.status, 202);
    assert.equal(localStore.getRecord("live_disc_key").state, "accepted");

    // GET timeout -> 504 retrieve_timeout (with Cache-Control: no-store)
    const rGetTimeout = await rawRequest({
      port,
      method: "GET",
      path: "/api/responses/live_r1",
    });
    assert.equal(rGetTimeout.status, 504);
    assert.equal(rGetTimeout.json?.code, "retrieve_timeout");
    assert.equal(rGetTimeout.headers["cache-control"], "no-store");
  } finally {
    env.mockAgent = prevMock;
    env.isFalKeyConfigured = prevIsFalKey;
    server.close();
  }
});

await test("Child process: missing-key 503 with nonexistent DOTENV_CONFIG_PATH & empty/unset FAL_KEY (no SDK call)", async () => {
  const nonexistentEnv = path.join(
    os.tmpdir(),
    `creova-nonexistent-${crypto.randomUUID()}.env`
  );
  assert.equal(fs.existsSync(nonexistentEnv), false);

  for (const falKeyVal of [undefined, ""]) {
    const childEnv = {
      ...process.env,
      PORT: "0",
      MOCK_AGENT: "false",
      DOTENV_CONFIG_PATH: nonexistentEnv,
    };
    delete childEnv.DOTENV_CONFIG_OVERRIDE;
    if (falKeyVal === undefined) {
      delete childEnv.FAL_KEY;
    } else {
      childEnv.FAL_KEY = falKeyVal;
    }

    const scriptUrl = new URL("../dist-server/server/index.js", import.meta.url).href;
    const probe = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
        import assert from "node:assert/strict";
        const { createApp } = await import(${JSON.stringify(scriptUrl)});
        const app = createApp({
          getLiveAgentOverride: () => { throw new Error("SDK factory MUST NOT be called"); }
        });
        const srv = app.listen(0, "127.0.0.1");
        await new Promise((r) => srv.once("listening", r));
        const port = srv.address().port;
        try {
          // Layer A runs BEFORE 503!
          const rBad = await fetch("http://127.0.0.1:" + port + "/api/responses/r1/answer", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ input_request_id: "i1", answer: { kind: "approval", decision: "approve" } }),
          });
          assert.equal(rBad.status, 400);
          // Valid Layer A -> 503 missing_api_key!
          const r503 = await fetch("http://127.0.0.1:" + port + "/api/responses/r1/answer", {
            method: "POST",
            headers: { "Content-Type": "application/json", "Idempotency-Key": "mk_1" },
            body: JSON.stringify({ input_request_id: "i1", answer: { kind: "approval", decision: "approve" } }),
          });
          assert.equal(r503.status, 503);
          const b = await r503.json();
          assert.equal(b.code, "missing_api_key");
          console.log("OK");
        } finally {
          srv.close();
        }
        `,
      ],
      { env: childEnv, stdio: ["ignore", "pipe", "pipe"] }
    );
    let out = "";
    let err = "";
    probe.stdout.on("data", (d) => (out += d.toString()));
    probe.stderr.on("data", (d) => (err += d.toString()));
    const code = await new Promise((r) => probe.on("close", r));
    assert.equal(code, 0, `Child failed: ${err}`);
    assert.equal(out.trim(), "OK");
  }
});

// -----------------------------------------------------------------------------
// 6. Extended Closure-Pass Assertions (§4.A–§4.E & §8.B)
// -----------------------------------------------------------------------------
await test("Live Layer B isolation: skips cached validation & zero pre-answer retrieve()", async () => {
  const prevMock = env.mockAgent;
  const prevKey = env.isFalKeyConfigured;
  env.mockAgent = false;
  env.isFalKeyConfigured = () => true;
  let retrieveCalls = 0;
  let answerCalls = 0;
  const localStore = new AnswerStateStore();

  const { server, port } = await startTestApp({
    store: localStore,
    getLiveAgentOverride: () => ({
      responses: {
        retrieve: async () => {
          retrieveCalls += 1;
          throw new Error("retrieve MUST NOT be called before answer()");
        },
        answer: async (id, body) => {
          answerCalls += 1;
          return {
            id,
            status: "in_progress",
            output: [],
            artifacts: [],
            pending_inputs: [],
            text: "",
            fal: { conversation_id: "conv_live_iso", phase: "running", sequence_number: 2 },
          };
        },
      },
    }),
  });
  try {
    // Submit arbitrary option IDs and text that would fail Layer B if checked locally
    const r = await rawRequest({
      port,
      method: "POST",
      path: "/api/responses/live_iso_1/answer",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "live_iso_k1" },
      body: {
        input_request_id: "inp_unseen",
        answer: {
          kind: "answers",
          answers: [{ question_id: "q_unknown", selected_option_ids: ["opt_unknown"], text: "hi" }],
        },
      },
    });
    assert.equal(r.status, 202);
    assert.equal(answerCalls, 1);
    assert.equal(retrieveCalls, 0);
  } finally {
    env.mockAgent = prevMock;
    env.isFalKeyConfigured = prevKey;
    server.close();
  }
});

await test("Exact pending_submission 202 wire contract, live retry blocked, & cross-input GET retention", async () => {
  const prevMock = env.mockAgent;
  const prevKey = env.isFalKeyConfigured;
  env.mockAgent = false;
  env.isFalKeyConfigured = () => true;
  let answerCalls = 0;
  const localStore = new AnswerStateStore();
  let retrieveSeq = 4;

  const { server, port } = await startTestApp({
    store: localStore,
    allowMockPendingSubmissionRetry: true, // MUST be ignored in live mode!
    getLiveAgentOverride: () => ({
      responses: {
        answer: async (id) => {
          answerCalls += 1;
          return {
            id,
            status: "in_progress",
            output: [{ id: "raw_secret_out", type: "message", role: "assistant", content: [] }],
            artifacts: [],
            pending_inputs: [{ id: "inp_B", kind: "approval", status: "pending", prompt: "B", accepted_answers: ["approve"] }],
            text: "pending",
            fal: {
              conversation_id: "conv_ps",
              phase: "waiting_for_input",
              sequence_number: 3,
              pending_submission: {
                input_request_id: "inp_B",
                action: "retry_input",
                error: { code: "upstream_pending", message: "Still pending" },
              },
            },
          };
        },
        retrieve: async (id) => ({
          id,
          status: "in_progress",
          output: [],
          artifacts: [],
          pending_inputs: [], // inp_A AND inp_B absent, yet pending_submission targets inp_B!
          text: "",
          fal: {
            conversation_id: "conv_ps",
            phase: "waiting_for_input",
            sequence_number: ++retrieveSeq,
            pending_submission: {
              input_request_id: "inp_B",
              action: "retry_input",
              error: { code: "upstream_pending", message: "Still pending" },
            },
          },
        }),
      },
    }),
  });
  try {
    const r202 = await rawRequest({
      port,
      method: "POST",
      path: "/api/responses/resp_ps/answer",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "ps_live_k1" },
      body: { input_request_id: "inp_A", answer: { kind: "approval", decision: "approve" } },
    });
    assert.equal(r202.status, 202);
    assert.equal(r202.json.accepted, false);
    assert.equal(r202.json.responseId, "resp_ps");
    assert.equal(r202.json.conversationId, "conv_ps");
    assert.equal(r202.json.mode, "live");
    assert.equal(r202.json.deduplicated, false);
    assert.equal(r202.json.refreshRequired, true);
    assert.equal(r202.json.pendingSubmission, true);
    assert.ok(r202.json.snapshot);
    assert.equal("output" in r202.json.snapshot, false); // no raw output leaked
    assert.equal(localStore.getRecord("ps_live_k1").state, "pending_submission");

    // Live retry on A blocked with 409 pending_submission even with allowMockPendingSubmissionRetry=true
    const rRetryA = await rawRequest({
      port,
      method: "POST",
      path: "/api/responses/resp_ps/answer",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "ps_live_k1" },
      body: { input_request_id: "inp_A", answer: { kind: "approval", decision: "approve" } },
    });
    assert.equal(rRetryA.status, 409);
    assert.equal(rRetryA.json.code, "pending_submission");
    assert.equal(answerCalls, 1);

    // GET advances sequenceNumber while still showing pending_submission targeting inp_B (inp_A absent)
    const rGet = await rawRequest({ port, method: "GET", path: "/api/responses/resp_ps" });
    assert.equal(rGet.status, 200);
    assert.equal(rGet.headers["cache-control"], "no-store");
    assert.equal(localStore.getRecord("ps_live_k1").state, "pending_submission");

    // Target B remains blocked with 409 pending_submission
    const rTryB = await rawRequest({
      port,
      method: "POST",
      path: "/api/responses/resp_ps/answer",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "ps_try_b" },
      body: { input_request_id: "inp_B", answer: { kind: "approval", decision: "approve" } },
    });
    assert.equal(rTryB.status, 409);
    assert.equal(rTryB.json.code, "pending_submission");
  } finally {
    env.mockAgent = prevMock;
    env.isFalKeyConfigured = prevKey;
    server.close();
  }
});

await test("Retry matrix: non-auth definite rejections retain lock; ambiguous->uncertain; fresh releases; auth resolves", async () => {
  const prevMock = env.mockAgent;
  const prevKey = env.isFalKeyConfigured;
  env.mockAgent = false;
  env.isFalKeyConfigured = () => true;
  const ans = { kind: "approval", decision: "approve" };
  const hash = computeCanonicalAnswerHash(ans);

  // 1. Every non-authoritative definite rejection on an uncertain retry retains lock
  const nonAuthStatuses = [400, 401, 403, 404, 409, 410, 413, 422, 429];
  for (const st of nonAuthStatuses) {
    let t = 5_000_000;
    const s = new AnswerStateStore({ now: () => t });
    let nextErr = null;
    const { server, port } = await startTestApp({
      store: s,
      getLiveAgentOverride: () => ({
        responses: {
          answer: async () => {
            if (nextErr) throw nextErr;
            throw new Error("unexpected");
          },
          retrieve: async (id) => ({
            id, status: "in_progress", output: [], artifacts: [], text: "",
            pending_inputs: [{ id: "i1", kind: "approval", status: "pending", prompt: "p", accepted_answers: ["approve"] }],
            fal: { conversation_id: "c1", phase: "waiting_for_input", sequence_number: 2 },
          }),
        },
      }),
    });
    try {
      const acq = s.acquire({
        idempotencyKey: `rk_${st}`,
        responseId: `r_${st}`,
        inputRequestId: "i1",
        canonicalPayloadHash: hash,
        normalizedAnswer: ans,
        isLive: true,
        allowMockPendingSubmissionRetry: false,
      });
      s.markUncertain(acq.record.recordKey, acq.attemptEpoch);
      // Advance injected store clock past 30s cooldown & run qualifying GET
      t += 31_000;
      s.applyReconciliation(
        `r_${st}`,
        makeSnap({ id: `r_${st}`, pendingInputs: [{ id: "i1", kind: "approval", status: "pending", prompt: "p" }] }),
        t
      );

      nextErr = new AgentRequestError(
        new ApiError({ message: `err_${st}`, status: st, body: null, requestId: `req_${st}` })
      );
      const r = await rawRequest({
        port,
        method: "POST",
        path: `/api/responses/r_${st}/answer`,
        headers: { "Content-Type": "application/json", "Idempotency-Key": `rk_${st}` },
        body: { input_request_id: "i1", answer: ans },
      });
      assert.equal(r.status, st, `Status ${st} preserved`);
      assert.equal(r.json.lockRetained, true, `Status ${st} must retain lock on retry`);
      if (st === 410) assert.equal(r.json.code, "gone");
      if (st === 413) assert.equal(r.json.code, "payload_too_large");
      if (st === 409) assert.equal(r.json.code, "conflict");
      assert.equal(s.getRecord(`rk_${st}`).state, "uncertain");
      assert.equal(s.getRecord(`rk_${st}`).lastReconciledAt, undefined);
      assert.equal(s.getStats().activeLocks, 1);
    } finally {
      server.close();
    }
  }

  // 2. Fresh definite rejection releases lock and leaves zero record/tombstone
  {
    const s = new AnswerStateStore();
    const { server, port } = await startTestApp({
      store: s,
      getLiveAgentOverride: () => ({
        responses: {
          answer: async () => {
            throw new AgentRequestError(
              new ApiError({ message: "bad", status: 422, body: null, requestId: "req_f" })
            );
          },
        },
      }),
    });
    try {
      const r = await rawRequest({
        port,
        method: "POST",
        path: "/api/responses/r_fresh/answer",
        headers: { "Content-Type": "application/json", "Idempotency-Key": "fk_422" },
        body: { input_request_id: "i1", answer: ans },
      });
      assert.equal(r.status, 422);
      assert.equal(r.json.lockRetained, false);
      assert.equal(s.getStats().records, 0);
      assert.equal(s.getStats().activeLocks, 0);
      assert.equal(s.getStats().tombstones, 0);
    } finally {
      server.close();
    }
  }

  // 3. Authoritative structured 409 resolves + installs tombstone + lockRetained:false
  {
    for (const authCode of ["input_not_pending", "response_terminal", "input_expired"]) {
      const s = new AnswerStateStore();
      const { server, port } = await startTestApp({
        store: s,
        getLiveAgentOverride: () => ({
          responses: {
            answer: async () => {
              throw new AgentRequestError(
                new ApiError({ message: authCode, status: 409, body: { error: { code: authCode } }, requestId: "req_a" })
              );
            },
          },
        }),
      });
      try {
        const r = await rawRequest({
          port,
          method: "POST",
          path: `/api/responses/r_auth_${authCode}/answer`,
          headers: { "Content-Type": "application/json", "Idempotency-Key": `ak_${authCode}` },
          body: { input_request_id: "i1", answer: ans },
        });
        assert.equal(r.status, 409);
        assert.equal(r.json.code, authCode);
        assert.equal(r.json.lockRetained, false);
        assert.equal(s.getRecord(`ak_${authCode}`).state, "reconciled_resolved");
        assert.equal(s.getStats().tombstones, 1);
      } finally {
        server.close();
      }
    }
  }

  // 4. Ambiguous failures (408/503/500/ProtocolError/network) -> uncertain 504/502
  for (const [err, expectedHttp] of [
    [new AgentRequestError(new ApiError({ message: "408", status: 408, body: null, requestId: "r" })), 504],
    [new AgentRequestError(new ApiError({ message: "503", status: 503, body: null, requestId: "r" })), 502],
    [new AgentRequestError(new ApiError({ message: "500", status: 500, body: null, requestId: "r" })), 502],
    [new AgentProtocolError("bad"), 502],
    [new TypeError("fetch failed"), 502],
  ]) {
    const cls = classifyAnswerUpstreamError(err);
    assert.equal(cls.httpStatus, expectedHttp);
    assert.equal(cls.code, "input_uncertain");
    assert.equal(cls.outcome, "uncertain");
  }

  env.mockAgent = prevMock;
  env.isFalKeyConfigured = prevKey;
});

await test("Unrelated accepted A untouched when GET reports pending_submission(B); direct answer(A)->pending_submission(B) protects B", async () => {
  let t = 7_000_000;
  const s = new AnswerStateStore({ now: () => t });
  const ans = { kind: "approval", decision: "approve" };
  const hash = computeCanonicalAnswerHash(ans);

  // fal.pending_submission has no causal parent-input field, so GET(pending_submission: B)
  // must NOT falsely un-accept an unrelated accepted input A.
  const a1 = s.acquire({
    idempotencyKey: "xA",
    responseId: "rCrossGet",
    inputRequestId: "inpA",
    canonicalPayloadHash: hash,
    normalizedAnswer: ans,
    isLive: true,
    allowMockPendingSubmissionRetry: false,
  });
  s.markAccepted(a1.record.recordKey, a1.attemptEpoch);
  assert.equal(s.getStats().tombstones, 1);

  t += 1000;
  s.applyReconciliation(
    "rCrossGet",
    makeSnap({
      id: "rCrossGet",
      pendingInputs: [{ id: "inpB", kind: "approval", status: "pending", prompt: "B" }],
      pendingSubmission: {
        inputRequestId: "inpB",
        action: "retry_input",
        error: { code: "pending", message: "cross" },
      },
    }),
    t
  );
  assert.equal(s.getRecord("xA").state, "accepted");
  assert.equal(s.getStats().tombstones, 1);

  // Direct answer(A) returning pending_submission(B) protects B via pending_submission_target lock.
  const bRec = s.acquire({
    idempotencyKey: "xA2",
    responseId: "rCrossGet2",
    inputRequestId: "inpA",
    canonicalPayloadHash: hash,
    normalizedAnswer: ans,
    isLive: true,
    allowMockPendingSubmissionRetry: false,
  });
  s.markPendingSubmission(bRec.record.recordKey, bRec.attemptEpoch, "inpB");
  assert.equal(s.getStats().activeLocks, 2);
  const blockedB = s.acquire({
    idempotencyKey: "tryB_new",
    responseId: "rCrossGet2",
    inputRequestId: "inpB",
    canonicalPayloadHash: hash,
    normalizedAnswer: ans,
    isLive: true,
    allowMockPendingSubmissionRetry: false,
  });
  assert.equal(blockedB.kind, "error");
  assert.equal(blockedB.code, "pending_submission");
});

await test("HTTP fallback overflow -> 503 capacity_exceeded; releasing unrelated C keeps B blocked (new & retry)", async () => {
  const prevMock = env.mockAgent;
  const prevKey = env.isFalKeyConfigured;
  env.mockAgent = false;
  env.isFalKeyConfigured = () => true;
  let t = 8_000_000;
  const ans = { kind: "approval", decision: "approve" };
  const hash = computeCanonicalAnswerHash(ans);
  const s = new AnswerStateStore({ now: () => t, maxRecords: 10, maxActiveLocks: 2, maxFallbackBlocks: 0 });
  const { server, port } = await startTestApp({
    store: s,
    getLiveAgentOverride: () => ({
      responses: {
        answer: async (id) => ({
          id,
          status: "in_progress",
          output: [],
          artifacts: [],
          pending_inputs: [{ id: "inpB", kind: "approval", status: "pending", prompt: "B", accepted_answers: ["approve"] }],
          text: "",
          fal: {
            conversation_id: "c_ovf",
            phase: "waiting_for_input",
            sequence_number: 2,
            pending_submission: {
              input_request_id: "inpB",
              action: "retry_input",
              error: { code: "pending", message: "cross" },
            },
          },
        }),
      },
    }),
  });
  try {
    // Occupy slot 1 with unrelated C (also prepare an uncertain record on B to test retry blocking)
    const cRec = s.acquire({
      idempotencyKey: "ovf_c",
      responseId: "r_unrelated",
      inputRequestId: "inpC",
      canonicalPayloadHash: hash,
      normalizedAnswer: ans,
      isLive: true,
      allowMockPendingSubmissionRetry: false,
    });
    assert.equal(cRec.kind, "acquired");

    // Pre-create an uncertain record on B (without active lock — e.g. simulating retry attempt reaching deferred check)
    // First release nothing; occupy slot 2 via HTTP answer(A) -> pending_submission(B)
    const r = await rawRequest({
      port,
      method: "POST",
      path: "/api/responses/r_ovf/answer",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "ovf_k1" },
      body: { input_request_id: "inpA", answer: ans },
    });
    assert.equal(r.status, 503);
    assert.equal(r.json.code, "capacity_exceeded");
    assert.equal(r.json.refreshRequired, true);
    assert.equal(r.json.pendingSubmission, true);
    assert.equal(s.getRecord("ovf_k1").state, "pending_submission");
    assert.equal(s.getRecord("ovf_k1").targetProtectionDeferred, true);
    assert.equal(s.getStats().deferredProtections, 1);
    assert.equal(s.getStats().activeLocks, 2);

    // Release unrelated C -> activeLocks drops from 2 to 1!
    s.markAccepted(cRec.record.recordKey, cRec.attemptEpoch);
    assert.equal(s.getStats().activeLocks, 1);

    // New answer targeting B MUST still be blocked with 409 pending_submission!
    const rNewB = await rawRequest({
      port,
      method: "POST",
      path: "/api/responses/r_ovf/answer",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "ovf_try_b_new" },
      body: { input_request_id: "inpB", answer: ans },
    });
    assert.equal(rNewB.status, 409);
    assert.equal(rNewB.json.code, "pending_submission");
    assert.equal(rNewB.json.pendingSubmission, true);

    // Retry targeting B (via existing uncertain key on B) MUST also be blocked!
    const retryStore = new AnswerStateStore({ now: () => t, maxRecords: 10, maxActiveLocks: 2, maxFallbackBlocks: 0 });
    const bOld = retryStore.acquire({
      idempotencyKey: "ovf_b_retry",
      responseId: "r_ovf2",
      inputRequestId: "inpB",
      canonicalPayloadHash: hash,
      normalizedAnswer: ans,
      isLive: true,
      allowMockPendingSubmissionRetry: false,
    });
    retryStore.markUncertain(bOld.record.recordKey, bOld.attemptEpoch);
    const a2 = retryStore.acquire({
      idempotencyKey: "ovf_a2",
      responseId: "r_ovf2",
      inputRequestId: "inpA",
      canonicalPayloadHash: hash,
      normalizedAnswer: ans,
      isLive: true,
      allowMockPendingSubmissionRetry: false,
    });
    assert.deepEqual(retryStore.markPendingSubmission(a2.record.recordKey, a2.attemptEpoch, "inpB"), {
      ok: false,
      capacityExceeded: true,
    });
    t += 31_000;
    const recResRetry = retryStore.applyReconciliation(
      "r_ovf2",
      makeSnap({
        id: "r_ovf2",
        pendingInputs: [
          { id: "inpA", kind: "approval", status: "pending", prompt: "A" },
          { id: "inpB", kind: "approval", status: "pending", prompt: "B" },
        ],
        pendingSubmission: {
          inputRequestId: "inpB",
          action: "retry_input",
          error: { code: "pending", message: "cross" },
        },
      }),
      t
    );
    assert.deepEqual(recResRetry, { ok: false, capacityExceeded: true });
    const bRetryBlocked = retryStore.acquire({
      idempotencyKey: "ovf_b_retry",
      responseId: "r_ovf2",
      inputRequestId: "inpB",
      canonicalPayloadHash: hash,
      normalizedAnswer: ans,
      isLive: true,
      allowMockPendingSubmissionRetry: false,
    });
    assert.equal(bRetryBlocked.kind, "error");
    assert.equal(bRetryBlocked.code, "pending_submission");
  } finally {
    env.mockAgent = prevMock;
    env.isFalKeyConfigured = prevKey;
    server.close();
  }
});

await test("HTTP GET errors: 404, Cache-Control:no-store, failed GET never updates lastReconciledAt; duplicate 200 has no snapshot; intermediate 202 running", async () => {
  resetMockState();
  configureMockAgent({ tickDelayMs: 60 });
  const prevMock = env.mockAgent;
  env.mockAgent = true;
  const s = new AnswerStateStore();
  const { server, port } = await startTestApp({ store: s });
  try {
    // Unknown GET -> 404 with Cache-Control: no-store
    const r404 = await rawRequest({ port, method: "GET", path: "/api/responses/nonexistent_id" });
    assert.equal(r404.status, 404);
    assert.equal(r404.headers["cache-control"], "no-store");

    // Intermediate 202 running snapshot & duplicate 200 with NO snapshot
    const mockAp = createPausedMockSessionForTest("appr", "approval");
    const inpId = mockAp.pendingInputs[0].id;
    const seqBefore = mockAp.sequenceNumber;
    const rAcc = await rawRequest({
      port,
      method: "POST",
      path: `/api/responses/${mockAp.responseId}/answer`,
      headers: { "Content-Type": "application/json", "Idempotency-Key": "dup_test_k1" },
      body: { input_request_id: inpId, answer: { kind: "approval", decision: "approve" } },
    });
    assert.equal(rAcc.status, 202);
    assert.equal(rAcc.json.snapshot.phase, "running");
    assert.ok(rAcc.json.snapshot.sequenceNumber > seqBefore);

    const rDup = await rawRequest({
      port,
      method: "POST",
      path: `/api/responses/${mockAp.responseId}/answer`,
      headers: { "Content-Type": "application/json", "Idempotency-Key": "dup_test_k1" },
      body: { input_request_id: inpId, answer: { kind: "approval", decision: "approve" } },
    });
    assert.equal(rDup.status, 200);
    assert.equal(rDup.json.accepted, true);
    assert.equal(rDup.json.deduplicated, true);
    assert.equal(rDup.json.refreshRequired, true);
    assert.equal("snapshot" in rDup.json, false);

    // expired_input fixture keeps status:"pending" & returns 409 input_expired
    const mockExp = createPausedMockSessionForTest("exp", "expired_input");
    assert.equal(mockExp.pendingInputs[0].status, "pending");
    const rExp = await rawRequest({
      port,
      method: "POST",
      path: `/api/responses/${mockExp.responseId}/answer`,
      headers: { "Content-Type": "application/json", "Idempotency-Key": "exp_k1" },
      body: {
        input_request_id: mockExp.pendingInputs[0].id,
        answer: { kind: "answers", answers: [{ question_id: "style", selected_option_ids: ["clean"] }] },
      },
    });
    assert.equal(rExp.status, 409);
    assert.equal(rExp.json.code, "input_expired");

    // Case A HTTP: POST times out (504 uncertain); GET transitions to reconciled_resolved + tombstone (no 2nd dispatch)
    const mockA = createPausedMockSessionForTest("caseA", "case_a");
    const inpA = mockA.pendingInputs[0].id;
    const rA = await rawRequest({
      port,
      method: "POST",
      path: `/api/responses/${mockA.responseId}/answer`,
      headers: { "Content-Type": "application/json", "Idempotency-Key": "ca_http_k1" },
      body: {
        input_request_id: inpA,
        answer: { kind: "answers", answers: [{ question_id: "style", selected_option_ids: ["soft"] }] },
      },
    });
    assert.equal(rA.status, 504);
    assert.equal(s.getRecord("ca_http_k1").state, "uncertain");
    const rGetA = await rawRequest({ port, method: "GET", path: `/api/responses/${mockA.responseId}` });
    assert.equal(rGetA.status, 200);
    assert.equal(s.getRecord("ca_http_k1").state, "reconciled_resolved");

    // Failed live GET (429 / 503 / network) never updates lastReconciledAt or releases lock
    env.mockAgent = false;
    const prevKey = env.isFalKeyConfigured;
    env.isFalKeyConfigured = () => true;
    const sFail = new AnswerStateStore();
    const acq = sFail.acquire({
      idempotencyKey: "fg_k1",
      responseId: "r_fg",
      inputRequestId: "i1",
      canonicalPayloadHash: computeCanonicalAnswerHash({ kind: "approval", decision: "approve" }),
      normalizedAnswer: { kind: "approval", decision: "approve" },
      isLive: true,
      allowMockPendingSubmissionRetry: false,
    });
    sFail.markUncertain(acq.record.recordKey, acq.attemptEpoch);
    for (const err of [
      new AgentRequestError(new ApiError({ message: "429", status: 429, body: null, requestId: "r1" })),
      new AgentRequestError(new ApiError({ message: "503", status: 503, body: null, requestId: "r2" })),
      new TypeError("network down"),
    ]) {
      const fApp = await startTestApp({
        store: sFail,
        getLiveAgentOverride: () => ({ responses: { retrieve: async () => { throw err; } } }),
      });
      try {
        const rg = await rawRequest({ port: fApp.port, method: "GET", path: "/api/responses/r_fg" });
        assert.ok(rg.status >= 400);
        assert.equal(sFail.getRecord("fg_k1").lastReconciledAt, undefined);
        assert.equal(sFail.getStats().activeLocks, 1);
      } finally {
        fApp.server.close();
      }
    }
    env.isFalKeyConfigured = prevKey;
    resetMockState();
  } finally {
    env.mockAgent = prevMock;
    server.close();
  }
});

await test("mockAgent eviction honors fallbackBlocks via store.isResponseLocked & resetMockState clears timers", async () => {
  resetMockState();
  configureMockAgent({ tickDelayMs: 5000 });
  const s = new AnswerStateStore({ maxRecords: 500, maxActiveLocks: 1, maxFallbackBlocks: 10 });
  const hash = computeCanonicalAnswerHash({ kind: "approval", decision: "approve" });
  const rec = s.acquire({
    idempotencyKey: "fb_ev_1",
    responseId: "resp_fb_owner",
    inputRequestId: "iA",
    canonicalPayloadHash: hash,
    normalizedAnswer: { kind: "approval", decision: "approve" },
    isLive: true,
    allowMockPendingSubmissionRetry: false,
  });
  // Active lock cap is 1 -> cross-input target goes into fallbackBlocks
  s.markPendingSubmission(rec.record.recordKey, rec.attemptEpoch, "iB");
  assert.equal(s.getStats().fallbackBlocks, 1);
  assert.equal(s.isResponseLocked("resp_fb_owner"), true);

  // Verify mock session timer clearing doesn't throw or mutate after resetMockState
  const sess = createMockSession("timer check", undefined, "image");
  assert.ok(sess);
  const seq0 = sess.sequenceNumber;
  resetMockState();
  await sleep(100);
  assert.equal(getMockSession(sess.responseId), null);
  assert.equal(seq0, 1);
});

await test("Isolated-cwd DOTENV_CONFIG_PATH=\"\" test (synthetic marker ONLY, never repo .env)", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "creova-empty-path-"));
  const dotenvUrl = new URL("../node_modules/dotenv/config.js", import.meta.url).href;
  try {
    fs.writeFileSync(path.join(tmpDir, ".env"), "SYNTHETIC_MARKER=from_dummy_env\n", "utf8");
    const childEnv = { ...process.env, DOTENV_CONFIG_PATH: "" };
    delete childEnv.SYNTHETIC_MARKER;
    delete childEnv.DOTENV_CONFIG_OVERRIDE;
    const probe = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `await import(${JSON.stringify(dotenvUrl)}); console.log(JSON.stringify({ loaded: process.env.SYNTHETIC_MARKER === "from_dummy_env" }));`,
      ],
      { cwd: tmpDir, env: childEnv, stdio: ["ignore", "pipe", "pipe"] }
    );
    let out = "";
    probe.stdout.on("data", (d) => (out += d.toString()));
    const code = await new Promise((r) => probe.on("close", r));
    assert.equal(code, 0);
    assert.deepEqual(JSON.parse(out.trim()), { loaded: true });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    assert.equal(fs.existsSync(tmpDir), false);
  }
});

await test("Fix 1 Scenarios C/D/E/F/G: sole owner, multi-owner, self/cycle, eviction, reconciliation 503", async () => {
  let t = 10_000_000;
  const ans = { kind: "approval", decision: "approve" };
  const hash = computeCanonicalAnswerHash(ans);

  // Scenario C: sole owner deferred settles -> B becomes available
  {
    const s = new AnswerStateStore({ now: () => t, maxRecords: 5, maxActiveLocks: 1, maxFallbackBlocks: 0 });
    const a = s.acquire({ idempotencyKey: "scA", responseId: "rSC", inputRequestId: "A", canonicalPayloadHash: hash, normalizedAnswer: ans, isLive: true });
    assert.deepEqual(s.markPendingSubmission(a.record.recordKey, a.attemptEpoch, "B"), { ok: false, capacityExceeded: true });
    assert.equal(s.isResponseLocked("rSC"), true);
    assert.equal(s.markReconciledResolved(a.record.recordKey, a.attemptEpoch, "input_not_pending"), true);
    assert.equal(s.getStats().deferredProtections, 0);
    const b = s.acquire({ idempotencyKey: "scB", responseId: "rSC", inputRequestId: "B", canonicalPayloadHash: hash, normalizedAnswer: ans, isLive: true });
    assert.equal(b.kind, "acquired");
  }

  // Scenario D: multi-owner deferred A + A2 protect B -> settle A keeps B blocked -> settle A2 frees B
  {
    const s = new AnswerStateStore({ now: () => t, maxRecords: 10, maxActiveLocks: 2, maxFallbackBlocks: 0 });
    const a1 = s.acquire({ idempotencyKey: "md1", responseId: "rMD", inputRequestId: "A1", canonicalPayloadHash: hash, normalizedAnswer: ans, isLive: true });
    const a2 = s.acquire({ idempotencyKey: "md2", responseId: "rMD", inputRequestId: "A2", canonicalPayloadHash: hash, normalizedAnswer: ans, isLive: true });
    assert.equal(s.markPendingSubmission(a1.record.recordKey, a1.attemptEpoch, "B").capacityExceeded, true);
    assert.equal(s.markPendingSubmission(a2.record.recordKey, a2.attemptEpoch, "B").capacityExceeded, true);
    assert.equal(s.getStats().deferredProtections, 2);

    s.markReconciledResolved(a1.record.recordKey, a1.attemptEpoch, "input_not_pending");
    assert.equal(s.getStats().deferredProtections, 1);
    const stillBlocked = s.acquire({ idempotencyKey: "mdB1", responseId: "rMD", inputRequestId: "B", canonicalPayloadHash: hash, normalizedAnswer: ans, isLive: true });
    assert.equal(stillBlocked.kind, "error");
    assert.equal(stillBlocked.code, "pending_submission");

    s.markReconciledResolved(a2.record.recordKey, a2.attemptEpoch, "input_not_pending");
    assert.equal(s.getStats().deferredProtections, 0);
    const freed = s.acquire({ idempotencyKey: "mdB2", responseId: "rMD", inputRequestId: "B", canonicalPayloadHash: hash, normalizedAnswer: ans, isLive: true });
    assert.equal(freed.kind, "acquired");
  }

  // Scenario E: self-target A->A and cyclic A->B / B->A resolve safely with no deadlock/leak
  {
    const s = new AnswerStateStore({ now: () => t, maxRecords: 10, maxActiveLocks: 5, maxFallbackBlocks: 10 });
    const aSelf = s.acquire({ idempotencyKey: "selfA", responseId: "rSelf", inputRequestId: "A", canonicalPayloadHash: hash, normalizedAnswer: ans, isLive: true });
    assert.deepEqual(s.markPendingSubmission(aSelf.record.recordKey, aSelf.attemptEpoch, "A"), { ok: true, capacityExceeded: false });
    assert.equal(s.getStats().activeLocks, 1);
    s.markAccepted(aSelf.record.recordKey, aSelf.attemptEpoch);
    assert.equal(s.getStats().activeLocks, 0);

    const aC = s.acquire({ idempotencyKey: "cycA", responseId: "rCyc", inputRequestId: "A", canonicalPayloadHash: hash, normalizedAnswer: ans, isLive: true });
    const bC = s.acquire({ idempotencyKey: "cycB", responseId: "rCyc", inputRequestId: "B", canonicalPayloadHash: hash, normalizedAnswer: ans, isLive: true });
    assert.equal(s.markPendingSubmission(aC.record.recordKey, aC.attemptEpoch, "B").ok, true);
    assert.equal(s.markPendingSubmission(bC.record.recordKey, bC.attemptEpoch, "A").ok, true);
    assert.equal(s.getStats().fallbackBlocks, 2);
    s.markReconciledResolved(aC.record.recordKey, aC.attemptEpoch, "input_not_pending");
    assert.equal(s.getStats().fallbackBlocks, 1); // B->A block intact
    s.markReconciledResolved(bC.record.recordKey, bC.attemptEpoch, "input_not_pending");
    assert.equal(s.getStats().fallbackBlocks, 0);
    assert.equal(s.getStats().activeLocks, 0);
  }

  // Scenario F: record capacity full -> deferred owner is NOT evicted & isResponseLocked stays true
  {
    const s = new AnswerStateStore({ now: () => t, maxRecords: 1, maxActiveLocks: 1, maxFallbackBlocks: 0 });
    const d = s.acquire({ idempotencyKey: "defKeep", responseId: "rDef", inputRequestId: "A", canonicalPayloadHash: hash, normalizedAnswer: ans, isLive: true });
    s.markPendingSubmission(d.record.recordKey, d.attemptEpoch, "B");
    const overflow = s.acquire({ idempotencyKey: "other", responseId: "rOther", inputRequestId: "X", canonicalPayloadHash: hash, normalizedAnswer: ans, isLive: true });
    assert.equal(overflow.kind, "error");
    assert.equal(overflow.httpStatus, 503);
    assert.ok(s.getRecord("defKeep"));
    assert.equal(s.isResponseLocked("rDef"), true);
  }

  // Scenario G: applyReconciliation failure handling + HTTP GET 503 capacity_exceeded
  {
    const s = new AnswerStateStore({ now: () => t, maxRecords: 5, maxActiveLocks: 1, maxFallbackBlocks: 0 });
    const u = s.acquire({ idempotencyKey: "rgA", responseId: "rRG", inputRequestId: "A", canonicalPayloadHash: hash, normalizedAnswer: ans, isLive: true });
    s.markPendingSubmission(u.record.recordKey, u.attemptEpoch, "B");
    t += 1000;
    const recRes = s.applyReconciliation(
      "rRG",
      makeSnap({
        id: "rRG",
        pendingInputs: [{ id: "A", kind: "approval", status: "pending", prompt: "A" }, { id: "B", kind: "approval", status: "pending", prompt: "B" }],
        pendingSubmission: { inputRequestId: "B", action: "retry_input", error: { code: "p", message: "still" } },
      }),
      t
    );
    assert.deepEqual(recRes, { ok: false, capacityExceeded: true });
    assert.equal(s.getRecord("rgA").lastReconciledAt, undefined);
    assert.equal(s.getRecord("rgA").pendingSubmissionTargetId, "B");
    assert.equal(s.getStats().deferredProtections, 1);

    // Same via HTTP GET -> 503 capacity_exceeded
    const prevMock = env.mockAgent;
    const prevKey = env.isFalKeyConfigured;
    env.mockAgent = false;
    env.isFalKeyConfigured = () => true;
    const { server, port } = await startTestApp({
      store: s,
      getLiveAgentOverride: () => ({
        responses: {
          retrieve: async (id) => ({
            id, status: "in_progress", output: [], artifacts: [], text: "",
            pending_inputs: [{ id: "A", kind: "approval", status: "pending", prompt: "A", accepted_answers: ["approve"] }],
            fal: {
              conversation_id: "c", phase: "waiting_for_input", sequence_number: 9,
              pending_submission: { input_request_id: "B", action: "retry_input", error: { code: "p", message: "still" } },
            },
          }),
        },
      }),
    });
    try {
      const rg = await rawRequest({ port, method: "GET", path: "/api/responses/rRG" });
      assert.equal(rg.status, 503);
      assert.equal(rg.json.code, "capacity_exceeded");
      assert.equal(rg.json.refreshRequired, true);
      assert.equal(rg.json.pendingSubmission, true);
      assert.equal(rg.headers["cache-control"], "no-store");
    } finally {
      env.mockAgent = prevMock;
      env.isFalKeyConfigured = prevKey;
      server.close();
    }
  }
});

await test("Fix 2: cross-input mock retry markAccepted() releases owned target lock (sole & multi-owner) & preserves same-input accepted->pending", async () => {
  resetMockState();
  configureMockAgent({ tickDelayMs: 60 });
  const prevMock = env.mockAgent;
  env.mockAgent = true;
  let t = 12_000_000;
  const s = new AnswerStateStore({ now: () => t });
  const { server, port } = await startTestApp({ store: s });
  try {
    // 1. Real mockAgent.ts case_b_cross HTTP path: answer(A) -> pending_submission(B) -> retry(A) -> markAccepted releases B!
    const sess = createPausedMockSessionForTest("cross", "case_b_cross");
    const inpA = sess.pendingInputs[0].id;
    const inpB = sess.pendingInputs[1].id;
    const ansA = { kind: "answers", answers: [{ question_id: "style", selected_option_ids: ["soft"] }] };

    const r1 = await rawRequest({
      port,
      method: "POST",
      path: `/api/responses/${sess.responseId}/answer`,
      headers: { "Content-Type": "application/json", "Idempotency-Key": "f2_cross_k1" },
      body: { input_request_id: inpA, answer: ansA },
    });
    assert.equal(r1.status, 202);
    assert.equal(r1.json.pendingSubmission, true);
    assert.equal(s.getStats().activeLocks, 2); // A owner lock + B pending_submission_target lock

    // B is blocked before retry succeeds
    const rBlocked = await rawRequest({
      port,
      method: "POST",
      path: `/api/responses/${sess.responseId}/answer`,
      headers: { "Content-Type": "application/json", "Idempotency-Key": "f2_try_b" },
      body: { input_request_id: inpB, answer: { kind: "approval", decision: "approve" } },
    });
    assert.equal(rBlocked.status, 409);
    assert.equal(rBlocked.json.code, "pending_submission");

    // Advance mock clock past cooldown & run qualifying GET
    t += 31_000;
    const rGet = await rawRequest({ port, method: "GET", path: `/api/responses/${sess.responseId}` });
    assert.equal(rGet.status, 200);

    // Retry A -> succeeds without pending_submission -> markAccepted MUST remove A's target lock on B!
    const r2 = await rawRequest({
      port,
      method: "POST",
      path: `/api/responses/${sess.responseId}/answer`,
      headers: { "Content-Type": "application/json", "Idempotency-Key": "f2_cross_k1" },
      body: { input_request_id: inpA, answer: ansA },
    });
    assert.equal(r2.status, 202);
    assert.equal(s.getRecord("f2_cross_k1").state, "accepted");
    assert.equal(s.getRecord("f2_cross_k1").pendingSubmissionTargetId, undefined);
    assert.equal(s.getStats().activeLocks, 0);

    // B is NOW immediately available!
    const rB = await rawRequest({
      port,
      method: "POST",
      path: `/api/responses/${sess.responseId}/answer`,
      headers: { "Content-Type": "application/json", "Idempotency-Key": "f2_b_ok" },
      body: { input_request_id: inpB, answer: { kind: "approval", decision: "reject" } },
    });
    assert.equal(rB.status, 202);
    assert.equal(rB.json.snapshot.status, "cancelled");
  } finally {
    env.mockAgent = prevMock;
    server.close();
    resetMockState();
  }

  // 2. Multi-owner: A accepts while A2 independently holds fallback block on B -> B stays blocked until A2 settles
  {
    const sm = new AnswerStateStore({ now: () => t });
    const ans = { kind: "approval", decision: "approve" };
    const hash = computeCanonicalAnswerHash(ans);
    const a1 = sm.acquire({ idempotencyKey: "moA1", responseId: "rMO", inputRequestId: "A1", canonicalPayloadHash: hash, normalizedAnswer: ans, isLive: true });
    const a2 = sm.acquire({ idempotencyKey: "moA2", responseId: "rMO", inputRequestId: "A2", canonicalPayloadHash: hash, normalizedAnswer: ans, isLive: true });
    sm.markPendingSubmission(a1.record.recordKey, a1.attemptEpoch, "B"); // active target lock owned by A1
    sm.markPendingSubmission(a2.record.recordKey, a2.attemptEpoch, "B"); // fallback block owned by A2
    sm.markAccepted(a1.record.recordKey, a1.attemptEpoch);
    assert.equal(sm.getStats().activeLocks, 1); // only A2's own lock remains
    assert.equal(sm.getStats().fallbackBlocks, 1); // A2's block on B remains!
    const blockedByA2 = sm.acquire({ idempotencyKey: "moB1", responseId: "rMO", inputRequestId: "B", canonicalPayloadHash: hash, normalizedAnswer: ans, isLive: true });
    assert.equal(blockedByA2.kind, "error");
    assert.equal(blockedByA2.code, "pending_submission");
    sm.markAccepted(a2.record.recordKey, a2.attemptEpoch);
    assert.equal(sm.getStats().fallbackBlocks, 0);
    const freed = sm.acquire({ idempotencyKey: "moB2", responseId: "rMO", inputRequestId: "B", canonicalPayloadHash: hash, normalizedAnswer: ans, isLive: true });
    assert.equal(freed.kind, "acquired");
  }
});

await test("Fix 3: Cache-Control no-store on all GET /api errors, absent on / and /assets/*, SSE preserved", async () => {
  resetMockState();
  const prevMock = env.mockAgent;
  const prevKey = env.isFalKeyConfigured;

  // Isolated app in mock mode for 200 / 400 / 404 / unknown /api/* / malformed URI / SSE / / / /assets/*
  env.mockAgent = true;
  const { server: sMock, port: pMock } = await startTestApp({ store: new AnswerStateStore() });
  try {
    const rHealth = await rawRequest({ port: pMock, method: "GET", path: "/api/health" });
    assert.equal(rHealth.status, 200);
    assert.equal(rHealth.headers["cache-control"], "no-store");

    const r400 = await rawRequest({ port: pMock, method: "GET", path: "/api/responses/bad%2Fid" });
    assert.equal(r400.status, 400);
    assert.equal(r400.headers["cache-control"], "no-store");

    const r404 = await rawRequest({ port: pMock, method: "GET", path: "/api/responses/does_not_exist" });
    assert.equal(r404.status, 404);
    assert.equal(r404.headers["cache-control"], "no-store");

    const rUnknown = await rawRequest({ port: pMock, method: "GET", path: "/api/unknown-route" });
    assert.equal(rUnknown.status, 404);
    assert.equal(rUnknown.headers["cache-control"], "no-store");

    const rMalformed = await rawRequest({ port: pMock, method: "GET", path: "/api/responses/%E0%A4%A" });
    assert.ok(rMalformed.status >= 400);
    assert.equal(rMalformed.headers["cache-control"], "no-store");

    // Non-API negative tests: / and /assets/* MUST NOT have no-store
    const rIdx = await rawRequest({ port: pMock, method: "GET", path: "/" });
    assert.equal(rIdx.status, 200);
    assert.ok(!(rIdx.headers["cache-control"] ?? "").includes("no-store"));

    const assetsDir = path.resolve(process.cwd(), "dist", "assets");
    const jsAsset = fs.readdirSync(assetsDir).find((f) => f.endsWith(".js"));
    assert.ok(jsAsset);
    const rAsset = await rawRequest({ port: pMock, method: "GET", path: `/assets/${jsAsset}` });
    assert.equal(rAsset.status, 200);
    assert.ok(!(rAsset.headers["cache-control"] ?? "").includes("no-store"));

    // SSE compatibility: /stream preserves no-cache, no-transform
    const sess = createPausedMockSessionForTest("sse", "approval");
    const rSse = await rawRequest({ port: pMock, method: "GET", path: `/api/responses/${sess.responseId}/stream` });
    assert.equal(rSse.status, 200);
    assert.equal(rSse.headers["cache-control"], "no-cache, no-transform");
  } finally {
    sMock.close();
    resetMockState();
  }

  // Missing-key 503 GET -> no-store
  env.mockAgent = false;
  env.isFalKeyConfigured = () => false;
  const { server: sNoKey, port: pNoKey } = await startTestApp({ store: new AnswerStateStore() });
  try {
    const r503 = await rawRequest({ port: pNoKey, method: "GET", path: "/api/responses/r1" });
    assert.equal(r503.status, 503);
    assert.equal(r503.json.code, "missing_api_key");
    assert.equal(r503.headers["cache-control"], "no-store");
  } finally {
    sNoKey.close();
  }

  // Upstream GET error 502 -> no-store + isolated GET 429 rate-limit -> no-store
  env.isFalKeyConfigured = () => true;
  const { server: sUp, port: pUp } = await startTestApp({
    store: new AnswerStateStore(),
    getLiveAgentOverride: () => ({
      responses: {
        retrieve: async () => {
          throw new AgentRequestError(new ApiError({ message: "503", status: 503, body: null, requestId: "r" }));
        },
      },
    }),
  });
  try {
    const rUp = await rawRequest({ port: pUp, method: "GET", path: "/api/responses/r1" });
    assert.equal(rUp.status, 502);
    assert.equal(rUp.headers["cache-control"], "no-store");
  } finally {
    sUp.close();
  }

  // Isolated app for GET 429 (120 allowed, 121st is 429 with Cache-Control: no-store)
  env.mockAgent = true;
  const { server: sRl, port: pRl } = await startTestApp({ store: new AnswerStateStore() });
  try {
    let lastStatus = 0;
    let lastCc = "";
    for (let i = 0; i < 121; i++) {
      const r = await rawRequest({ port: pRl, method: "GET", path: "/api/responses/rl_miss" });
      lastStatus = r.status;
      lastCc = r.headers["cache-control"] ?? "";
    }
    assert.equal(lastStatus, 429);
    assert.equal(lastCc, "no-store");
  } finally {
    sRl.close();
    env.mockAgent = prevMock;
    env.isFalKeyConfigured = prevKey;
  }
});

await test("§7 Store-wide attemptEpoch: eviction/expiry + same-key recreation never collides with stale callbacks", async () => {
  let t = 20_000_000;
  const s = new AnswerStateStore({ now: () => t, retentionMs: 1_000 });
  const ans = { kind: "approval", decision: "approve" };
  const hash = computeCanonicalAnswerHash(ans);

  // 1. Old operation begins on K with epoch1
  const oldOp = s.acquire({
    idempotencyKey: "ep_same",
    responseId: "rEp",
    inputRequestId: "i1",
    canonicalPayloadHash: hash,
    normalizedAnswer: ans,
    isLive: true,
  });
  assert.equal(oldOp.kind, "acquired");
  const oldEpoch = oldOp.attemptEpoch;
  s.markUncertain(oldOp.record.recordKey, oldEpoch);

  // 2. Advance past retentionMs so old record expires and is evicted on next call
  t += 2_000;
  const newOp = s.acquire({
    idempotencyKey: "ep_same",
    responseId: "rEp",
    inputRequestId: "i1",
    canonicalPayloadHash: hash,
    normalizedAnswer: ans,
    isLive: true,
  });
  assert.equal(newOp.kind, "acquired");
  assert.equal(newOp.isRetry, false); // recreated fresh record!
  assert.ok(newOp.attemptEpoch > oldEpoch, `Expected new epoch > ${oldEpoch}, got ${newOp.attemptEpoch}`);

  // 3. Old operation settles with oldEpoch -> ALL mutators MUST reject and leave new record intact
  assert.equal(s.markAccepted(oldOp.record.recordKey, oldEpoch), false);
  assert.deepEqual(s.markPendingSubmission(oldOp.record.recordKey, oldEpoch, "i2"), {
    ok: false,
    capacityExceeded: false,
  });
  assert.equal(s.markUncertain(oldOp.record.recordKey, oldEpoch), false);
  assert.deepEqual(s.handleDefiniteRejection(oldOp.record.recordKey, oldEpoch, "uncertain"), {
    lockRetained: false,
  });
  assert.equal(s.markReconciledResolved(oldOp.record.recordKey, oldEpoch, "input_not_pending"), false);

  const cur = s.getRecord("ep_same");
  assert.equal(cur.state, "in_flight");
  assert.equal(cur.attemptEpoch, newOp.attemptEpoch);
  assert.equal(s.getStats().activeLocks, 1);
  assert.equal(s.getStats().tombstones, 0);
  assert.equal(s.getStats().fallbackBlocks, 0);
  assert.equal(s.getStats().deferredProtections, 0);
});

await test("Deferred protection: independent own/target flags, retargeting, retries, eviction, HTTP 503, and TTL expiry", async () => {
  const ans = { kind: "approval", decision: "approve" };
  const hash = computeCanonicalAnswerHash(ans);

  // 1 & 6 & 8: Own-input deferred protection via accepted->pending_submission persists across repeated GETs,
  // blocks new keys even after unrelated lock release, avoids double-count, and clears cleanly once resolved.
  {
    let t = 30_000_000;
    const s = new AnswerStateStore({ now: () => t, maxRecords: 5, maxActiveLocks: 1, maxFallbackBlocks: 0 });
    const a = s.acquire({
      idempotencyKey: "own_def_a",
      responseId: "rOwnDef",
      inputRequestId: "inpA",
      canonicalPayloadHash: hash,
      normalizedAnswer: ans,
      isLive: true,
    });
    assert.equal(a.kind, "acquired");
    assert.equal(s.markAccepted(a.record.recordKey, a.attemptEpoch), true);
    assert.equal(s.getStats().tombstones, 1);

    // Occupy sole active lock with unrelated C
    const c = s.acquire({
      idempotencyKey: "own_def_c",
      responseId: "rUnrel",
      inputRequestId: "inpC",
      canonicalPayloadHash: hash,
      normalizedAnswer: ans,
      isLive: true,
    });
    assert.equal(c.kind, "acquired");

    // accepted -> pending_submission (self-target inpA) under dual saturation
    t += 1_000;
    const rec1 = s.applyReconciliation(
      "rOwnDef",
      makeSnap({
        id: "rOwnDef",
        sequenceNumber: 3,
        pendingInputs: [{ id: "inpA", kind: "approval", status: "pending", prompt: "A" }],
        pendingSubmission: { inputRequestId: "inpA", action: "retry_input", error: { code: "p", message: "pending" } },
      }),
      t
    );
    assert.deepEqual(rec1, { ok: false, capacityExceeded: true });
    assert.equal(s.getStats().tombstones, 0);
    assert.equal(s.getRecord("own_def_a").state, "pending_submission");
    assert.equal(s.getRecord("own_def_a").ownProtectionDeferred, true);
    assert.equal(s.getRecord("own_def_a").targetProtectionDeferred, undefined);
    assert.equal(s.getStats().deferredProtections, 1);
    assert.equal(s.getRecord("own_def_a").lastReconciledAt, undefined);

    // Second GET while STILL saturated MUST NOT clear ownProtectionDeferred or advance reconcile metadata!
    t += 1_000;
    const rec2 = s.applyReconciliation(
      "rOwnDef",
      makeSnap({
        id: "rOwnDef",
        sequenceNumber: 4,
        pendingInputs: [{ id: "inpA", kind: "approval", status: "pending", prompt: "A" }],
        pendingSubmission: { inputRequestId: "inpA", action: "retry_input", error: { code: "p", message: "pending" } },
      }),
      t
    );
    assert.deepEqual(rec2, { ok: false, capacityExceeded: true });
    assert.equal(s.getRecord("own_def_a").ownProtectionDeferred, true);
    assert.equal(s.getRecord("own_def_a").targetProtectionDeferred, undefined);
    assert.equal(s.getStats().deferredProtections, 1);
    assert.equal(s.getRecord("own_def_a").lastReconciledAt, undefined);
    assert.equal(s.getRecord("own_def_a").reconcileStartedAt, undefined);
    assert.equal(s.getRecord("own_def_a").reconcileFinishedAt, undefined);
    assert.equal(s.getRecord("own_def_a").reconciledSequenceNumber, undefined);

    // GET where pending_submission disappeared while inpA still pending and STILL saturated -> keeps own deferred!
    t += 1_000;
    const recClearedSat = s.applyReconciliation(
      "rOwnDef",
      makeSnap({
        id: "rOwnDef",
        sequenceNumber: 5,
        pendingInputs: [{ id: "inpA", kind: "approval", status: "pending", prompt: "A" }],
        pendingSubmission: null,
      }),
      t
    );
    assert.deepEqual(recClearedSat, { ok: false, capacityExceeded: true });
    assert.equal(s.getRecord("own_def_a").ownProtectionDeferred, true);
    assert.equal(s.getRecord("own_def_a").lastReconciledAt, undefined);

    // HTTP GET 503 capacity_exceeded contract on own-deferred record
    const prevMock = env.mockAgent;
    const prevKey = env.isFalKeyConfigured;
    env.mockAgent = false;
    env.isFalKeyConfigured = () => true;
    const { server, port } = await startTestApp({
      store: s,
      getLiveAgentOverride: () => ({
        responses: {
          retrieve: async (id) => ({
            id,
            status: "in_progress",
            output: [],
            artifacts: [],
            text: "",
            pending_inputs: [{ id: "inpA", kind: "approval", status: "pending", prompt: "A", accepted_answers: ["approve"] }],
            fal: {
              conversation_id: "c",
              phase: "waiting_for_input",
              sequence_number: 6,
              pending_submission: { input_request_id: "inpA", action: "retry_input", error: { code: "p", message: "pending" } },
            },
          }),
        },
      }),
    });
    try {
      const rg = await rawRequest({ port, method: "GET", path: "/api/responses/rOwnDef" });
      assert.equal(rg.status, 503);
      assert.equal(rg.json.code, "capacity_exceeded");
      assert.equal(rg.json.refreshRequired, true);
      assert.equal(rg.json.pendingSubmission, true);
      assert.equal(rg.headers["cache-control"], "no-store");
    } finally {
      env.mockAgent = prevMock;
      env.isFalKeyConfigured = prevKey;
      server.close();
    }

    // Release unrelated C -> active lock pool has space, new key on inpA MUST STILL be blocked!
    s.markAccepted(c.record.recordKey, c.attemptEpoch);
    assert.equal(s.getStats().activeLocks, 0);
    const newKeyA = s.acquire({
      idempotencyKey: "own_def_a_new",
      responseId: "rOwnDef",
      inputRequestId: "inpA",
      canonicalPayloadHash: hash,
      normalizedAnswer: ans,
      isLive: true,
    });
    assert.equal(newKeyA.kind, "error");
    assert.equal(newKeyA.httpStatus, 409);
    assert.equal(newKeyA.code, "pending_submission");
    assert.equal(newKeyA.pendingSubmission, true);

    // 4: Same-key live retry blocked; mock retry enforces cooldown + qualifying GET + succeeds!
    const liveSameKey = s.acquire({
      idempotencyKey: "own_def_a",
      responseId: "rOwnDef",
      inputRequestId: "inpA",
      canonicalPayloadHash: hash,
      normalizedAnswer: ans,
      isLive: true,
      allowMockPendingSubmissionRetry: true,
    });
    assert.equal(liveSameKey.kind, "error");
    assert.equal(liveSameKey.code, "pending_submission");

    const mockBeforeCool = s.acquire({
      idempotencyKey: "own_def_a",
      responseId: "rOwnDef",
      inputRequestId: "inpA",
      canonicalPayloadHash: hash,
      normalizedAnswer: ans,
      isLive: false,
      allowMockPendingSubmissionRetry: true,
    });
    assert.equal(mockBeforeCool.kind, "error");
    assert.equal(mockBeforeCool.code, "pending_submission");
    assert.ok(mockBeforeCool.retryAfterSeconds > 0);

    // Past cooldown, BEFORE qualifying GET -> reconciliationRequired: true
    t += 31_000;
    const mockBeforeGet = s.acquire({
      idempotencyKey: "own_def_a",
      responseId: "rOwnDef",
      inputRequestId: "inpA",
      canonicalPayloadHash: hash,
      normalizedAnswer: ans,
      isLive: false,
      allowMockPendingSubmissionRetry: true,
    });
    assert.equal(mockBeforeGet.kind, "error");
    assert.equal(mockBeforeGet.code, "pending_submission");
    assert.equal(mockBeforeGet.reconciliationRequired, true);

    // Qualifying GET now succeeds (capacity available), installs own lock, clears ownProtectionDeferred, advances metadata
    const recOk = s.applyReconciliation(
      "rOwnDef",
      makeSnap({
        id: "rOwnDef",
        sequenceNumber: 7,
        pendingInputs: [{ id: "inpA", kind: "approval", status: "pending", prompt: "A" }],
        pendingSubmission: { inputRequestId: "inpA", action: "retry_input", error: { code: "p", message: "pending" } },
      }),
      t
    );
    assert.deepEqual(recOk, { ok: true, capacityExceeded: false });
    assert.equal(s.getRecord("own_def_a").ownProtectionDeferred, undefined);
    assert.equal(s.getRecord("own_def_a").targetProtectionDeferred, undefined);
    assert.equal(s.getStats().deferredProtections, 0);
    assert.equal(s.getRecord("own_def_a").lastReconciledAt, t);
    assert.equal(s.getRecord("own_def_a").reconciledSequenceNumber, 7);

    // Mock same-key retry now succeeds
    const mockRetryOk = s.acquire({
      idempotencyKey: "own_def_a",
      responseId: "rOwnDef",
      inputRequestId: "inpA",
      canonicalPayloadHash: hash,
      normalizedAnswer: ans,
      isLive: false,
      allowMockPendingSubmissionRetry: true,
    });
    assert.equal(mockRetryOk.kind, "acquired");
    assert.equal(mockRetryOk.isRetry, true);
    assert.equal(mockRetryOk.priorState, "pending_submission");
    assert.equal(s.markAccepted(mockRetryOk.record.recordKey, mockRetryOk.attemptEpoch), true);
    assert.equal(s.getStats().activeLocks, 0);
    assert.equal(s.getStats().deferredProtections, 0);
  }

  // 4b: Mock same-key retry with own fallback block & NO active-lock capacity fails 503 without mutating state/epoch;
  //     and retrying an uncertain input protected as another owner's deferred target returns 409 pending_submission.
  {
    let t = 31_000_000;
    const s = new AnswerStateStore({ now: () => t, maxRecords: 5, maxActiveLocks: 1, maxFallbackBlocks: 1 });
    const a = s.acquire({
      idempotencyKey: "mr_a",
      responseId: "rMR",
      inputRequestId: "inpA",
      canonicalPayloadHash: hash,
      normalizedAnswer: ans,
      isLive: false,
    });
    s.markAccepted(a.record.recordKey, a.attemptEpoch);
    const c = s.acquire({
      idempotencyKey: "mr_c",
      responseId: "rMR_other",
      inputRequestId: "inpC",
      canonicalPayloadHash: hash,
      normalizedAnswer: ans,
      isLive: false,
    });
    assert.equal(c.kind, "acquired");
    assert.deepEqual(
      s.applyReconciliation(
        "rMR",
        makeSnap({
          id: "rMR",
          pendingInputs: [{ id: "inpA", kind: "approval", status: "pending", prompt: "A" }],
          pendingSubmission: { inputRequestId: "inpA", action: "retry_input", error: { code: "p", message: "p" } },
        }),
        t
      ),
      { ok: true, capacityExceeded: false }
    );
    assert.equal(s.getStats().fallbackBlocks, 1);
    t += 31_000;
    assert.deepEqual(
      s.applyReconciliation(
        "rMR",
        makeSnap({
          id: "rMR",
          pendingInputs: [{ id: "inpA", kind: "approval", status: "pending", prompt: "A" }],
          pendingSubmission: { inputRequestId: "inpA", action: "retry_input", error: { code: "p", message: "p" } },
        }),
        t
      ),
      { ok: true, capacityExceeded: false }
    );
    const epochBefore = s.getRecord("mr_a").attemptEpoch;
    const updatedBefore = s.getRecord("mr_a").updatedAt;
    const retry503 = s.acquire({
      idempotencyKey: "mr_a",
      responseId: "rMR",
      inputRequestId: "inpA",
      canonicalPayloadHash: hash,
      normalizedAnswer: ans,
      isLive: false,
      allowMockPendingSubmissionRetry: true,
    });
    assert.equal(retry503.kind, "error");
    assert.equal(retry503.httpStatus, 503);
    assert.equal(retry503.code, "capacity_exceeded");
    assert.equal(s.getRecord("mr_a").state, "pending_submission");
    assert.equal(s.getRecord("mr_a").attemptEpoch, epochBefore);
    assert.equal(s.getRecord("mr_a").updatedAt, updatedBefore);

    // Uncertain input retry blocked when another owner holds deferred target protection on that input
    const sTgt = new AnswerStateStore({ now: () => t, maxRecords: 5, maxActiveLocks: 2, maxFallbackBlocks: 0 });
    const bUnc = sTgt.acquire({
      idempotencyKey: "b_unc",
      responseId: "rTgt",
      inputRequestId: "inpB",
      canonicalPayloadHash: hash,
      normalizedAnswer: ans,
      isLive: true,
    });
    sTgt.markUncertain(bUnc.record.recordKey, bUnc.attemptEpoch);
    const ownA = sTgt.acquire({
      idempotencyKey: "own_a",
      responseId: "rTgt",
      inputRequestId: "inpA",
      canonicalPayloadHash: hash,
      normalizedAnswer: ans,
      isLive: true,
    });
    assert.deepEqual(sTgt.markPendingSubmission(ownA.record.recordKey, ownA.attemptEpoch, "inpB"), {
      ok: false,
      capacityExceeded: true,
    });
    assert.equal(sTgt.getRecord("own_a").targetProtectionDeferred, true);
    t += 31_000;
    const retryBlockedByOther = sTgt.acquire({
      idempotencyKey: "b_unc",
      responseId: "rTgt",
      inputRequestId: "inpB",
      canonicalPayloadHash: hash,
      normalizedAnswer: ans,
      isLive: true,
    });
    assert.equal(retryBlockedByOther.kind, "error");
    assert.equal(retryBlockedByOther.httpStatus, 409);
    assert.equal(retryBlockedByOther.code, "pending_submission");
  }

  // 3a: Independent installation — target installs concretely while own remains deferred
  {
    let t = 32_000_000;
    const s = new AnswerStateStore({ now: () => t, maxRecords: 10, maxActiveLocks: 3, maxFallbackBlocks: 0 });
    const a1 = s.acquire({
      idempotencyKey: "d3a_a1",
      responseId: "rD3a",
      inputRequestId: "inpA",
      canonicalPayloadHash: hash,
      normalizedAnswer: ans,
      isLive: true,
    });
    s.markAccepted(a1.record.recordKey, a1.attemptEpoch);

    const a2 = s.acquire({
      idempotencyKey: "d3a_a2",
      responseId: "rD3a",
      inputRequestId: "inpB",
      canonicalPayloadHash: hash,
      normalizedAnswer: ans,
      isLive: true,
    });
    assert.equal(s.markPendingSubmission(a2.record.recordKey, a2.attemptEpoch, "inpA").ok, true); // slot 1 (B) + slot 2 (target A)
    const d = s.acquire({
      idempotencyKey: "d3a_d",
      responseId: "rD3a_other",
      inputRequestId: "inpD",
      canonicalPayloadHash: hash,
      normalizedAnswer: ans,
      isLive: true,
    }); // slot 3 (FULL)
    assert.equal(d.kind, "acquired");

    // A1 accepted -> pending_submission(inpA): inpA contended by A2 & fallback 0 -> ownProtectionDeferred=true
    t += 1_000;
    const rOwn = s.applyReconciliation(
      "rD3a",
      makeSnap({
        id: "rD3a",
        pendingInputs: [{ id: "inpA", kind: "approval", status: "pending", prompt: "A" }],
        pendingSubmission: { inputRequestId: "inpA", action: "retry_input", error: { code: "p", message: "p" } },
      }),
      t
    );
    assert.deepEqual(rOwn, { ok: false, capacityExceeded: true });
    assert.equal(s.getRecord("d3a_a1").ownProtectionDeferred, true);
    assert.equal(s.getRecord("d3a_a1").targetProtectionDeferred, undefined);

    // Free D (1 lock slot free; A2 still holds target lock on inpA!)
    s.markAccepted(d.record.recordKey, d.attemptEpoch);

    // Retarget A1 -> inpC: target inpC acquires concrete lock, own inpA stays deferred!
    const retarget = s.markPendingSubmission(a1.record.recordKey, s.getRecord("d3a_a1").attemptEpoch, "inpC");
    assert.deepEqual(retarget, { ok: false, capacityExceeded: true });
    assert.equal(s.getRecord("d3a_a1").ownProtectionDeferred, true);
    assert.equal(s.getRecord("d3a_a1").targetProtectionDeferred, undefined);
    assert.equal(s.getStats().deferredProtections, 1);

    // Settle A2 (releases A2's target lock on inpA) -> new key on inpA MUST STILL be blocked!
    s.markAccepted(a2.record.recordKey, a2.attemptEpoch);
    const blockedA = s.acquire({
      idempotencyKey: "d3a_new_a",
      responseId: "rD3a",
      inputRequestId: "inpA",
      canonicalPayloadHash: hash,
      normalizedAnswer: ans,
      isLive: true,
    });
    assert.equal(blockedA.kind, "error");
    assert.equal(blockedA.code, "pending_submission");
  }

  // 3b: Independent installation — own installs concretely while target remains deferred
  {
    let t = 33_000_000;
    const s = new AnswerStateStore({ now: () => t, maxRecords: 10, maxActiveLocks: 3, maxFallbackBlocks: 0 });
    const a1 = s.acquire({
      idempotencyKey: "d3b_a1",
      responseId: "rD3b",
      inputRequestId: "inpA",
      canonicalPayloadHash: hash,
      normalizedAnswer: ans,
      isLive: true,
    });
    s.markAccepted(a1.record.recordKey, a1.attemptEpoch);

    const c = s.acquire({
      idempotencyKey: "d3b_c",
      responseId: "rD3b",
      inputRequestId: "inpC",
      canonicalPayloadHash: hash,
      normalizedAnswer: ans,
      isLive: true,
    }); // slot 1 (contends inpC)
    const a2 = s.acquire({
      idempotencyKey: "d3b_a2",
      responseId: "rD3b",
      inputRequestId: "inpB",
      canonicalPayloadHash: hash,
      normalizedAnswer: ans,
      isLive: true,
    }); // slot 2
    assert.equal(s.markPendingSubmission(a2.record.recordKey, a2.attemptEpoch, "inpA").ok, true); // slot 3 (contends inpA)

    t += 1_000;
    s.applyReconciliation(
      "rD3b",
      makeSnap({
        id: "rD3b",
        pendingInputs: [{ id: "inpA", kind: "approval", status: "pending", prompt: "A" }],
        pendingSubmission: { inputRequestId: "inpA", action: "retry_input", error: { code: "p", message: "p" } },
      }),
      t
    );
    assert.equal(s.getRecord("d3b_a1").ownProtectionDeferred, true);

    // Retarget A1 -> inpC while both inpA (by A2) and inpC (by C) are contended & fallback=0
    const bothDef = s.markPendingSubmission(a1.record.recordKey, s.getRecord("d3b_a1").attemptEpoch, "inpC");
    assert.deepEqual(bothDef, { ok: false, capacityExceeded: true });
    assert.equal(s.getRecord("d3b_a1").ownProtectionDeferred, true);
    assert.equal(s.getRecord("d3b_a1").targetProtectionDeferred, true);
    assert.equal(s.getStats().deferredProtections, 1); // deduplicated per owner!

    // Settle A2 -> inpA is now free & 2 lock slots open; C still contends inpC!
    s.markAccepted(a2.record.recordKey, a2.attemptEpoch);
    t += 1_000;
    const recRes = s.applyReconciliation(
      "rD3b",
      makeSnap({
        id: "rD3b",
        sequenceNumber: 10,
        pendingInputs: [
          { id: "inpA", kind: "approval", status: "pending", prompt: "A" },
          { id: "inpC", kind: "approval", status: "pending", prompt: "C" },
        ],
        pendingSubmission: { inputRequestId: "inpC", action: "retry_input", error: { code: "p", message: "p" } },
      }),
      t
    );
    assert.deepEqual(recRes, { ok: false, capacityExceeded: true });
    assert.equal(s.getRecord("d3b_a1").ownProtectionDeferred, undefined); // own installed!
    assert.equal(s.getRecord("d3b_a1").targetProtectionDeferred, true); // target STILL deferred!
    assert.equal(s.getStats().deferredProtections, 1);
    assert.equal(s.getRecord("d3b_a1").lastReconciledAt, undefined);

    // Release C -> inpC MUST remain blocked by A1's targetProtectionDeferred!
    s.handleDefiniteRejection(c.record.recordKey, c.attemptEpoch, null);
    const blockedC = s.acquire({
      idempotencyKey: "d3b_new_c",
      responseId: "rD3b",
      inputRequestId: "inpC",
      canonicalPayloadHash: hash,
      normalizedAnswer: ans,
      isLive: true,
    });
    assert.equal(blockedC.kind, "error");
    assert.equal(blockedC.code, "pending_submission");
  }

  // 5: Retargeting B1 -> B2 preserves own deferred protection & other owner's B1 protection; sole B1 releases
  {
    let t = 34_000_000;
    const s = new AnswerStateStore({ now: () => t, maxRecords: 10, maxActiveLocks: 2, maxFallbackBlocks: 0 });
    const a1 = s.acquire({
      idempotencyKey: "rt_a1",
      responseId: "rRT",
      inputRequestId: "A1",
      canonicalPayloadHash: hash,
      normalizedAnswer: ans,
      isLive: true,
    });
    s.markAccepted(a1.record.recordKey, a1.attemptEpoch);
    const a2 = s.acquire({
      idempotencyKey: "rt_a2",
      responseId: "rRT",
      inputRequestId: "A2",
      canonicalPayloadHash: hash,
      normalizedAnswer: ans,
      isLive: true,
    });
    const holder = s.acquire({
      idempotencyKey: "rt_h",
      responseId: "rRT_other",
      inputRequestId: "H",
      canonicalPayloadHash: hash,
      normalizedAnswer: ans,
      isLive: true,
    });
    assert.equal(holder.kind, "acquired");

    // A1 accepted -> pending_submission(A1) with ownProtectionDeferred=true
    s.applyReconciliation(
      "rRT",
      makeSnap({
        id: "rRT",
        pendingInputs: [{ id: "A1", kind: "approval", status: "pending", prompt: "A1" }],
        pendingSubmission: { inputRequestId: "A1", action: "retry_input", error: { code: "p", message: "p" } },
      }),
      t
    );
    assert.equal(s.getRecord("rt_a1").ownProtectionDeferred, true);
    assert.equal(s.markPendingSubmission(a1.record.recordKey, s.getRecord("rt_a1").attemptEpoch, "B1").capacityExceeded, true);
    assert.equal(s.markPendingSubmission(a2.record.recordKey, a2.attemptEpoch, "B1").capacityExceeded, true);

    // Retarget A1 from B1 -> B2
    assert.equal(s.markPendingSubmission(a1.record.recordKey, s.getRecord("rt_a1").attemptEpoch, "B2").capacityExceeded, true);
    assert.equal(s.getRecord("rt_a1").ownProtectionDeferred, true);
    assert.equal(s.getRecord("rt_a1").pendingSubmissionTargetId, "B2");
    // A1 own still blocked, B1 still blocked by A2, B2 blocked by A1!
    for (const [k, inp] of [["chk_a1", "A1"], ["chk_b1", "B1"], ["chk_b2", "B2"]]) {
      const res = s.acquire({
        idempotencyKey: k,
        responseId: "rRT",
        inputRequestId: inp,
        canonicalPayloadHash: hash,
        normalizedAnswer: ans,
        isLive: true,
      });
      assert.equal(res.kind, "error", `${inp} must remain blocked`);
      assert.equal(res.code, "pending_submission");
    }

    // Sole-owner concrete retarget B1 -> B2 releases B1 immediately
    const s2 = new AnswerStateStore({ now: () => t, maxRecords: 10, maxActiveLocks: 10, maxFallbackBlocks: 10 });
    const so = s2.acquire({
      idempotencyKey: "so_a",
      responseId: "rSO",
      inputRequestId: "A",
      canonicalPayloadHash: hash,
      normalizedAnswer: ans,
      isLive: true,
    });
    assert.equal(s2.markPendingSubmission(so.record.recordKey, so.attemptEpoch, "B1").ok, true);
    assert.equal(s2.markPendingSubmission(so.record.recordKey, so.attemptEpoch, "B2").ok, true);
    assert.equal(
      s2.acquire({
        idempotencyKey: "so_b1",
        responseId: "rSO",
        inputRequestId: "B1",
        canonicalPayloadHash: hash,
        normalizedAnswer: ans,
        isLive: true,
      }).kind,
      "acquired"
    );
    // Reconciliation switching B2 -> A (self-target) releases obsolete B2 target lock
    t += 1_000;
    assert.deepEqual(
      s2.applyReconciliation(
        "rSO",
        makeSnap({
          id: "rSO",
          pendingInputs: [{ id: "A", kind: "approval", status: "pending", prompt: "A" }],
          pendingSubmission: { inputRequestId: "A", action: "retry_input", error: { code: "p", message: "p" } },
        }),
        t
      ),
      { ok: true, capacityExceeded: false }
    );
    assert.equal(s2.getRecord("so_a").pendingSubmissionTargetId, "A");
    assert.equal(
      s2.acquire({
        idempotencyKey: "so_b2",
        responseId: "rSO",
        inputRequestId: "B2",
        canonicalPayloadHash: hash,
        normalizedAnswer: ans,
        isLive: true,
      }).kind,
      "acquired"
    );
  }

  // 7: Multi-owner resolution — settling A1 releases only A1; A2's own & target protections remain effective
  {
    let t = 35_000_000;
    const s = new AnswerStateStore({ now: () => t, maxRecords: 10, maxActiveLocks: 1, maxFallbackBlocks: 0 });
    const a1 = s.acquire({
      idempotencyKey: "mo_d1",
      responseId: "rMOD",
      inputRequestId: "A1",
      canonicalPayloadHash: hash,
      normalizedAnswer: ans,
      isLive: true,
    });
    s.markAccepted(a1.record.recordKey, a1.attemptEpoch);
    const a2 = s.acquire({
      idempotencyKey: "mo_d2",
      responseId: "rMOD",
      inputRequestId: "A2",
      canonicalPayloadHash: hash,
      normalizedAnswer: ans,
      isLive: true,
    });
    s.markAccepted(a2.record.recordKey, a2.attemptEpoch);
    const blocker = s.acquire({
      idempotencyKey: "mo_blk",
      responseId: "rMOD_blk",
      inputRequestId: "X",
      canonicalPayloadHash: hash,
      normalizedAnswer: ans,
      isLive: true,
    });
    assert.equal(blocker.kind, "acquired");

    s.applyReconciliation(
      "rMOD",
      makeSnap({
        id: "rMOD",
        pendingInputs: [{ id: "A1", kind: "approval", status: "pending", prompt: "A1" }],
        pendingSubmission: { inputRequestId: "A1", action: "retry_input", error: { code: "p", message: "p" } },
      }),
      t
    );
    s.applyReconciliation(
      "rMOD",
      makeSnap({
        id: "rMOD",
        pendingInputs: [{ id: "A2", kind: "approval", status: "pending", prompt: "A2" }],
        pendingSubmission: { inputRequestId: "A2", action: "retry_input", error: { code: "p", message: "p" } },
      }),
      t
    );
    s.markPendingSubmission(a1.record.recordKey, s.getRecord("mo_d1").attemptEpoch, "B");
    s.markPendingSubmission(a2.record.recordKey, s.getRecord("mo_d2").attemptEpoch, "B");
    assert.equal(s.getStats().deferredProtections, 2); // deduplicated (not 4!)

    // Settle A1 -> A2's own input AND target B remain blocked!
    s.markAccepted(a1.record.recordKey, s.getRecord("mo_d1").attemptEpoch);
    assert.equal(s.getStats().deferredProtections, 1);
    s.markAccepted(blocker.record.recordKey, blocker.attemptEpoch); // free lock slot
    for (const [k, inp] of [["mo_chk_a2", "A2"], ["mo_chk_b", "B"]]) {
      const blocked = s.acquire({
        idempotencyKey: k,
        responseId: "rMOD",
        inputRequestId: inp,
        canonicalPayloadHash: hash,
        normalizedAnswer: ans,
        isLive: true,
      });
      assert.equal(blocked.kind, "error", `${inp} must remain blocked by A2`);
      assert.equal(blocked.code, "pending_submission");
    }

    // Settle A2 -> B is finally available & deferredProtections === 0
    s.markReconciledResolved(a2.record.recordKey, s.getRecord("mo_d2").attemptEpoch, "input_not_pending");
    assert.equal(s.getStats().deferredProtections, 0);
    assert.equal(
      s.acquire({
        idempotencyKey: "mo_free_b",
        responseId: "rMOD",
        inputRequestId: "B",
        canonicalPayloadHash: hash,
        normalizedAnswer: ans,
        isLive: true,
      }).kind,
      "acquired"
    );
  }

  // 9 & 10: Eviction + isResponseLocked() + mock 101-session eviction + TTL expiry for deferred own & target protection
  {
    let t = 36_000_000;
    const s = new AnswerStateStore({
      now: () => t,
      retentionMs: 10_000,
      maxRecords: 2,
      maxActiveLocks: 1,
      maxFallbackBlocks: 0,
    });
    const a = s.acquire({
      idempotencyKey: "ttl_a",
      responseId: "rTTL",
      inputRequestId: "inpA",
      canonicalPayloadHash: hash,
      normalizedAnswer: ans,
      isLive: true,
    });
    s.markAccepted(a.record.recordKey, a.attemptEpoch);
    const holder = s.acquire({
      idempotencyKey: "ttl_h",
      responseId: "rTTL_h",
      inputRequestId: "inpH",
      canonicalPayloadHash: hash,
      normalizedAnswer: ans,
      isLive: true,
    });
    s.applyReconciliation(
      "rTTL",
      makeSnap({
        id: "rTTL",
        pendingInputs: [{ id: "inpA", kind: "approval", status: "pending", prompt: "A" }],
        pendingSubmission: { inputRequestId: "inpA", action: "retry_input", error: { code: "p", message: "p" } },
      }),
      t
    );
    s.markPendingSubmission(a.record.recordKey, s.getRecord("ttl_a").attemptEpoch, "inpB");
    assert.equal(s.getRecord("ttl_a").ownProtectionDeferred, true);
    assert.equal(s.getRecord("ttl_a").targetProtectionDeferred, true);
    assert.equal(s.isResponseLocked("rTTL"), true);

    // Record eviction refuses to evict deferred owner record (only holder is accepted? No, holder is in_flight)
    const overflow = s.acquire({
      idempotencyKey: "ttl_ovf",
      responseId: "rTTL_ovf",
      inputRequestId: "inpO",
      canonicalPayloadHash: hash,
      normalizedAnswer: ans,
      isLive: true,
    });
    assert.equal(overflow.kind, "error");
    assert.equal(overflow.httpStatus, 503);
    assert.ok(s.getRecord("ttl_a"));

    // mockAgent 101-session eviction honors isResponseLocked() for own-deferred mock session
    resetMockState();
    configureMockAgent({ tickDelayMs: 5000 });
    const deferredMock = createPausedMockSessionForTest("def_owner", "approval");
    assert.ok(deferredMock);
    const sMockEv = new AnswerStateStore({
      now: () => t,
      retentionMs: 10_000,
      maxRecords: 3,
      maxActiveLocks: 1,
      maxFallbackBlocks: 0,
    });
    const dmA = sMockEv.acquire({
      idempotencyKey: "dm_a",
      responseId: deferredMock.responseId,
      inputRequestId: "inpA",
      canonicalPayloadHash: hash,
      normalizedAnswer: ans,
      isLive: false,
    });
    sMockEv.markAccepted(dmA.record.recordKey, dmA.attemptEpoch);
    sMockEv.acquire({
      idempotencyKey: "dm_h",
      responseId: "rDM_h",
      inputRequestId: "inpH",
      canonicalPayloadHash: hash,
      normalizedAnswer: ans,
      isLive: false,
    });
    assert.deepEqual(
      sMockEv.applyReconciliation(
        deferredMock.responseId,
        makeSnap({
          id: deferredMock.responseId,
          pendingInputs: [{ id: "inpA", kind: "approval", status: "pending", prompt: "A" }],
          pendingSubmission: { inputRequestId: "inpA", action: "retry_input", error: { code: "p", message: "p" } },
        }),
        t
      ),
      { ok: false, capacityExceeded: true }
    );
    assert.equal(sMockEv.getRecord("dm_a").ownProtectionDeferred, true);
    assert.equal(sMockEv.isResponseLocked(deferredMock.responseId), true);

    const otherLocked = new Set();
    for (let i = 1; i < 100; i++) {
      const sess = createPausedMockSessionForTest(`def_ev_${i}`, "approval", (id) => otherLocked.has(id) || sMockEv.isResponseLocked(id));
      assert.ok(sess);
      otherLocked.add(sess.responseId);
    }
    assert.equal(getMockSessionCount(), 100);
    // All 100 locked (99 via otherLocked + 1 via ownProtectionDeferred) -> MUST return null!
    assert.equal(
      createMockSession("should_fail", undefined, "image", (id) => otherLocked.has(id) || sMockEv.isResponseLocked(id)),
      null
    );
    assert.ok(getMockSession(deferredMock.responseId));
    resetMockState();

    // Advance past retentionMs and trigger normal expiry cleanup via isResponseLocked() + acquire()
    s.markAccepted(holder.record.recordKey, holder.attemptEpoch);
    t += 11_000;
    assert.equal(s.isResponseLocked("rTTL"), false);
    assert.equal(s.getStats().deferredProtections, 0);
    const afterA = s.acquire({
      idempotencyKey: "ttl_after_a",
      responseId: "rTTL",
      inputRequestId: "inpA",
      canonicalPayloadHash: hash,
      normalizedAnswer: ans,
      isLive: true,
    });
    assert.equal(afterA.kind, "acquired");
    // Release sole active lock (maxActiveLocks: 1) before acquiring expired target inpB.
    s.handleDefiniteRejection(afterA.record.recordKey, afterA.attemptEpoch, null);
    assert.equal(
      s.acquire({
        idempotencyKey: "ttl_after_b",
        responseId: "rTTL",
        inputRequestId: "inpB",
        canonicalPayloadHash: hash,
        normalizedAnswer: ans,
        isLive: true,
      }).kind,
      "acquired"
    );
  }
});

// -----------------------------------------------------------------------------
// Feature 3 MVP Regression Tests (Mock Mode Only, Zero Live fal.ai Calls)
// -----------------------------------------------------------------------------

await testF3("F3: edit request validation, fixed model ID, URL policy, expiry, and output schema", () => {
  // Fixed model ID contains slashes and MUST NOT go through validateOpaqueId().
  assert.equal(EDIT_MODEL_ID, "openai/gpt-image-2/edit");
  assert.equal(validateOpaqueId(EDIT_MODEL_ID, "model").ok, false);

  const reqPayload = buildGptImage2EditRequest({
    sourceUrl: "https://cdn.example.test/source.png",
    prompt: "Make the mug matte cobalt blue",
  });
  assert.deepEqual(reqPayload, {
    image_urls: ["https://cdn.example.test/source.png"],
    prompt: "Make the mug matte cobalt blue",
    sync_mode: false,
  });

  // Strict body validation rejects client URL / model / sync_mode overrides and invalid IDs.
  assert.equal(
    validateEditRequestBody({
      conversationId: "conv_1",
      source: { responseId: "resp_1", artifactId: "art_1", fileIndex: 0 },
      prompt: "  Warmer light  ",
    }).ok,
    true
  );
  assert.equal(
    validateEditRequestBody({
      conversationId: "conv_1",
      source: { responseId: "resp_1", artifactId: "art_1", fileIndex: 0 },
      prompt: "Warmer light",
      url: "https://evil.example/a.png",
    }).ok,
    false
  );
  assert.equal(
    validateEditRequestBody({
      conversationId: "conv_1",
      source: { responseId: "resp_1", artifactId: "art_1", fileIndex: 0 },
      prompt: "Warmer light",
      model: "openai/gpt-image-2/edit",
    }).ok,
    false
  );
  assert.equal(
    validateEditRequestBody({
      conversationId: "conv_1",
      source: { responseId: "resp_1", artifactId: "art_1", fileIndex: -1 },
      prompt: "Warmer light",
    }).ok,
    false
  );
  // Route namespace validates opaque IDs only (never assumes Agent IDs cannot start with edit_).
  assert.equal(validateRouteEditId("/api/edits/resp_opaque_ok", "resp_opaque_ok").ok, true);
  assert.equal(validateRouteEditId("/api/edits/edit_ok%2Fbad", "edit_ok/bad").ok, false);
  assert.equal(validateRouteEditId("/api/edits/edit_valid_1", "edit_valid_1").ok, true);
  // mask_url and maskUrl explicitly rejected in no-upload slice.
  assert.equal(
    validateEditRequestBody({
      conversationId: "conv_1",
      source: { responseId: "resp_1", artifactId: "art_1", fileIndex: 0 },
      prompt: "No masks",
      mask_url: "https://evil.example/mask.png",
    }).ok,
    false
  );
  assert.equal(
    validateEditRequestBody({
      conversationId: "conv_1",
      source: { responseId: "resp_1", artifactId: "art_1", fileIndex: 0 },
      prompt: "No masks",
      maskUrl: "https://evil.example/mask.png",
    }).ok,
    false
  );
  // Prompt whitespace is preserved verbatim (no trim/NFC normalization); blank still rejected.
  const padded = validateEditRequestBody({
    conversationId: "conv_1",
    source: { responseId: "resp_1", artifactId: "art_1", fileIndex: 0 },
    prompt: "  keep spaces  ",
  });
  assert.equal(padded.ok, true);
  assert.equal(padded.value.prompt, "  keep spaces  ");
  assert.equal(
    validateEditRequestBody({
      conversationId: "conv_1",
      source: { responseId: "resp_1", artifactId: "art_1", fileIndex: 0 },
      prompt: "   \t  ",
    }).ok,
    false
  );

  // URL policy: HTTPS no creds/controls; NO invented host allowlist; Mock SVG strictly gated.
  assert.equal(validateEditImageUrl("https://any-cdn.example.test/img.png", { allowMockSvg: false }).ok, true);
  assert.equal(validateEditImageUrl("http://any-cdn.example.test/img.png", { allowMockSvg: false }).ok, false);
  assert.equal(validateEditImageUrl("https://user:pass@cdn.example.test/img.png", { allowMockSvg: false }).ok, false);
  assert.equal(validateEditImageUrl("https://cdn.example.test/a\nb.png", { allowMockSvg: false }).ok, false);
  assert.equal(validateEditImageUrl("data:image/png;base64,AAAA", { allowMockSvg: true }).ok, false);
  assert.equal(validateEditImageUrl("data:image/svg+xml;charset=utf-8,%3Csvg%2F%3E", { allowMockSvg: false }).ok, false);
  assert.equal(validateEditImageUrl("data:image/svg+xml;charset=utf-8,%3Csvg%2F%3E", { allowMockSvg: true }).ok, true);

  // Source expiry policy: missing/null/unparseable/expired/short TTL rejected for non-mock.
  const now = 1_700_000_000_000;
  assert.equal(validateSourceUrlExpiry(null, { nowMs: now }).code, "unknown_source_expiry");
  assert.equal(validateSourceUrlExpiry(undefined, { nowMs: now }).code, "unknown_source_expiry");
  assert.equal(validateSourceUrlExpiry("not-a-date", { nowMs: now }).code, "unknown_source_expiry");
  assert.equal(validateSourceUrlExpiry(new Date(now - 1000).toISOString(), { nowMs: now }).code, "expired_source_url");
  assert.equal(
    validateSourceUrlExpiry(new Date(now + EDIT_QUEUE_WAIT_BOUND_MS - 1000).toISOString(), { nowMs: now }).code,
    "insufficient_source_ttl"
  );
  assert.equal(
    validateSourceUrlExpiry(new Date(now + EDIT_QUEUE_WAIT_BOUND_MS + 1000).toISOString(), { nowMs: now }).ok,
    true
  );

  // Result schema validation matching photaOutput = { images: Array<ImageFile> }.
  assert.equal(validateEditResult({ images: [] }, { allowMockSvg: false }).ok, false);
  assert.equal(
    validateEditResult({ images: [{ url: "data:image/png;base64,AA", content_type: "image/png" }] }, { allowMockSvg: false }).ok,
    false
  );
  assert.equal(
    validateEditResult({ images: [{ url: "https://cdn.example.test/out.png", content_type: "text/html" }] }, { allowMockSvg: false }).ok,
    false
  );
  assert.equal(
    validateEditResult({ images: [{ url: "https://cdn.example.test/out.png", content_type: "image/png" }] }, { allowMockSvg: false }).ok,
    true
  );
});

await testF3("F3: EditJobStore idempotency, conflict, uncertain retention, capacity protection, and monotonic terminal state", () => {
  const retentionMs = 1_000;
  const t0 = 1_700_000_000_000;
  assert.equal(EDIT_JOB_RETENTION_MS, 24 * 60 * 60 * 1000);
  const store = new EditJobStore({ maxJobs: 2, maxIdempotencyEntries: 10, retentionMs });
  const source = { responseId: "resp_1", artifactId: "art_1", fileIndex: 0 };
  const h1 = computeCanonicalEditHash({ conversationId: "conv_1", source, prompt: "Add warm glow" });
  const h2 = computeCanonicalEditHash({ conversationId: "conv_1", source, prompt: "Add cool blue glow" });

  // Reserve & accept job 1
  const r1 = store.checkAndReserve({ idempotencyKey: "k1", payloadHash: h1, conversationId: "conv_1", source, nowMs: t0 });
  assert.equal(r1.kind, "reserved");
  assert.equal(isEditJobId(r1.editId), true);
  assert.equal(store.checkAndReserve({ idempotencyKey: "k1", payloadHash: h1, conversationId: "conv_1", source, nowMs: t0 }).kind, "in_flight");
  assert.equal(store.checkAndReserve({ idempotencyKey: "k1", payloadHash: h2, conversationId: "conv_1", source, nowMs: t0 }).kind, "conflict");
  store.markAccepted("k1");
  // Active job NEVER expires even far past retentionMs.
  const dupFar = store.checkAndReserve({ idempotencyKey: "k1", payloadHash: h1, conversationId: "conv_1", source, nowMs: t0 + 100 * retentionMs });
  assert.equal(dupFar.kind, "duplicate");
  assert.equal(dupFar.editId, r1.editId);

  // Reserve job 2 and mark uncertain -> NEVER expires, NEVER evicted, blocks blind retry.
  const r2 = store.checkAndReserve({ idempotencyKey: "k2", payloadHash: h2, conversationId: "conv_1", source, nowMs: t0 });
  assert.equal(r2.kind, "reserved");
  store.markUncertain("k2", r2.editId, "Ambiguous outcome");
  assert.equal(store.isUncertain(r2.editId), true);
  assert.equal(
    store.checkAndReserve({ idempotencyKey: "k2", payloadHash: h2, conversationId: "conv_1", source, nowMs: t0 + 100 * retentionMs }).kind,
    "uncertain"
  );

  // Capacity full: job 1 active + job 2 uncertain -> NEITHER may be evicted!
  assert.equal(store.checkAndReserve({ idempotencyKey: "k3", payloadHash: h2, conversationId: "conv_1", source, nowMs: t0 }).kind, "capacity_full");
  assert.equal(store.evictTerminalJob(r1.editId, t0), false);
  assert.equal(store.evictTerminalJob(r2.editId, t0), false);

  // Complete job 1 at t1 -> retention starts at terminal transition (t1).
  const t1 = t0 + 5_000;
  const prog = store.advanceJob(r1.editId, { status: "in_progress", phase: "running" }, t0 + 100);
  assert.equal(prog.sequenceNumber, 2);
  const done = store.advanceJob(r1.editId, { status: "completed", phase: "finished", terminal: true }, t1);
  assert.equal(done.sequenceNumber, 3);
  assert.equal(done.terminal, true);
  const afterDone = store.advanceJob(r1.editId, { status: "in_progress", phase: "running", terminal: false }, t1 + 10);
  assert.equal(afterDone.terminal, true);
  assert.equal(afterDone.sequenceNumber, 3);

  // Explicitly evict terminal job 1 into a tombstone BEFORE retention expires.
  assert.equal(store.evictTerminalJob(r1.editId, t1 + 100), true);
  assert.equal(store.getSnapshot(r1.editId, t1 + 100), null);
  assert.equal(store.isTombstoned(r1.editId, t1 + 100), true);
  assert.equal(store.getTombstoneCount(), 1);
  // Same-payload retry against tombstone returns unavailable (never stale 200 duplicate!).
  assert.equal(store.checkAndReserve({ idempotencyKey: "k1", payloadHash: h1, conversationId: "conv_1", source, nowMs: t1 + 200 }).kind, "unavailable");
  // Different-payload retry against tombstone still conflicts!
  assert.equal(store.checkAndReserve({ idempotencyKey: "k1", payloadHash: h2, conversationId: "conv_1", source, nowMs: t1 + 200 }).kind, "conflict");
  // Unexpired tombstone + uncertain job consume all capacity (2/2) -> cannot be evicted!
  assert.equal(store.checkAndReserve({ idempotencyKey: "k3", payloadHash: h2, conversationId: "conv_1", source, nowMs: t1 + 200 }).kind, "capacity_full");

  // After terminal retention expires (t1 + retentionMs + 1), tombstone & reservation are removed;
  // key k1 is accepted again as a brand-new request!
  const tExpired = t1 + retentionMs + 1;
  assert.equal(store.isTombstoned(r1.editId, tExpired), false);
  const r1Fresh = store.checkAndReserve({ idempotencyKey: "k1", payloadHash: h1, conversationId: "conv_1", source, nowMs: tExpired });
  assert.equal(r1Fresh.kind, "reserved");
  assert.notEqual(r1Fresh.editId, r1.editId);

  // Definite pre-dispatch failure releases reservation & capacity slot.
  store.releaseReservation("k1", r1Fresh.editId);
  assert.equal(store.getSnapshot(r1Fresh.editId), null);
  assert.equal(store.checkAndReserve({ idempotencyKey: "k1", payloadHash: h1, conversationId: "conv_1", source, nowMs: tExpired }).kind, "reserved");

  // Uncertain record STILL never expires at tExpired + 1000 * retentionMs!
  assert.equal(
    store.checkAndReserve({ idempotencyKey: "k2", payloadHash: h2, conversationId: "conv_1", source, nowMs: tExpired + 1000 * retentionMs }).kind,
    "uncertain"
  );

  store.reset();
});

await testF3("F3: source resolution rejects missing, cross-conversation, non-image, expired, and unknown-expiry sources", () => {
  const now = 1_700_000_000_000;
  const baseLiveSnap = {
    id: "resp_live",
    conversationId: "conv_a",
    status: "completed",
    phase: "finished",
    sequenceNumber: 2,
    outputText: "",
    artifacts: [
      {
        id: "art_img",
        kind: "media",
        mediaType: "image",
        files: [
          {
            role: "output",
            url: "https://cdn.example.test/ok.png",
            mimeType: "image/png",
            urlExpiresAt: new Date(now + 10 * 60 * 1000).toISOString(),
          },
        ],
      },
      {
        id: "art_vid",
        kind: "media",
        mediaType: "video",
        files: [
          {
            role: "output",
            url: "https://cdn.example.test/v.mp4",
            mimeType: "video/mp4",
            urlExpiresAt: new Date(now + 10 * 60 * 1000).toISOString(),
          },
        ],
      },
    ],
    operations: [],
    pendingInputs: [],
    pendingSubmission: null,
    error: null,
    isMock: false,
    terminal: true,
    waitingForInput: false,
  };

  assert.equal(
    resolveSourceImageFromSnapshot({ snapshot: baseLiveSnap, conversationId: "conv_a", artifactId: "art_img", fileIndex: 0, nowMs: now }).ok,
    true
  );
  assert.equal(
    resolveSourceImageFromSnapshot({ snapshot: baseLiveSnap, conversationId: "conv_other", artifactId: "art_img", fileIndex: 0, nowMs: now }).status,
    404
  );
  assert.equal(
    resolveSourceImageFromSnapshot({ snapshot: baseLiveSnap, conversationId: "conv_a", artifactId: "art_vid", fileIndex: 0, nowMs: now }).status,
    400
  );
  assert.equal(
    resolveSourceImageFromSnapshot({ snapshot: baseLiveSnap, conversationId: "conv_a", artifactId: "art_img", fileIndex: 9, nowMs: now }).status,
    400
  );
  const unknownExpSnap = structuredClone(baseLiveSnap);
  unknownExpSnap.artifacts[0].files[0].urlExpiresAt = null;
  assert.equal(
    resolveSourceImageFromSnapshot({ snapshot: unknownExpSnap, conversationId: "conv_a", artifactId: "art_img", fileIndex: 0, nowMs: now }).code,
    "unknown_source_expiry"
  );
  const expiredSnap = structuredClone(baseLiveSnap);
  expiredSnap.artifacts[0].files[0].urlExpiresAt = new Date(now - 1000).toISOString();
  assert.equal(
    resolveSourceImageFromSnapshot({ snapshot: expiredSnap, conversationId: "conv_a", artifactId: "art_img", fileIndex: 0, nowMs: now }).code,
    "expired_source_url"
  );
});

await testF3("F3: HTTP routes — mock lifecycle, namespace isolation, live disabled, separate rate limiter, no real queue.submit()", async () => {
  // Static check: no application route or server edit module invokes SDK queue.submit().
  const fsMod = await import("node:fs");
  const pathMod = await import("node:path");
  for (const rel of ["server/editService.ts", "server/routes/edits.ts", "server/routes/chat.ts", "server/index.ts"]) {
    const rawSrc = fsMod.readFileSync(pathMod.resolve(process.cwd(), rel), "utf8");
    const codeOnly = rawSrc
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    assert.equal(/\bqueue\.submit\s*\(/.test(codeOnly), false, `Unexpected queue.submit() call in ${rel}`);
    if (rel === "server/editService.ts" || rel === "server/routes/edits.ts") {
      assert.equal(/\bcreateFalClient\b/.test(codeOnly), false, `Unexpected createFalClient in ${rel}`);
    }
  }

  resetMockState();
  configureMockAgent({ tickDelayMs: 25 });
  const editStore = new EditJobStore({ maxJobs: 20 });
  const capturedPayloads = [];
  const prevMock = env.mockAgent;
  env.mockAgent = true;

  const app = createApp(undefined, {
    store: editStore,
    mockTickDelayMs: 25,
    editRateLimitMax: 10,
    mockDispatchOverride: {
      async submitEdit(payload) {
        capturedPayloads.push(payload);
        return { requestId: "stub_req_1", mode: "mock" };
      },
    },
  });

  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    // Health reports liveEditEnabled: false, mockEditEnabled: true.
    const hRes = await fetch(`${base}/api/health`);
    const health = await hRes.json();
    assert.equal(health.liveEditEnabled, false);
    assert.equal(health.mockEditEnabled, true);

    // Create a completed mock source session.
    const srcSession = createMockSession("Minimal ceramic mug", undefined, "image");
    assert.ok(srcSession);
    await new Promise((r) => setTimeout(r, 150));
    const srcSnap = getMockSession(srcSession.responseId);
    assert.equal(srcSnap.terminal, true);
    const srcArtId = srcSnap.artifacts[0].id;

    // Cross-conversation source rejected.
    const badConv = await fetch(`${base}/api/edits`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "f3_badconv" },
      body: JSON.stringify({
        conversationId: "conv_wrong",
        source: { responseId: srcSession.responseId, artifactId: srcArtId, fileIndex: 0 },
        prompt: "Make it blue",
      }),
    });
    assert.equal(badConv.status, 404);

    // Valid mock edit accepted (202), stubbed request has sync_mode: false.
    const okRes = await fetch(`${base}/api/edits`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "f3_ok_1" },
      body: JSON.stringify({
        conversationId: srcSession.conversationId,
        source: { responseId: srcSession.responseId, artifactId: srcArtId, fileIndex: 0 },
        prompt: "Make it cobalt blue",
      }),
    });
    assert.equal(okRes.status, 202);
    const accepted = await okRes.json();
    assert.equal(isEditJobId(accepted.editId), true);
    assert.equal(accepted.model, EDIT_MODEL_ID);
    assert.equal(accepted.mode, "mock");
    assert.equal(accepted.deduplicated, false);
    assert.equal(capturedPayloads.length, 1);
    assert.equal(capturedPayloads[0].sync_mode, false);

    // Same key + same payload deduplicates (200).
    const dupRes = await fetch(`${base}/api/edits`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "f3_ok_1" },
      body: JSON.stringify({
        conversationId: srcSession.conversationId,
        source: { responseId: srcSession.responseId, artifactId: srcArtId, fileIndex: 0 },
        prompt: "Make it cobalt blue",
      }),
    });
    assert.equal(dupRes.status, 200);
    const dupBody = await dupRes.json();
    assert.equal(dupBody.editId, accepted.editId);
    assert.equal(dupBody.deduplicated, true);
    assert.equal(capturedPayloads.length, 1);

    // Same key + changed payload conflicts (409).
    const confRes = await fetch(`${base}/api/edits`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "f3_ok_1" },
      body: JSON.stringify({
        conversationId: srcSession.conversationId,
        source: { responseId: srcSession.responseId, artifactId: srcArtId, fileIndex: 0 },
        prompt: "Make it emerald green",
      }),
    });
    assert.equal(confRes.status, 409);

    // Route namespace isolation: edit job ID is NOT found in Agent mockSessions (404), never returning edit data.
    const agentGet = await fetch(`${base}/api/responses/${accepted.editId}`);
    assert.equal(agentGet.status, 404);
    const agentAns = await fetch(`${base}/api/responses/${accepted.editId}/answer`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "f3_ans_block" },
      body: JSON.stringify({ input_request_id: "inp_1", answer: { kind: "approval", decision: "approve" } }),
    });
    assert.equal(agentAns.status, 404);
    // Existing Phase 1 /responses/:id/stream opens SSE and emits error_event(not_found) for unknown IDs.
    const agentStream = await fetch(`${base}/api/responses/${accepted.editId}/stream`);
    assert.equal(agentStream.status, 200);
    assert.match(agentStream.headers.get("content-type") || "", /text\/event-stream/);
    const agentStreamBody = await agentStream.text();
    assert.ok(agentStreamBody.includes("event: error_event"), `unexpected stream body: ${agentStreamBody}`);
    assert.ok(agentStreamBody.includes('"code":"not_found"'));
    assert.ok(agentStreamBody.includes("Mock response session not found."));
    assert.ok(!agentStreamBody.includes('"snapshot"'));
    assert.ok(!agentStreamBody.includes(accepted.editId));

    // Wait for mock edit completion and verify lineage + SVG fixture.
    await new Promise((r) => setTimeout(r, 150));
    const getEditRes = await fetch(`${base}/api/edits/${accepted.editId}`);
    assert.equal(getEditRes.status, 200);
    assert.equal(getEditRes.headers.get("cache-control"), "no-store");
    const editData = await getEditRes.json();
    assert.equal(editData.snapshot.terminal, true);
    assert.equal(editData.snapshot.status, "completed");
    assert.equal(editData.snapshot.source.responseId, srcSession.responseId);
    assert.equal(editData.snapshot.isMock, true);
    assert.ok(editData.snapshot.artifacts[0].files[0].url.startsWith("data:image/svg+xml;charset=utf-8,"));

    // Unavailable edit job returns 404.
    const missRes = await fetch(`${base}/api/edits/edit_missing_999`);
    assert.equal(missRes.status, 404);

    // Definite pre-dispatch failure releases key; ambiguous failure retains uncertain & blocks retry.
    const preFail = await fetch(`${base}/api/edits`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "f3_prefail" },
      body: JSON.stringify({
        conversationId: srcSession.conversationId,
        source: { responseId: srcSession.responseId, artifactId: srcArtId, fileIndex: 0 },
        prompt: "[edit-pre-fail] test",
      }),
    });
    assert.equal(preFail.status, 502);

    const amb = await fetch(`${base}/api/edits`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "f3_ambig" },
      body: JSON.stringify({
        conversationId: srcSession.conversationId,
        source: { responseId: srcSession.responseId, artifactId: srcArtId, fileIndex: 0 },
        prompt: "[edit-ambiguous] test",
      }),
    });
    assert.equal(amb.status, 504);
    const ambRetry = await fetch(`${base}/api/edits`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "f3_ambig" },
      body: JSON.stringify({
        conversationId: srcSession.conversationId,
        source: { responseId: srcSession.responseId, artifactId: srcArtId, fileIndex: 0 },
        prompt: "[edit-ambiguous] test",
      }),
    });
    assert.equal(ambRetry.status, 409);

    // Separate edit rate limiter: we already sent 7 POST /api/edits above (badConv, ok1, dup1, conf1, preFail, amb, ambRetry).
    // Requests 8, 9, 10 stay under limit; request 11 MUST return 429!
    for (let i = 8; i <= 10; i++) {
      const r = await fetch(`${base}/api/edits`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": `f3_rl_${i}` },
        body: JSON.stringify({
          conversationId: srcSession.conversationId,
          source: { responseId: srcSession.responseId, artifactId: srcArtId, fileIndex: 0 },
          prompt: `Rate limit check ${i}`,
        }),
      });
      assert.equal(r.status, 202, `Expected 202 on edit request #${i}, got ${r.status}`);
    }
    const r11 = await fetch(`${base}/api/edits`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "f3_rl_11" },
      body: JSON.stringify({
        conversationId: srcSession.conversationId,
        source: { responseId: srcSession.responseId, artifactId: srcArtId, fileIndex: 0 },
        prompt: "Rate limit check 11",
      }),
    });
    assert.equal(r11.status, 429);

    // Shared chat/answer POST bucket is NOT exhausted by edit rate limit.
    const chatAfterEditRl = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "Still allowed after edit 429", idempotencyKey: "f3_chat_ok" }),
    });
    assert.equal(chatAfterEditRl.status, 202);

    // Live Mode editing remains DISABLED even if MOCK_AGENT is flipped false
    // (use a fresh app instance so the exhausted 10/10 edit limiter does not mask 503).
    env.mockAgent = false;
    const liveApp = createApp(undefined, { store: new EditJobStore({ maxJobs: 5 }) });
    const liveServer = liveApp.listen(0);
    await new Promise((resolve) => liveServer.once("listening", resolve));
    const liveBase = `http://127.0.0.1:${liveServer.address().port}`;
    try {
      const liveHealth = await (await fetch(`${liveBase}/api/health`)).json();
      assert.equal(liveHealth.liveEditEnabled, false);
      const livePost = await fetch(`${liveBase}/api/edits`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": "f3_live_block" },
        body: JSON.stringify({
          conversationId: srcSession.conversationId,
          source: { responseId: srcSession.responseId, artifactId: srcArtId, fileIndex: 0 },
          prompt: "Must remain disabled in Live Mode",
        }),
      });
      assert.equal(livePost.status, 503);
      assert.equal((await livePost.json()).code, "live_edit_disabled");
      const liveGet = await fetch(`${liveBase}/api/edits/${accepted.editId}`);
      assert.equal(liveGet.status, 503);
      const liveStream = await fetch(`${liveBase}/api/edits/${accepted.editId}/stream`);
      assert.equal(liveStream.status, 503);
    } finally {
      await new Promise((resolve) => liveServer.close(resolve));
    }
  } finally {
    env.mockAgent = prevMock;
    editStore.reset();
    resetMockState();
    await new Promise((resolve) => server.close(resolve));
  }
});

await testF3("F3: canonical 10-slot hash contract, mask rejection, tombstone 410 HTTP, concurrent same-key, and edit_-prefixed Agent ID", async () => {
  const src = { responseId: "resp_h", artifactId: "art_h", fileIndex: 2 };
  const baseInput = { conversationId: "conv_h", source: src, prompt: "warm light" };
  const hBase = computeCanonicalEditHash(baseInput);
  // Exact 10-slot compact JSON array match.
  const cryptoMod = await import("node:crypto");
  const expectedCompact = JSON.stringify([
    "resp_h", "conv_h", "art_h", 2, "warm light", null, null, null, null, false,
  ]);
  assert.equal(hBase, cryptoMod.createHash("sha256").update(expectedCompact, "utf8").digest("hex"));
  // Prompt whitespace is significant (not trimmed).
  assert.notEqual(hBase, computeCanonicalEditHash({ ...baseInput, prompt: " warm light " }));
  // Omitted optional fields canonicalize identically to explicit null.
  assert.equal(
    hBase,
    computeCanonicalEditHash({ ...baseInput, imageSize: null, numImages: null, outputFormat: null, quality: null })
  );
  // Changing any optional field changes the hash.
  assert.notEqual(hBase, computeCanonicalEditHash({ ...baseInput, imageSize: "square" }));
  assert.notEqual(hBase, computeCanonicalEditHash({ ...baseInput, numImages: 2 }));
  assert.notEqual(hBase, computeCanonicalEditHash({ ...baseInput, outputFormat: "webp" }));
  assert.notEqual(hBase, computeCanonicalEditHash({ ...baseInput, quality: "low" }));
  // Changing original fileIndex changes the hash.
  assert.notEqual(hBase, computeCanonicalEditHash({ ...baseInput, source: { ...src, fileIndex: 0 } }));

  // HTTP tests: tombstone 410, concurrent same-key in-flight, and edit_-prefixed Agent response ID.
  resetMockState();
  configureMockAgent({ tickDelayMs: 20 });
  const prevMock = env.mockAgent;
  env.mockAgent = true;
  const editStore = new EditJobStore({ maxJobs: 4, retentionMs: 60_000 });
  let releaseDispatch;
  const dispatchGate = new Promise((r) => { releaseDispatch = r; });
  let dispatchCalls = 0;

  const app = createApp(undefined, {
    store: editStore,
    mockTickDelayMs: 20,
    editRateLimitMax: 20,
    mockDispatchOverride: {
      async submitEdit() {
        dispatchCalls += 1;
        await dispatchGate;
        return { requestId: "stub_conc", mode: "mock" };
      },
    },
  });
  const server = app.listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // Agent response ID beginning with "edit_" MUST still follow Agent behavior!
    const agentEditPrefix = createPausedMockSessionForTest("Prefixed agent", "image", undefined, "edit_agent_prefix_1");
    assert.ok(agentEditPrefix);
    const agGet = await fetch(`${base}/api/responses/edit_agent_prefix_1`);
    assert.equal(agGet.status, 200);
    const agBody = await agGet.json();
    assert.equal(agBody.responseId, "edit_agent_prefix_1");
    // Same ID under /api/edits/* is NOT found (route namespace isolation).
    const edGet = await fetch(`${base}/api/edits/edit_agent_prefix_1`);
    assert.equal(edGet.status, 404);

    // Concurrent same-key submissions while in-flight -> second returns 409 edit_in_flight without dispatching twice!
    const srcArtId = agentEditPrefix.artifacts[0].id;
    const bodyStr = JSON.stringify({
      conversationId: agentEditPrefix.conversationId,
      source: { responseId: "edit_agent_prefix_1", artifactId: srcArtId, fileIndex: 0 },
      prompt: "  exact spaces  ",
    });
    const p1 = fetch(`${base}/api/edits`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "f3_conc_1" },
      body: bodyStr,
    });
    await new Promise((r) => setTimeout(r, 25));
    const p2 = await fetch(`${base}/api/edits`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "f3_conc_1" },
      body: bodyStr,
    });
    assert.equal(p2.status, 409);
    const p2Body = await p2.json();
    assert.equal(p2Body.code, "edit_in_flight");
    assert.ok(typeof p2Body.editId === "string");
    releaseDispatch();
    const r1 = await p1;
    assert.equal(r1.status, 202);
    const r1Body = await r1.json();
    assert.equal(dispatchCalls, 1);

    // Wait for completion, evict into tombstone, then verify HTTP 410 on BOTH POST retry and GET!
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(editStore.evictTerminalJob(r1Body.editId), true);
    const tombRetry = await fetch(`${base}/api/edits`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "f3_conc_1" },
      body: bodyStr,
    });
    assert.equal(tombRetry.status, 410);
    assert.equal((await tombRetry.json()).code, "edit_unavailable");
    assert.equal(dispatchCalls, 1);
    const tombGet = await fetch(`${base}/api/edits/${r1Body.editId}`);
    assert.equal(tombGet.status, 410);
    assert.equal((await tombGet.json()).code, "edit_unavailable");
    // Different payload after eviction -> 409 conflict!
    const tombConflict = await fetch(`${base}/api/edits`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "f3_conc_1" },
      body: JSON.stringify({
        conversationId: agentEditPrefix.conversationId,
        source: { responseId: "edit_agent_prefix_1", artifactId: srcArtId, fileIndex: 0 },
        prompt: "exact spaces", // trimmed differs!
      }),
    });
    assert.equal(tombConflict.status, 409);
    assert.equal((await tombConflict.json()).code, "idempotency_conflict");
  } finally {
    env.mockAgent = prevMock;
    editStore.reset();
    resetMockState();
    await new Promise((resolve) => server.close(resolve));
  }
});

// -----------------------------------------------------------------------------
// Feature 4: Better Progress and Error Recovery — Backend Verification Tests
// -----------------------------------------------------------------------------

await testF4("F4: ChatIdempotencyStore v1 canonical identity equivalence & whitespace/Unicode preservation", async () => {
  const baseHash = computeCanonicalChatHash({
    effectiveMode: "mock",
    normalizedPrompt: "hello  world café",
    normalizedConversationId: null,
  });
  // Same mode, trimmed prompt (internal spaces & Unicode preserved), null conversationId
  assert.equal(
    computeCanonicalChatHash({
      effectiveMode: "mock",
      normalizedPrompt: "hello  world café",
      normalizedConversationId: null,
    }),
    baseHash
  );
  // Internal double space differs from single space
  assert.notEqual(
    computeCanonicalChatHash({
      effectiveMode: "mock",
      normalizedPrompt: "hello world café",
      normalizedConversationId: null,
    }),
    baseHash
  );
  // Mode differs -> different hash
  assert.notEqual(
    computeCanonicalChatHash({
      effectiveMode: "live",
      normalizedPrompt: "hello  world café",
      normalizedConversationId: null,
    }),
    baseHash
  );
  // Non-null conversationId differs from null
  assert.notEqual(
    computeCanonicalChatHash({
      effectiveMode: "mock",
      normalizedPrompt: "hello  world café",
      normalizedConversationId: "conv_1",
    }),
    baseHash
  );

  // HTTP-level conversationId equivalence: omitted, undefined, null, "", "   " -> identical hash & replay!
  resetMockState();
  configureMockAgent({ tickDelayMs: 120 });
  const prevMock = env.mockAgent;
  env.mockAgent = true;
  const chatStore = new ChatIdempotencyStore();
  const { server, port } = await startTestApp({ chatStore });
  try {
    const r0 = await rawRequest({
      port,
      method: "POST",
      path: "/api/chat",
      headers: { "Content-Type": "application/json" },
      body: { prompt: "  hello  café  ", idempotencyKey: "f4_conv_eq" },
    });
    assert.equal(r0.status, 202);
    assert.equal(r0.json.deduplicated, false);
    assert.equal(r0.json.mode, "mock");
    assert.equal(typeof r0.json.serverInstanceId, "string");
    assert.ok(r0.json.serverInstanceId.trim().length > 0);

    for (const convVal of [null, "", "   "]) {
      const rx = await rawRequest({
        port,
        method: "POST",
        path: "/api/chat",
        headers: { "Content-Type": "application/json" },
        body: {
          prompt: "hello  café",
          conversationId: convVal,
          idempotencyKey: "f4_conv_eq",
          ignoredExtraField: { ok: true },
        },
      });
      assert.equal(rx.status, 202);
      assert.equal(rx.json.responseId, r0.json.responseId);
      assert.equal(rx.json.conversationId, r0.json.conversationId);
      assert.equal(rx.json.deduplicated, true);
      assert.equal(rx.json.replayed, true);
      assert.equal(rx.json.mode, "mock");
      assert.equal(rx.json.serverInstanceId, r0.json.serverInstanceId);
    }
    assert.equal(getMockSessionCount(), 1);
  } finally {
    env.mockAgent = prevMock;
    server.close();
    resetMockState();
  }
});

await testF4("F4: POST /api/chat key validation (omitted fallback 202, blank/malformed 400, 429 before store)", async () => {
  resetMockState();
  configureMockAgent({ tickDelayMs: 200 });
  const prevMock = env.mockAgent;
  env.mockAgent = true;
  const chatStore = new ChatIdempotencyStore();
  const { server, port } = await startTestApp({ chatStore });
  try {
    // Omitted key -> backward-compat 202 server-generated UUID
    const rOmitted = await rawRequest({
      port,
      method: "POST",
      path: "/api/chat",
      headers: { "Content-Type": "application/json" },
      body: { prompt: "omitted key" },
    });
    assert.equal(rOmitted.status, 202);
    assert.equal(rOmitted.json.deduplicated, false);
    assert.equal(typeof rOmitted.json.serverInstanceId, "string");
    assert.equal(chatStore.getStats().usedSlots, 1);

    // Blank / malformed / non-string keys -> 400 invalid_idempotency_key (dispatchInvoked: false, no slot consumed)
    for (const badKey of ["", "   ", "has space", "bad\nkey", 123, {}]) {
      const rBad = await rawRequest({
        port,
        method: "POST",
        path: "/api/chat",
        headers: { "Content-Type": "application/json" },
        body: { prompt: "bad key", idempotencyKey: badKey },
      });
      assert.equal(rBad.status, 400);
      assert.equal(rBad.json.code, "invalid_idempotency_key");
      assert.equal(rBad.json.dispatchInvoked, false);
      assert.equal(rBad.json.retryAllowed, true);
    }
    assert.equal(chatStore.getStats().usedSlots, 1);
    assert.equal(getMockSessionCount(), 1);
  } finally {
    env.mockAgent = prevMock;
    server.close();
    resetMockState();
  }

  // Dedicated app to verify 429 happens BEFORE chatStore access
  const rlStore = new ChatIdempotencyStore();
  env.mockAgent = true;
  const { server: sRl, port: pRl } = await startTestApp({ chatStore: rlStore });
  try {
    let lastStatus = 0;
    let lastCode = "";
    for (let i = 0; i < 31; i++) {
      const r = await rawRequest({
        port: pRl,
        method: "POST",
        path: "/api/chat",
        headers: { "Content-Type": "application/json" },
        body: { prompt: "", idempotencyKey: `rl_${i}` },
      });
      lastStatus = r.status;
      lastCode = r.json?.code ?? "";
    }
    assert.equal(lastStatus, 429);
    assert.equal(lastCode, "rate_limited");
    assert.equal(rlStore.getStats().usedSlots, 0);
  } finally {
    env.mockAgent = prevMock;
    sRl.close();
    resetMockState();
  }
});

await testF4("F4: mode-conflict precedence, payload-conflict, in-flight coalescing (pre-dispatch vs uncertain), and Option A timeout", async () => {
  // 1. Store-level mode conflict wins over payload conflict
  {
    const s = new ChatIdempotencyStore();
    const hMock = computeCanonicalChatHash({ effectiveMode: "mock", normalizedPrompt: "A", normalizedConversationId: null });
    const hLiveDiff = computeCanonicalChatHash({ effectiveMode: "live", normalizedPrompt: "B", normalizedConversationId: "c2" });
    const b1 = s.begin({ idempotencyKey: "k_mode", effectiveMode: "mock", payloadHash: hMock });
    assert.equal(b1.kind, "acquired");
    b1.completeAccepted({ responseId: "r_m1", conversationId: "c_m1" });

    // Different mode AND different payload -> MUST report mode_conflict first!
    const bMode = s.begin({ idempotencyKey: "k_mode", effectiveMode: "live", payloadHash: hLiveDiff });
    assert.deepEqual(bMode, { kind: "mode_conflict", recordedMode: "mock", currentMode: "live" });

    // Same mode AND different payload -> payload_conflict
    const hMockDiff = computeCanonicalChatHash({ effectiveMode: "mock", normalizedPrompt: "B", normalizedConversationId: null });
    const bPayload = s.begin({ idempotencyKey: "k_mode", effectiveMode: "mock", payloadHash: hMockDiff });
    assert.deepEqual(bPayload, { kind: "payload_conflict" });
  }

  // 2. Coalesced waiter on pre-dispatch failure vs uncertain failure
  {
    const s = new ChatIdempotencyStore();
    const h = computeCanonicalChatHash({ effectiveMode: "live", normalizedPrompt: "P", normalizedConversationId: null });
    const wPre = s.begin({ idempotencyKey: "k_pre", effectiveMode: "live", payloadHash: h });
    assert.equal(wPre.kind, "acquired");
    const waiterPre = s.begin({ idempotencyKey: "k_pre", effectiveMode: "live", payloadHash: h });
    assert.equal(waiterPre.kind, "coalesced");
    // Changed payload while in_flight -> payload_conflict
    const hOther = computeCanonicalChatHash({ effectiveMode: "live", normalizedPrompt: "Q", normalizedConversationId: null });
    assert.deepEqual(
      s.begin({ idempotencyKey: "k_pre", effectiveMode: "live", payloadHash: hOther }),
      { kind: "payload_conflict" }
    );
    wPre.failPreDispatch(503, "capacity_exceeded", "full");
    assert.deepEqual(await waiterPre.promise, {
      kind: "pre_dispatch_error",
      httpStatus: 503,
      code: "capacity_exceeded",
      message: "full",
    });
    assert.equal(s.getStats().usedSlots, 0);

    const wUnc = s.begin({ idempotencyKey: "k_unc", effectiveMode: "live", payloadHash: h });
    assert.equal(wUnc.kind, "acquired");
    const waiterUnc = s.begin({ idempotencyKey: "k_unc", effectiveMode: "live", payloadHash: h });
    assert.equal(waiterUnc.kind, "coalesced");
    wUnc.markUncertain(504, "timed out", null);
    assert.deepEqual(await waiterUnc.promise, {
      kind: "uncertain",
      httpStatus: 504,
      code: "chat_uncertain",
      message: "timed out",
      recordedMode: "live",
      responseId: null,
    });
    assert.equal(s.getRecordState("k_unc").state, "uncertain");
  }

  // 3. HTTP Mock-to-Live conflict + Option A timeout/malformed live response -> uncertain_no_id + coalesced 409 chat_uncertain
  resetMockState();
  const prevMock = env.mockAgent;
  const prevKey = env.isFalKeyConfigured;
  const chatStore = new ChatIdempotencyStore();
  let releaseLive;
  const liveGate = new Promise((r) => { releaseLive = r; });
  let liveCalls = 0;

  const { server, port } = await startTestApp({
    chatStore,
    getLiveAgentOverride: () => ({
      responses: {
        create: async () => {
          liveCalls += 1;
          await liveGate;
          const timeoutErr = new Error("Request timed out");
          timeoutErr.name = "TimeoutError";
          throw timeoutErr;
        },
      },
    }),
  });
  try {
    // First in mock mode
    env.mockAgent = true;
    const rMock = await rawRequest({
      port,
      method: "POST",
      path: "/api/chat",
      headers: { "Content-Type": "application/json" },
      body: { prompt: "mock first", idempotencyKey: "f4_m2l" },
    });
    assert.equal(rMock.status, 202);
    assert.equal(rMock.json.mode, "mock");

    // Switch to live (stubbed, zero network!) -> 409 idempotency_mode_conflict even with different prompt!
    env.mockAgent = false;
    env.isFalKeyConfigured = () => true;
    const rConflict = await rawRequest({
      port,
      method: "POST",
      path: "/api/chat",
      headers: { "Content-Type": "application/json" },
      body: { prompt: "completely different live prompt", idempotencyKey: "f4_m2l" },
    });
    assert.equal(rConflict.status, 409);
    assert.equal(rConflict.json.code, "idempotency_mode_conflict");
    assert.equal(rConflict.json.recordedMode, "mock");
    assert.equal(rConflict.json.currentMode, "live");
    assert.equal(rConflict.json.dispatchInvoked, false);
    assert.equal(rConflict.json.retryAllowed, false);
    assert.equal(liveCalls, 0);

    // Concurrent same-key live requests where create() times out (Option A) -> leader 504/502 uncertain, waiter 409 chat_uncertain
    const p1 = rawRequest({
      port,
      method: "POST",
      path: "/api/chat",
      headers: { "Content-Type": "application/json" },
      body: { prompt: "live timeout", idempotencyKey: "f4_live_to" },
    });
    await sleep(30);
    const p2 = rawRequest({
      port,
      method: "POST",
      path: "/api/chat",
      headers: { "Content-Type": "application/json" },
      body: { prompt: "live timeout", idempotencyKey: "f4_live_to" },
    });
    await sleep(20);
    releaseLive();
    const [res1, res2] = await Promise.all([p1, p2]);
    assert.equal(liveCalls, 1);
    assert.equal(res1.status, 504);
    assert.equal(res1.json.code, "chat_uncertain");
    assert.equal(res1.json.outcome, "uncertain");
    assert.equal(res1.json.statusLookupAvailable, false);
    assert.equal(res1.json.dispatchInvoked, true);
    assert.equal(res1.json.retryAllowed, false);

    assert.equal(res2.status, 409);
    assert.equal(res2.json.code, "chat_uncertain");
    assert.equal(res2.json.outcome, "uncertain");
    assert.equal(res2.json.statusLookupAvailable, false);
    assert.equal(res2.json.dispatchInvoked, true);
    assert.equal(res2.json.retryAllowed, false);

    // Subsequent retry of uncertain key -> 409 chat_uncertain without re-invoking create()
    const res3 = await rawRequest({
      port,
      method: "POST",
      path: "/api/chat",
      headers: { "Content-Type": "application/json" },
      body: { prompt: "live timeout", idempotencyKey: "f4_live_to" },
    });
    assert.equal(res3.status, 409);
    assert.equal(res3.json.code, "chat_uncertain");
    assert.equal(liveCalls, 1);
  } finally {
    env.mockAgent = prevMock;
    env.isFalKeyConfigured = prevKey;
    server.close();
    resetMockState();
  }
});

await testF4("F4: injectable-clock TTL, earliest terminalAt, early-terminal buffer, tombstone 410, shared 500-slot cap & zero-subscriber Mock lifecycle", async () => {
  let t = 50_000_000;
  const s = new ChatIdempotencyStore({
    now: () => t,
    maxEntries: 3,
    terminalRetentionMs: CHAT_TERMINAL_RETENTION_MS,
    earlyTerminalTtlMs: CHAT_EARLY_TERMINAL_TTL_MS,
    maxEarlyTerminal: 2,
  });
  assert.equal(CHAT_MAX_ENTRIES, 500);
  const h1 = computeCanonicalChatHash({ effectiveMode: "mock", normalizedPrompt: "1", normalizedConversationId: null });
  const h2 = computeCanonicalChatHash({ effectiveMode: "mock", normalizedPrompt: "2", normalizedConversationId: null });
  const h3 = computeCanonicalChatHash({ effectiveMode: "mock", normalizedPrompt: "3", normalizedConversationId: null });
  const h4 = computeCanonicalChatHash({ effectiveMode: "mock", normalizedPrompt: "4", normalizedConversationId: null });
  const hDiff = computeCanonicalChatHash({ effectiveMode: "mock", normalizedPrompt: "diff", normalizedConversationId: null });

  // Early-terminal buffer cap (maxEarlyTerminal = 2) + drain preserves earliest terminalAt
  s.markTerminalByResponseId("r_early_1", t);
  s.markTerminalByResponseId("r_early_2", t + 100);
  s.markTerminalByResponseId("r_early_3", t + 200);
  assert.equal(s.getStats().earlyTerminalSize, 2);

  const a1 = s.begin({ idempotencyKey: "k1", effectiveMode: "mock", payloadHash: h1 });
  assert.equal(a1.kind, "acquired");
  a1.completeAccepted({ responseId: "r_early_2", conversationId: "c1" });
  const rec1 = s.getRecordState("k1");
  assert.equal(rec1.state, "accepted_terminal");
  assert.equal(rec1.terminalAt, t + 100);
  // Repeated terminal signal MUST preserve earliest terminalAt
  s.markTerminalByResponseId("r_early_2", t + 50_000);
  assert.equal(s.getRecordState("k1").terminalAt, t + 100);

  // Convert accepted_terminal -> tombstone: slot stays occupied!
  assert.equal(s.evictAcceptedTerminalToTombstone("k1", t + 50_000), true);
  assert.equal(s.getRecordState("k1").state, "tombstone");
  assert.equal(s.getStats().usedSlots, 1);
  assert.equal(s.getStats().reverseIndexSize, 0);
  assert.deepEqual(s.begin({ idempotencyKey: "k1", effectiveMode: "mock", payloadHash: h1 }), {
    kind: "tombstone",
    recordedMode: "mock",
  });
  assert.deepEqual(s.begin({ idempotencyKey: "k1", effectiveMode: "mock", payloadHash: hDiff }), {
    kind: "payload_conflict",
  });

  // Fill remaining 2 slots with accepted_active and uncertain -> 4th fails closed (no eviction!)
  const a2 = s.begin({ idempotencyKey: "k2", effectiveMode: "mock", payloadHash: h2 });
  a2.completeAccepted({ responseId: "r2", conversationId: "c2" });
  const a3 = s.begin({ idempotencyKey: "k3", effectiveMode: "mock", payloadHash: h3 });
  a3.markUncertain(504, "unknown", null);
  assert.equal(s.getStats().usedSlots, 3);
  assert.deepEqual(s.begin({ idempotencyKey: "k4", effectiveMode: "mock", payloadHash: h4 }), {
    kind: "capacity_full",
  });
  // Tombstone expires after 10 minutes from earliest terminalAt -> slot frees!
  t += CHAT_TERMINAL_RETENTION_MS + 101;
  assert.equal(s.getRecordState("k1"), null);
  const a4 = s.begin({ idempotencyKey: "k4", effectiveMode: "mock", payloadHash: h4 });
  assert.equal(a4.kind, "acquired");
  a4.completeAccepted({ responseId: "r4", conversationId: "c4" });

  // Safe reverse-index cleanup: stale key deletion does not delete newer owner
  s.markTerminalByResponseId("r2", t);
  assert.equal(s.getRecordState("k2").state, "accepted_terminal");
  t += CHAT_TERMINAL_RETENTION_MS + 1;
  assert.equal(s.getRecordState("k2"), null);
  assert.equal(s.getStats().reverseIndexSize, 1); // r4 -> k4 intact!

  // Zero-subscriber Mock lifecycle transitions accepted_active -> accepted_terminal automatically
  resetMockState();
  configureMockAgent({ tickDelayMs: 25 });
  const prevMock = env.mockAgent;
  env.mockAgent = true;
  const liveMockStore = new ChatIdempotencyStore();
  const { server, port } = await startTestApp({ chatStore: liveMockStore });
  try {
    const r = await rawRequest({
      port,
      method: "POST",
      path: "/api/chat",
      headers: { "Content-Type": "application/json" },
      body: { prompt: "no subscribers", idempotencyKey: "f4_nosub" },
    });
    assert.equal(r.status, 202);
    // Wait for mock ticks to finish with ZERO GET or SSE calls!
    await sleep(300);
    const st = liveMockStore.getRecordState("f4_nosub");
    assert.equal(st.state, "accepted_terminal");
    assert.ok(st.terminalAt !== null);

    // Tombstone via evictAcceptedTerminalToTombstone -> HTTP 410 chat_unavailable + 409 conflict on changed payload
    assert.equal(liveMockStore.evictAcceptedTerminalToTombstone("f4_nosub"), true);
    const r410 = await rawRequest({
      port,
      method: "POST",
      path: "/api/chat",
      headers: { "Content-Type": "application/json" },
      body: { prompt: "no subscribers", idempotencyKey: "f4_nosub" },
    });
    assert.equal(r410.status, 410);
    assert.equal(r410.json.code, "chat_unavailable");
    assert.equal(r410.json.dispatchInvoked, true);
    assert.equal(r410.json.retryAllowed, false);

    const r409 = await rawRequest({
      port,
      method: "POST",
      path: "/api/chat",
      headers: { "Content-Type": "application/json" },
      body: { prompt: "changed prompt", idempotencyKey: "f4_nosub" },
    });
    assert.equal(r409.status, 409);
    assert.equal(r409.json.code, "idempotency_conflict");
    assert.equal(r409.json.dispatchInvoked, false);
  } finally {
    env.mockAgent = prevMock;
    server.close();
    resetMockState();
  }
});

await testF4("F4: toResponseSnapshot forwards validated progressCompleted/progressTotal together or omits both", async () => {
  const mkRaw = (progress) => ({
    id: "resp_prog",
    status: "in_progress",
    output: [
      {
        type: "fal.operation",
        id: "op_1",
        kind: "image_gen",
        name: "Generate image",
        status: "in_progress",
        progress,
      },
    ],
    artifacts: [],
    text: "",
    pending_inputs: [],
    fal: {
      conversation_id: "conv_prog",
      phase: "running",
      sequence_number: 2,
    },
  });

  // Valid integer pair
  const valid = toResponseSnapshot(mkRaw({ completed: 2, total: 5, message: "Step 2" }), false);
  assert.equal(valid.operations[0].progressCompleted, 2);
  assert.equal(valid.operations[0].progressTotal, 5);
  assert.equal(valid.operations[0].progressMessage, "Step 2");

  // Boundary: 0 / 1 valid
  const zeroOne = toResponseSnapshot(mkRaw({ completed: 0, total: 1 }), false);
  assert.equal(zeroOne.operations[0].progressCompleted, 0);
  assert.equal(zeroOne.operations[0].progressTotal, 1);

  // Invalid pairs -> BOTH omitted
  for (const bad of [
    { completed: 2 },
    { total: 5 },
    { completed: -1, total: 5 },
    { completed: 6, total: 5 },
    { completed: 1.5, total: 5 },
    { completed: 1, total: 0 },
    { completed: 1, total: -3 },
    { completed: Number.NaN, total: 5 },
    { completed: 2, total: Number.POSITIVE_INFINITY },
  ]) {
    const snap = toResponseSnapshot(mkRaw(bad), false);
    assert.equal(snap.operations[0].progressCompleted, undefined);
    assert.equal(snap.operations[0].progressTotal, undefined);
  }
});

await testF4("F4: real route-level eviction converts accepted_terminal record to tombstone before deletion (410 replay, 409 conflict)", async () => {
  resetMockState();
  configureMockAgent({ tickDelayMs: 25 });
  const prevMock = env.mockAgent;
  env.mockAgent = true;
  const chatStore = new ChatIdempotencyStore();
  const { server, port } = await startTestApp({ chatStore });
  try {
    // 1. Create a real Mock session via POST /api/chat and let it finish naturally.
    const rTerm = await rawRequest({
      port,
      method: "POST",
      path: "/api/chat",
      headers: { "Content-Type": "application/json" },
      body: { prompt: "evict me terminal", idempotencyKey: "f4_ev_term" },
    });
    assert.equal(rTerm.status, 202);
    const termId = rTerm.json.responseId;
    await sleep(300);

    const beforeEvict = chatStore.getRecordState("f4_ev_term");
    assert.ok(beforeEvict);
    assert.equal(beforeEvict.state, "accepted_terminal");
    assert.equal(beforeEvict.responseId, termId);
    assert.ok(beforeEvict.terminalAt !== null);
    assert.ok(beforeEvict.expiresAt !== null);

    // 2. Fill remaining 99 slots with unlocked mock sessions (100 total).
    for (let i = 0; i < 99; i++) {
      const s = createMockSession(`filler_${i}`, undefined, "image", () => false);
      assert.ok(s);
    }
    assert.equal(getMockSessionCount(), 100);

    // 3. Trigger REAL eviction via the 101st POST /api/chat (NO manual tombstone call!).
    const rTrigger = await rawRequest({
      port,
      method: "POST",
      path: "/api/chat",
      headers: { "Content-Type": "application/json" },
      body: { prompt: "trigger 101st eviction", idempotencyKey: "f4_ev_trigger" },
    });
    assert.equal(rTrigger.status, 202);
    assert.equal(getMockSession(termId), null);

    const afterEvict = chatStore.getRecordState("f4_ev_term");
    assert.ok(afterEvict);
    assert.equal(afterEvict.state, "tombstone");
    assert.equal(afterEvict.responseId, null);
    assert.equal(afterEvict.terminalAt, beforeEvict.terminalAt);
    assert.equal(afterEvict.expiresAt, beforeEvict.expiresAt);

    // 4. GET on evicted session returns 404.
    const rGetEvicted = await rawRequest({
      port,
      method: "GET",
      path: `/api/responses/${termId}`,
    });
    assert.equal(rGetEvicted.status, 404);

    // 5. Same-key same-payload retry returns 410 chat_unavailable (NEVER 202 for deleted session!).
    const r410 = await rawRequest({
      port,
      method: "POST",
      path: "/api/chat",
      headers: { "Content-Type": "application/json" },
      body: { prompt: "evict me terminal", idempotencyKey: "f4_ev_term" },
    });
    assert.equal(r410.status, 410);
    assert.equal(r410.json.code, "chat_unavailable");
    assert.equal(r410.json.dispatchInvoked, true);
    assert.equal(r410.json.retryAllowed, false);

    // 6. Same-key changed-payload retry returns 409 idempotency_conflict.
    const r409 = await rawRequest({
      port,
      method: "POST",
      path: "/api/chat",
      headers: { "Content-Type": "application/json" },
      body: { prompt: "evict me different", idempotencyKey: "f4_ev_term" },
    });
    assert.equal(r409.status, 409);
    assert.equal(r409.json.code, "idempotency_conflict");
    assert.equal(r409.json.dispatchInvoked, false);
    assert.equal(r409.json.retryAllowed, false);
  } finally {
    env.mockAgent = prevMock;
    chatStore.reset();
    server.close();
    resetMockState();
  }
});

await testF4("F4: accepted_active Chat records survive eviction; all-100-protected returns 503 dispatchInvoked:true retryAllowed:true", async () => {
  resetMockState();
  configureMockAgent({ tickDelayMs: 5_000 });
  const prevMock = env.mockAgent;
  env.mockAgent = true;

  // Part A: single accepted_active session + 99 unlocked non-terminal sessions -> active survives Priority 2 eviction!
  const storeA = new ChatIdempotencyStore();
  const { server: sA, port: pA } = await startTestApp({ chatStore: storeA });
  try {
    const rActive = await rawRequest({
      port: pA,
      method: "POST",
      path: "/api/chat",
      headers: { "Content-Type": "application/json" },
      body: { prompt: "clarify active protected", idempotencyKey: "f4_prot_active" },
    });
    assert.equal(rActive.status, 202);
    const activeId = rActive.json.responseId;
    assert.equal(storeA.getRecordState("f4_prot_active").state, "accepted_active");

    // Fill remaining 99 slots with unlocked non-terminal sessions (NOT tracked by storeA)
    for (let i = 0; i < 99; i++) {
      const s = createMockSession(`untracked_${i}`, undefined, "waiting_for_input", () => false);
      assert.ok(s);
    }
    assert.equal(getMockSessionCount(), 100);

    // Trigger Priority 2 eviction via 101st POST /api/chat -> untracked session evicted, activeId SURVIVES!
    const rNext = await rawRequest({
      port: pA,
      method: "POST",
      path: "/api/chat",
      headers: { "Content-Type": "application/json" },
      body: { prompt: "after untracked eviction", idempotencyKey: "f4_prot_next" },
    });
    assert.equal(rNext.status, 202);
    assert.ok(getMockSession(activeId) !== null);

    // Replay returns 202 and GET still finds the live session!
    const rReplay = await rawRequest({
      port: pA,
      method: "POST",
      path: "/api/chat",
      headers: { "Content-Type": "application/json" },
      body: { prompt: "clarify active protected", idempotencyKey: "f4_prot_active" },
    });
    assert.equal(rReplay.status, 202);
    assert.equal(rReplay.json.responseId, activeId);
    assert.equal(rReplay.json.deduplicated, true);
    assert.equal(rReplay.json.replayed, true);
    const rGet = await rawRequest({ port: pA, method: "GET", path: `/api/responses/${activeId}` });
    assert.equal(rGet.status, 200);
  } finally {
    storeA.reset();
    sA.close();
    resetMockState();
  }

  // Part B: 100 accepted_active sessions created across 4 routers sharing storeB -> 101st returns 503 with dispatchInvoked:true, retryAllowed:true!
  const storeB = new ChatIdempotencyStore();
  const servers = [];
  try {
    let firstId = "";
    for (let g = 0; g < 4; g++) {
      const srv = await startTestApp({ chatStore: storeB });
      servers.push(srv.server);
      for (let i = 0; i < 25; i++) {
        const idx = g * 25 + i;
        const r = await rawRequest({
          port: srv.port,
          method: "POST",
          path: "/api/chat",
          headers: { "Content-Type": "application/json" },
          body: { prompt: `clarify locked ${idx}`, idempotencyKey: `f4_all_${idx}` },
        });
        assert.equal(r.status, 202);
        if (idx === 0) firstId = r.json.responseId;
      }
    }
    assert.equal(getMockSessionCount(), 100);
    assert.equal(storeB.getStats().acceptedActive, 100);

    const overflowSrv = await startTestApp({ chatStore: storeB });
    servers.push(overflowSrv.server);
    const r101 = await rawRequest({
      port: overflowSrv.port,
      method: "POST",
      path: "/api/chat",
      headers: { "Content-Type": "application/json" },
      body: { prompt: "clarify overflow 101", idempotencyKey: "f4_all_100" },
    });
    assert.equal(r101.status, 503);
    assert.equal(r101.json.code, "capacity_exceeded");
    assert.equal(r101.json.dispatchInvoked, true);
    assert.equal(r101.json.retryAllowed, true);
    // 101st key was released (not retained), and all 100 active sessions survive!
    assert.equal(storeB.getRecordState("f4_all_100"), null);
    assert.equal(storeB.getStats().usedSlots, 100);
    assert.ok(getMockSession(firstId) !== null);
    const rGetFirst = await rawRequest({ port: overflowSrv.port, method: "GET", path: `/api/responses/${firstId}` });
    assert.equal(rGetFirst.status, 200);
    const rReplayFirst = await rawRequest({
      port: overflowSrv.port,
      method: "POST",
      path: "/api/chat",
      headers: { "Content-Type": "application/json" },
      body: { prompt: "clarify locked 0", idempotencyKey: "f4_all_0" },
    });
    assert.equal(rReplayFirst.status, 202);
    assert.equal(rReplayFirst.json.responseId, firstId);
    assert.equal(rReplayFirst.json.deduplicated, true);
    assert.equal(rReplayFirst.json.replayed, true);
  } finally {
    env.mockAgent = prevMock;
    storeB.reset();
    for (const s of servers) s.close();
    resetMockState();
  }
});

let f3pPassed = 0;
async function testF3P(name, fn) {
  await fn();
  passed += 1;
  f3pPassed += 1;
  console.log(`PASS [${passed}]: ${name}`);
}

await testF3P("F3P: edit SSE stream emits snapshot events ending with terminal done", async () => {
  resetMockState();
  configureMockAgent({ tickDelayMs: 25 });
  const prevMock = env.mockAgent;
  env.mockAgent = true;
  const editStore = new EditJobStore({ maxJobs: 20, retentionMs: 60_000 });
  const app = createApp(undefined, { store: editStore, mockTickDelayMs: 25 });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const port = server.address().port;
  try {
    // Seed a completed Mock session with an image artifact
    const rChat = await rawRequest({
      port,
      method: "POST",
      path: "/api/chat",
      headers: { "Content-Type": "application/json" },
      body: { prompt: "base image for sse edit" },
    });
    assert.equal(rChat.status, 202);
    const baseRespId = rChat.json.responseId;
    const convId = rChat.json.conversationId;
    let baseSnap = null;
    for (let i = 0; i < 40; i++) {
      const g = await rawRequest({ port, method: "GET", path: `/api/responses/${baseRespId}` });
      if (g.status === 200 && g.json.snapshot?.terminal) {
        baseSnap = g.json.snapshot;
        break;
      }
      await sleep(25);
    }
    assert.ok(baseSnap && baseSnap.artifacts.length > 0);
    const artId = baseSnap.artifacts[0].id;

    // Submit Mock edit
    const rEdit = await rawRequest({
      port,
      method: "POST",
      path: "/api/edits",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "f3p_sse_1" },
      body: {
        conversationId: convId,
        source: { responseId: baseRespId, artifactId: artId, fileIndex: 0 },
        prompt: "add warm sunset glow",
      },
    });
    assert.equal(rEdit.status, 202);
    const editId = rEdit.json.editId;

    // Consume SSE stream end-to-end
    const sse = await rawRequest({
      port,
      method: "GET",
      path: `/api/edits/${editId}/stream`,
    });
    assert.equal(sse.status, 200);
    assert.equal(sse.headers["cache-control"], "no-cache, no-transform");
    const blocks = sse.text.split(/\r?\n\r?\n/).filter(Boolean);
    const events = blocks.map((b) => {
      const lines = b.split(/\r?\n/);
      const evLine = lines.find((l) => l.startsWith("event:"));
      const dataLine = lines.find((l) => l.startsWith("data:"));
      return {
        event: evLine ? evLine.slice(6).trim() : "",
        data: dataLine ? JSON.parse(dataLine.slice(5).trim()) : null,
      };
    });
    const snapEvents = events.filter((e) => e.event === "snapshot");
    assert.ok(snapEvents.length >= 1, "Expected at least one SSE snapshot event");
    const lastSnap = snapEvents[snapEvents.length - 1].data;
    assert.equal(lastSnap.id, editId);
    assert.equal(lastSnap.kind, "edit");
    assert.equal(lastSnap.terminal, true);
    assert.equal(lastSnap.status, "completed");
    assert.equal(lastSnap.source.responseId, baseRespId);
    const doneEvent = events.find((e) => e.event === "done");
    assert.ok(doneEvent, "Expected terminal done SSE event");
  } finally {
    editStore.reset();
    env.mockAgent = prevMock;
    server.close();
    resetMockState();
  }
});

await testF3P("F3P: chained Mock edits preserve lineage referencing edit #1", async () => {
  resetMockState();
  configureMockAgent({ tickDelayMs: 25 });
  const prevMock = env.mockAgent;
  env.mockAgent = true;
  const editStore = new EditJobStore({ maxJobs: 20, retentionMs: 60_000 });
  const app = createApp(undefined, { store: editStore, mockTickDelayMs: 25 });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const port = server.address().port;
  try {
    const rChat = await rawRequest({
      port,
      method: "POST",
      path: "/api/chat",
      headers: { "Content-Type": "application/json" },
      body: { prompt: "base image for chained edit" },
    });
    assert.equal(rChat.status, 202);
    const baseRespId = rChat.json.responseId;
    const convId = rChat.json.conversationId;
    let baseSnap = null;
    for (let i = 0; i < 40; i++) {
      const g = await rawRequest({ port, method: "GET", path: `/api/responses/${baseRespId}` });
      if (g.status === 200 && g.json.snapshot?.terminal) {
        baseSnap = g.json.snapshot;
        break;
      }
      await sleep(25);
    }
    assert.ok(baseSnap && baseSnap.artifacts.length > 0);
    const baseArtId = baseSnap.artifacts[0].id;

    // Edit #1 from base response
    const rEdit1 = await rawRequest({
      port,
      method: "POST",
      path: "/api/edits",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "f3p_chain_1" },
      body: {
        conversationId: convId,
        source: { responseId: baseRespId, artifactId: baseArtId, fileIndex: 0 },
        prompt: "first edit pass",
      },
    });
    assert.equal(rEdit1.status, 202);
    const edit1Id = rEdit1.json.editId;
    let snap1 = null;
    for (let i = 0; i < 40; i++) {
      const g = await rawRequest({ port, method: "GET", path: `/api/edits/${edit1Id}` });
      if (g.status === 200 && g.json.snapshot?.terminal) {
        snap1 = g.json.snapshot;
        break;
      }
      await sleep(25);
    }
    assert.ok(snap1 && snap1.status === "completed" && snap1.artifacts.length > 0);
    const edit1ArtId = snap1.artifacts[0].id;

    // Edit #2 chained from Edit #1's editId/artifactId/fileIndex: 0
    const rEdit2 = await rawRequest({
      port,
      method: "POST",
      path: "/api/edits",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "f3p_chain_2" },
      body: {
        conversationId: convId,
        source: { responseId: edit1Id, artifactId: edit1ArtId, fileIndex: 0 },
        prompt: "second chained edit pass",
      },
    });
    assert.equal(rEdit2.status, 202);
    const edit2Id = rEdit2.json.editId;
    assert.deepEqual(rEdit2.json.source, {
      responseId: edit1Id,
      artifactId: edit1ArtId,
      fileIndex: 0,
    });

    let snap2 = null;
    for (let i = 0; i < 40; i++) {
      const g = await rawRequest({ port, method: "GET", path: `/api/edits/${edit2Id}` });
      if (g.status === 200 && g.json.snapshot?.terminal) {
        snap2 = g.json.snapshot;
        break;
      }
      await sleep(25);
    }
    assert.ok(snap2 && snap2.status === "completed");
    assert.deepEqual(snap2.source, {
      responseId: edit1Id,
      artifactId: edit1ArtId,
      fileIndex: 0,
    });
    assert.equal(snap2.conversationId, convId);
  } finally {
    editStore.reset();
    env.mockAgent = prevMock;
    server.close();
    resetMockState();
  }
});

f1Passed = passed - f3Passed - f4Passed - f3pPassed;
console.log(`\nALL ${passed} BACKEND TESTS PASSED (${f1Passed} Feature 1 + ${f3Passed} Feature 3 + ${f4Passed} Feature 4 + ${f3pPassed} Phase 3)`);
