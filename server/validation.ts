import crypto from "node:crypto";
import type { AnswerPayload, ClarificationAnswerEntry } from "../shared/types.js";

export const MAX_OPAQUE_ID_LENGTH = 128;
export const MAX_IDEMPOTENCY_KEY_LENGTH = 128;
export const MAX_FREE_TEXT_LENGTH = 1000;
export const MAX_ANSWERS_COUNT = 20;
export const MAX_SELECTED_OPTIONS_PER_QUESTION = 20;

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const ENCODED_BAD_RE = /%(?:0a|0d|2f|5c|00)/i;
const PRINTABLE_ASCII_NO_COMMA_RE = /^[\x21-\x7e]+$/;

export interface ValidationResult<T> {
  ok: true;
  value: T;
}

export interface ValidationFailure {
  ok: false;
  code: "invalid_request" | "invalid_idempotency_key";
  message: string;
}

export type ParseResult<T> = ValidationResult<T> | ValidationFailure;

function fail(
  code: "invalid_request" | "invalid_idempotency_key",
  message: string
): ValidationFailure {
  return { ok: false, code, message };
}

/**
 * Validates an opaque identifier WITHOUT trimming or NFC-normalizing.
 * Rejects empty strings, >128 UTF-16 code units, control chars, newlines,
 * encoded newlines (%0A/%0D), encoded slashes (%2F/%5C), and raw slashes.
 */
export function validateOpaqueId(
  value: unknown,
  label: string,
  checkRawEncoded = false
): ParseResult<string> {
  if (typeof value !== "string") {
    return fail("invalid_request", `Invalid ${label}.`);
  }
  if (value.length === 0 || value.length > MAX_OPAQUE_ID_LENGTH) {
    return fail("invalid_request", `Invalid ${label} length.`);
  }
  if (CONTROL_CHAR_RE.test(value)) {
    return fail("invalid_request", `Invalid characters in ${label}.`);
  }
  if (value.includes("/") || value.includes("\\")) {
    return fail("invalid_request", `Invalid separator in ${label}.`);
  }
  if (checkRawEncoded && ENCODED_BAD_RE.test(value)) {
    return fail("invalid_request", `Invalid encoded characters in ${label}.`);
  }
  if (value === "." || value === "..") {
    return fail("invalid_request", `Invalid ${label}.`);
  }
  return { ok: true, value };
}

/**
 * Validates raw Express route `:id` against BOTH raw URL path (for %0A/%2F/%5C)
 * and decoded value.
 */
export function validateRouteResponseId(
  rawOriginalUrl: string,
  decodedId: unknown
): ParseResult<string> {
  const pathPart = (rawOriginalUrl.split("?")[0] ?? "");
  const match = pathPart.match(/^\/api\/responses\/([^/]+)(?:\/(?:answer|stream))?$/);
  if (match && ENCODED_BAD_RE.test(match[1])) {
    return fail("invalid_request", "Invalid encoded characters in response ID.");
  }
  return validateOpaqueId(decodedId, "responseId", true);
}

/**
 * Reads Idempotency-Key strictly from req.rawHeaders (case-insensitive).
 * Rejects missing, multiple occurrences, comma-combined, empty, whitespace,
 * CR/LF, non-ASCII, any byte outside 0x21..0x7E, or length > 128. No trimming.
 */
export function parseIdempotencyKeyHeader(rawHeaders: string[]): ParseResult<string> {
  const values: string[] = [];
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = rawHeaders[i];
    const val = rawHeaders[i + 1];
    if (typeof name === "string" && name.toLowerCase() === "idempotency-key") {
      values.push(typeof val === "string" ? val : "");
    }
  }
  if (values.length === 0) {
    return fail("invalid_idempotency_key", "Missing Idempotency-Key header.");
  }
  if (values.length > 1) {
    return fail("invalid_idempotency_key", "Multiple Idempotency-Key headers are not allowed.");
  }
  const key = values[0];
  if (key.length === 0 || key.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    return fail("invalid_idempotency_key", "Invalid Idempotency-Key length.");
  }
  if (key.includes(",") || !PRINTABLE_ASCII_NO_COMMA_RE.test(key)) {
    return fail(
      "invalid_idempotency_key",
      "Idempotency-Key must be printable ASCII without whitespace or commas."
    );
  }
  return { ok: true, value: key };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export interface ParsedAnswerBody {
  inputRequestId: string;
  answer: AnswerPayload;
}

/**
 * Layer A stateless validation for POST /api/responses/:id/answer.
 * Runs identically in both MOCK_AGENT=true and live mode.
 * Never validates Layer B properties (options, allow_text, multiple, accepted_answers, expires_at).
 */
