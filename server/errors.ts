import { AgentProtocolError, AgentRequestError, ApiError } from "@fal-ai/client";

export interface NormalizedHttpError {
  status: number;
  code: string;
  message: string;
}

function extractStatus(err: unknown): number | undefined {
  if (err instanceof AgentRequestError) {
    if (typeof err.status === "number") return err.status;
    if (err.cause instanceof ApiError) return err.cause.status;
  }
  if (err instanceof ApiError) {
    return err.status;
  }
  if (
    typeof err === "object" &&
    err !== null &&
    "status" in err &&
    typeof (err as { status?: unknown }).status === "number"
  ) {
    return (err as { status: number }).status;
  }
  return undefined;
}

function extractSafeMessage(err: unknown): string {
  if (err instanceof AgentRequestError && err.cause instanceof Error) {
    return err.cause.message;
  }
  if (err instanceof Error) {
    return err.message;
  }
  return "";
}

/**
 * Maps fal Agent SDK / transport errors to safe HTTP responses.
 * Never returns raw stack traces, API keys, or internal server config.
 * Does NOT assume `403 TOP_UP` is the universal Agent API credit-exhaustion shape.
 */
export function normalizeAgentError(err: unknown): NormalizedHttpError {
  if (err instanceof AgentProtocolError) {
    return {
      status: 502,
      code: "agent_protocol_error",
      message: "Received an unexpected response format from the fal Agent service.",
    };
  }

  const status = extractStatus(err);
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
    // Do not assume TOP_UP is universal on Agent API; surface a clear hint only when text matches.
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
