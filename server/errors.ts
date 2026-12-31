import { AgentProtocolError, AgentRequestError, ApiError } from "@fal-ai/client";

export interface NormalizedHttpError {
  status: number;
  code: string;
  message: string;
}

const SAFE_CODE_RE = /^[a-zA-Z0-9_.-]{1,64}$/;
const URL_WITH_QUERY_RE = /https?:\/\/[^\s"'<>]+/gi;
const AUTH_HEADER_RE = /authorization\s*:\s*[^\s,;]+(\s+[^\s,;]+)?/gi;
const BEARER_RE = /\b(bearer|key)\s+[A-Za-z0-9._:-]{8,}/gi;

export function sanitizeErrorCode(raw: unknown, fallback = "agent_error"): string {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n]/.test(trimmed) || !SAFE_CODE_RE.test(trimmed)) {
    return fallback;
  }
  return trimmed;
}

export function sanitizeErrorMessage(
  raw: unknown,
  fallback = "The agent reported an error.",
  maxLen = 300
): string {
  if (typeof raw !== "string") return fallback;
  const cleaned = raw
    .replace(/[\r\n\t]+/g, " ")
    .replace(URL_WITH_QUERY_RE, "[url]")
    .replace(AUTH_HEADER_RE, "[redacted]")
    .replace(BEARER_RE, "[redacted]")
    .trim();
  if (!cleaned) return fallback;
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

export function sanitizeDisplayLabel(
  raw: unknown,
  fallback: string,
  maxLen = 160
): string {
  if (typeof raw !== "string") return fallback;
  const cleaned = raw
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .replace(URL_WITH_QUERY_RE, "[link]")
    .replace(AUTH_HEADER_RE, "[redacted]")
    .replace(BEARER_RE, "[redacted]")
    .trim();
  if (!cleaned) return fallback;
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

/**
 * Recursively unwraps nested AgentRequestError.cause chains (mutateResponse()
 * in @fal-ai/client@1.11.0-alpha.4 wraps transport's AgentRequestError inside
 * a second AgentRequestError).
 */
export function extractUpstreamStatus(err: unknown): number | undefined {
  const seen = new Set<unknown>();
  let cur: unknown = err;
  while (cur && typeof cur === "object" && !seen.has(cur)) {
    seen.add(cur);
    if (cur instanceof AgentRequestError) {
      if (typeof cur.status === "number") return cur.status;
      cur = cur.cause;
      continue;
    }
    if (cur instanceof ApiError) {
      return cur.status;
    }
    if ("status" in cur && typeof (cur as { status?: unknown }).status === "number") {
      return (cur as { status: number }).status;
    }
    if ("cause" in cur) {
      cur = (cur as { cause?: unknown }).cause;
      continue;
    }
    break;
  }
  return undefined;
}

function hasProtocolErrorInChain(err: unknown): boolean {
  const seen = new Set<unknown>();
  let cur: unknown = err;
  while (cur && typeof cur === "object" && !seen.has(cur)) {
    seen.add(cur);
    if (cur instanceof AgentProtocolError) return true;
    if (cur instanceof Error && cur.name === "AgentProtocolError") return true;
    if ("cause" in cur) {
      cur = (cur as { cause?: unknown }).cause;
      continue;
    }
    break;
  }
  return false;
}

function isTimeoutOrAbortError(err: unknown): boolean {
  const seen = new Set<unknown>();
  let cur: unknown = err;
  while (cur && typeof cur === "object" && !seen.has(cur)) {
    seen.add(cur);
    if (cur instanceof Error) {
      if (cur.name === "TimeoutError" || cur.name === "AbortError") {
        return true;
      }
      if (/timed out/i.test(cur.message)) return true;
    }
    if ("cause" in cur) {
      cur = (cur as { cause?: unknown }).cause;
      continue;
    }
    break;
  }
  return false;
}

function extractSafeMessage(err: unknown): string {
  const seen = new Set<unknown>();
  let cur: unknown = err;
  let lastMessage = "";
  while (cur && typeof cur === "object" && !seen.has(cur)) {
    seen.add(cur);
    if (cur instanceof Error && cur.message) {
      lastMessage = cur.message;
    }
    if ("cause" in cur && (cur as { cause?: unknown }).cause !== undefined) {
      cur = (cur as { cause?: unknown }).cause;
      continue;
    }
    break;
  }
  return lastMessage;
}

function extractStructuredErrorCode(err: unknown): string | null {
  const seen = new Set<unknown>();
  let cur: unknown = err;
  while (cur && typeof cur === "object" && !seen.has(cur)) {
    seen.add(cur);
    if (cur instanceof ApiError && cur.body && typeof cur.body === "object") {
      const b = cur.body as Record<string, unknown>;
      if (b.error && typeof b.error === "object") {
        const c = (b.error as Record<string, unknown>).code;
        if (typeof c === "string") return c;
      }
      if (typeof b.code === "string") return b.code;
    }
    if ("cause" in cur) {
      cur = (cur as { cause?: unknown }).cause;
      continue;
    }
    break;
  }
  return null;
}

/**
 * Existing Phase 1 error normalizer (used by SSE stream and GET /api/responses/:id retrieve).
 * POST /api/chat uses classifyAnswerUpstreamError instead.
 * Preserves Phase 1 behavior verbatim.
 */
export function normalizeAgentError(err: unknown): NormalizedHttpError {
  if (hasProtocolErrorInChain(err)) {
    return {
      status: 502,
      code: "agent_protocol_error",
      message: "Received an unexpected response format from the fal Agent service.",
    };
  }

  const status = extractUpstreamStatus(err);
  const rawMessage = extractSafeMessage(err).toLowerCase();

  if (status === 400 || status === 422) {
    return {
      status: 400,
      code: "invalid_request",
      message: "The request could not be accepted. Check your prompt and try again.",
    };
  }

  if (status === 401) {
    return {
      status: 401,
      code: "invalid_credentials",
      message:
        "Authentication with fal failed. Check that FAL_KEY is valid on the server.",
    };
  }

  if (status === 403) {
    const mentionsTopUp =
      rawMessage.includes("top_up") ||
      rawMessage.includes("credit") ||
      rawMessage.includes("balance") ||
      rawMessage.includes("locked");
    return {
      status: 403,
      code: mentionsTopUp ? "access_denied_billing" : "forbidden",
      message: mentionsTopUp
        ? "Access denied by fal (account lock or billing limit reported). Check your fal balance and key permissions."
        : "Permission denied by fal. Verify your FAL_KEY uses the AGENT permission preset.",
    };
  }

  if (status === 404) {
    return {
      status: 404,
      code: "not_found",
      message: "The requested agent response or conversation was not found.",
    };
  }

  if (status === 409) {
    return {
      status: 409,
      code: "conflict",
      message: "The request conflicted with the current response state. Refresh and try again.",
    };
  }

  if (status === 429) {
    return {
      status: 429,
      code: "rate_limited",
      message: "Too many requests to fal right now. Wait a moment before trying again.",
    };
  }

  if (status !== undefined && status >= 500) {
    return {
      status: 502,
      code: "upstream_error",
      message: "The fal Agent service encountered a temporary server error.",
    };
  }

  return {
    status: 502,
    code: "network_or_agent_error",
    message:
      "Could not reach the fal Agent service. Check your connection and try again.",
  };
}

export interface AnswerUpstreamClassification {
  httpStatus: number;
  code: string;
  message: string;
  outcome: "definite" | "authoritative_resolved" | "uncertain";
  resolvedCode?: "input_not_pending" | "response_terminal" | "input_expired";
}

/**
 * Feature 1 error classifier for POST /api/responses/:id/answer.
 * Strictly separates definite rejections (400/401/403/404/409/410/413/422/429)
 * from uncertain outcomes (408/timeout/abort -> 504 input_uncertain;
 * upstream 5xx incl. 503, network, AgentProtocolError, unknown -> 502 input_uncertain).
 * Never fabricates input_expired/input_not_pending from arbitrary 409/410 statuses.
 */
export function classifyAnswerUpstreamError(err: unknown): AnswerUpstreamClassification {
  if (hasProtocolErrorInChain(err)) {
    return {
      httpStatus: 502,
      code: "input_uncertain",
      message:
        "Received an unexpected response from fal. Check status before trying again.",
      outcome: "uncertain",
    };
  }

  if (isTimeoutOrAbortError(err)) {
    return {
      httpStatus: 504,
      code: "input_uncertain",
      message:
        "Timed out waiting for fal to confirm your answer. The server may still have accepted it — check status before retrying.",
      outcome: "uncertain",
    };
  }

  const status = extractUpstreamStatus(err);
  const rawMessage = extractSafeMessage(err).toLowerCase();
  const structuredCode = extractStructuredErrorCode(err);

  if (status === 400) {
    return {
      httpStatus: 400,
      code: "invalid_request",
      message: "The answer could not be accepted. Check your selection and try again.",
      outcome: "definite",
    };
  }

  if (status === 401) {
    return {
      httpStatus: 401,
      code: "invalid_credentials",
      message:
        "Authentication with fal failed. Check that FAL_KEY is valid on the server.",
      outcome: "definite",
    };
  }

  if (status === 403) {
    const mentionsBilling =
      rawMessage.includes("top_up") ||
      rawMessage.includes("credit") ||
      rawMessage.includes("balance") ||
      rawMessage.includes("locked");
    return {
      httpStatus: 403,
      code: mentionsBilling ? "access_denied_billing" : "forbidden",
      message: mentionsBilling
        ? "Access denied by fal (account lock or billing limit reported). Check your fal balance and key permissions."
        : "Permission denied by fal. Verify your FAL_KEY uses the AGENT permission preset.",
      outcome: "definite",
    };
  }

  if (status === 404) {
    return {
      httpStatus: 404,
      code: "not_found",
      message: "The requested agent response or pending input was not found.",
      outcome: "definite",
    };
  }

  if (status === 408) {
    return {
      httpStatus: 504,
      code: "input_uncertain",
      message:
        "The request timed out before confirmation. Check response status before retrying.",
      outcome: "uncertain",
    };
  }

  if (status === 409) {
    if (
      structuredCode === "input_not_pending" ||
      structuredCode === "response_terminal" ||
      structuredCode === "input_expired"
    ) {
      return {
        httpStatus: 409,
        code: structuredCode,
        message:
          structuredCode === "input_expired"
            ? "This input request has expired."
            : structuredCode === "response_terminal"
              ? "This response has already finished."
              : "This input request is no longer pending.",
        outcome: "authoritative_resolved",
        resolvedCode: structuredCode,
      };
    }
    return {
      httpStatus: 409,
      code: "conflict",
      message:
        "The answer conflicted with the current response state. Refresh to inspect the latest status.",
      outcome: "definite",
    };
  }

  if (status === 410) {
    return {
      httpStatus: 410,
      code: "gone",
      message: "The requested resource is no longer available.",
      outcome: "definite",
    };
  }

  if (status === 413) {
    return {
      httpStatus: 413,
      code: "payload_too_large",
      message: "The answer payload exceeded the maximum allowed size.",
      outcome: "definite",
    };
  }

  if (status === 422) {
    return {
      httpStatus: 422,
      code: "invalid_answer",
      message: "The answer did not match the expected prompt requirements.",
      outcome: "definite",
    };
  }

  if (status === 429) {
    return {
      httpStatus: 429,
      code: "rate_limited",
      message: "Too many requests to fal right now. Wait a moment before trying again.",
      outcome: "definite",
    };
  }

  // All upstream 5xx (including upstream fal 503!), network errors, and unknown statuses are uncertain.
  if (status !== undefined && status >= 500) {
    return {
      httpStatus: 502,
      code: "input_uncertain",
      message:
        "The fal Agent service returned a temporary server error. Your answer may still have been received — check status before retrying.",
      outcome: "uncertain",
    };
  }

  return {
    httpStatus: 502,
    code: "input_uncertain",
    message:
      "Could not confirm whether fal received your answer. Check response status before retrying.",
    outcome: "uncertain",
  };
}