export function validateAnswerBodyLayerA(body: unknown): ParseResult<ParsedAnswerBody> {
  if (!isPlainObject(body)) {
    return fail("invalid_request", "Request body must be a JSON object.");
  }

  const topKeys = Object.keys(body);
  for (const k of topKeys) {
    if (k !== "input_request_id" && k !== "answer") {
      return fail("invalid_request", `Unexpected property: ${k}.`);
    }
  }

  const idRes = validateOpaqueId(body.input_request_id, "input_request_id");
  if (!idRes.ok) return idRes;

  if (!isPlainObject(body.answer)) {
    return fail("invalid_request", "answer must be a JSON object.");
  }
  const ansObj = body.answer;
  const kind = ansObj.kind;

  if (kind === "approval") {
    for (const k of Object.keys(ansObj)) {
      if (k !== "kind" && k !== "decision") {
        return fail("invalid_request", `Unexpected approval property: ${k}.`);
      }
    }
    if (ansObj.decision !== "approve" && ansObj.decision !== "reject") {
      return fail("invalid_request", "Approval decision must be 'approve' or 'reject'.");
    }
    return {
      ok: true,
      value: {
        inputRequestId: idRes.value,
        answer: { kind: "approval", decision: ansObj.decision },
      },
    };
  }

  if (kind === "answers") {
    for (const k of Object.keys(ansObj)) {
      if (k !== "kind" && k !== "answers") {
        return fail("invalid_request", `Unexpected answers property: ${k}.`);
      }
    }
    if (!Array.isArray(ansObj.answers)) {
      return fail("invalid_request", "answers must be an array.");
    }
    if (ansObj.answers.length === 0 || ansObj.answers.length > MAX_ANSWERS_COUNT) {
      return fail(
        "invalid_request",
        `answers must contain between 1 and ${MAX_ANSWERS_COUNT} entries.`
      );
    }

    const seenQuestionIds = new Set<string>();
    const normalizedEntries: ClarificationAnswerEntry[] = [];

    for (const item of ansObj.answers) {
      if (!isPlainObject(item)) {
        return fail("invalid_request", "Each answer entry must be a JSON object.");
      }
      for (const k of Object.keys(item)) {
        if (k !== "question_id" && k !== "selected_option_ids" && k !== "text") {
          return fail("invalid_request", `Unexpected answer entry property: ${k}.`);
        }
      }

      const qRes = validateOpaqueId(item.question_id, "question_id");
      if (!qRes.ok) return qRes;
      if (seenQuestionIds.has(qRes.value)) {
        return fail("invalid_request", "Duplicate question_id in answers.");
      }
      seenQuestionIds.add(qRes.value);

      if (!Array.isArray(item.selected_option_ids)) {
        return fail("invalid_request", "selected_option_ids must be an array of strings.");
      }
      if (item.selected_option_ids.length > MAX_SELECTED_OPTIONS_PER_QUESTION) {
        return fail(
          "invalid_request",
          `selected_option_ids cannot exceed ${MAX_SELECTED_OPTIONS_PER_QUESTION} items.`
        );
      }

      const seenOptionIds = new Set<string>();
      const optionIds: string[] = [];
      for (const opt of item.selected_option_ids) {
        const oRes = validateOpaqueId(opt, "option_id");
        if (!oRes.ok) return oRes;
        if (seenOptionIds.has(oRes.value)) {
          return fail("invalid_request", "Duplicate option ID in selected_option_ids.");
        }
        seenOptionIds.add(oRes.value);
        optionIds.push(oRes.value);
      }

      let normalizedText: string | undefined;
      if (item.text !== undefined) {
        if (typeof item.text !== "string") {
          return fail("invalid_request", "text must be a string.");
        }
        // Check raw UTF-16 length BEFORE trimming / NFC normalization.
        if (item.text.length > MAX_FREE_TEXT_LENGTH) {
          return fail(
            "invalid_request",
            `Free-text answer must be ${MAX_FREE_TEXT_LENGTH} characters or fewer.`
          );
        }
        const trimmed = item.text.trim();
        if (trimmed.length > 0) {
          const nfc = trimmed.normalize("NFC");
          if (nfc.length > MAX_FREE_TEXT_LENGTH) {
            return fail(
              "invalid_request",
              `Normalized free-text answer must be ${MAX_FREE_TEXT_LENGTH} characters or fewer.`
            );
          }
          normalizedText = nfc;
        }
      }

      if (optionIds.length === 0 && normalizedText === undefined) {
        return fail(
          "invalid_request",
          "Each answer must include at least one option or non-empty text."
        );
      }

      const entry: ClarificationAnswerEntry = {
        question_id: qRes.value,
        selected_option_ids: optionIds,
        ...(normalizedText !== undefined ? { text: normalizedText } : {}),
      };
      normalizedEntries.push(entry);
    }

    return {
      ok: true,
      value: {
        inputRequestId: idRes.value,
        answer: { kind: "answers", answers: normalizedEntries },
      },
    };
  }

  return fail("invalid_request", "answer.kind must be 'answers' or 'approval'.");
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    // Preserve array order (answers[] and selected_option_ids[] are order-sensitive).
    return `[${value.map((v) => stableStringify(v)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(",")}}`;
}

/**
 * Deterministic SHA-256 hex hash of the exact post-sanitization answer payload.
 * Preserves answers[] and selected_option_ids[] ordering.
 */
export function computeCanonicalAnswerHash(answer: AnswerPayload): string {
  const canonical = stableStringify(answer);
  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
}
