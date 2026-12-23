export interface AcceptedTask {
  responseId: string;
  conversationId: string;
}

interface CacheEntry {
  value: AcceptedTask;
  expiresAt: number;
}

const DEFAULT_TTL_MS = 10 * 60 * 1000; // 10 minutes
const DEFAULT_MAX_ENTRIES = 500;

/**
 * Single-process bounded idempotency store for POST /api/chat.
 *
 * Guarantees (single-process only — does NOT survive restarts or multiple replicas):
 *  - Deduplicates concurrent in-flight calls sharing the same idempotencyKey.
 *  - Caches ONLY accepted 202 { responseId, conversationId } responses.
 *  - Never caches 400, 401, 403, 429, or 5xx errors under an idempotencyKey.
 */
export class AcceptedIdempotencyStore {
  private readonly accepted = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, Promise<AcceptedTask>>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  constructor(ttlMs = DEFAULT_TTL_MS, maxEntries = DEFAULT_MAX_ENTRIES) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
  }

  private pruneExpired(now: number): void {
    for (const [key, entry] of this.accepted) {
      if (entry.expiresAt <= now) {
        this.accepted.delete(key);
      }
    }
  }

  private evictIfFull(): void {
    while (this.accepted.size >= this.maxEntries) {
      const oldestKey = this.accepted.keys().next().value;
      if (oldestKey === undefined) break;
      this.accepted.delete(oldestKey);
    }
  }

  getAccepted(key: string): AcceptedTask | null {
    const now = Date.now();
    this.pruneExpired(now);
    const entry = this.accepted.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= now) {
      this.accepted.delete(key);
      return null;
    }
    return entry.value;
  }

  getInFlight(key: string): Promise<AcceptedTask> | null {
    return this.inFlight.get(key) ?? null;
  }

  /**
   * Executes `factory` once per key while in flight. Only persists the result
   * if the promise resolves (i.e. accepted 202). Errors are never cached.
   */
  async runOnce(
    key: string,
    factory: () => Promise<AcceptedTask>
  ): Promise<{ task: AcceptedTask; deduplicated: boolean }> {
    const cached = this.getAccepted(key);
    if (cached) {
      return { task: cached, deduplicated: true };
    }

    const pending = this.getInFlight(key);
    if (pending) {
      const task = await pending;
      return { task, deduplicated: true };
    }

    const promise = factory();
    this.inFlight.set(key, promise);

    try {
      const task = await promise;
      const now = Date.now();
      this.pruneExpired(now);
      this.evictIfFull();
      this.accepted.set(key, { value: task, expiresAt: now + this.ttlMs });
      return { task, deduplicated: false };
    } finally {
      this.inFlight.delete(key);
    }
  }
}

export const chatIdempotencyStore = new AcceptedIdempotencyStore();
