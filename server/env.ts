import crypto from "node:crypto";
import "dotenv/config";
import type { HealthResponse } from "../shared/types.js";

const rawPort = Number.parseInt(process.env.PORT ?? "3001", 10);
const bootServerInstanceId = crypto.randomUUID();

export const env = {
  port: Number.isFinite(rawPort) && rawPort > 0 ? rawPort : 3001,
  /** Warning-only boot token regenerated on every process start (not durable recovery). */
  serverInstanceId: bootServerInstanceId,
  /** Mock mode activates ONLY when explicitly set to "true". Never auto-enabled. */
  mockAgent: process.env.MOCK_AGENT === "true",
  get falKey(): string {
    return (process.env.FAL_KEY ?? "").trim();
  },
  isFalKeyConfigured(): boolean {
    return this.falKey.length > 0;
  },
  getMode(): "live" | "mock" {
    return this.mockAgent ? "mock" : "live";
  },
};

export function getHealthState(): HealthResponse {
  return {
    ok: true,
    mode: env.getMode(),
    falKeyConfigured: env.isFalKeyConfigured(),
    liveEditEnabled: false,
    mockEditEnabled: env.mockAgent,
    serverInstanceId: env.serverInstanceId,
  };
}
