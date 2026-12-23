import "dotenv/config";
import type { HealthResponse } from "../shared/types.js";

const rawPort = Number.parseInt(process.env.PORT ?? "3001", 10);

export const env = {
  port: Number.isFinite(rawPort) && rawPort > 0 ? rawPort : 3001,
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
  };
}
