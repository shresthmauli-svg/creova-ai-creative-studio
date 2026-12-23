import { createFalClient, type AgentClient } from "@fal-ai/client";
import { env } from "./env.js";

let cachedAgent: AgentClient | null = null;
let cachedKey: string | null = null;

/**
 * Returns the server-side fal Agent SDK client.
 * Uses retry.maxRetries: 0 so non-read mutations (responses.create) are never
 * silently retried into duplicate paid requests. Read-only SSE streams still
 * use responses.stream()'s own reconnect loop.
 */
export function getAgentClient(): AgentClient | null {
  if (env.mockAgent) {
    return null;
  }
  const key = env.falKey;
  if (!key) {
    return null;
  }
  if (cachedAgent && cachedKey === key) {
    return cachedAgent;
  }
  cachedKey = key;
  cachedAgent = createFalClient({
    credentials: key,
    retry: { maxRetries: 0 },
  }).agent;
  return cachedAgent;
}

export function logStartupMode(): void {
  if (env.mockAgent) {
    console.log(
      "[CREOVA] Starting in explicit MOCK mode (MOCK_AGENT=true). No fal credits will be used."
    );
    return;
  }
  if (!env.isFalKeyConfigured()) {
    console.warn(
      "[CREOVA] WARNING: Running in LIVE mode, but FAL_KEY is not configured. " +
        "The server will stay up, /api/health will report falKeyConfigured: false, " +
        "and POST /api/chat will return HTTP 503 until FAL_KEY is set or MOCK_AGENT=true."
    );
    return;
  }
  console.log("[CREOVA] Starting in LIVE mode with server-side FAL_KEY configured.");
}
