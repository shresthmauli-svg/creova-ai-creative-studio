import crypto from "node:crypto";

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
 * Legacy single-process bounded idempotency store kept intact for existing
 * scripts/verify.mjs [5/7] unit assertions.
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

// -----------------------------------------------------------------------------
// Feature 4: Payload- & mode-bound POST /api/chat idempotency store
// -----------------------------------------------------------------------------

export const CHAT_IDEMPOTENCY_TUPLE_VERSION = "v1" as const;
export const CHAT_MAX_ENTRIES = 500;
export const CHAT_TERMINAL_RETENTION_MS = 10 * 60 * 1000; // 10 minutes
export const CHAT_EARLY_TERMINAL_TTL_MS = 5 * 60 * 1000; // 5 minutes
export const CHAT_MAX_EARLY_TERMINAL = 500;

export type ChatIdempotencyState =
  | "in_flight"
  | "accepted_active"
  | "accepted_terminal"
  | "uncertain"
  | "tombstone";

export type ChatWaiterOutcome =
  | {
      kind: "accepted";
      task: AcceptedTask;
      recordedMode: "mock" | "live";
    }
  | {
      kind: "pre_dispatch_error";
      httpStatus: number;
      code: string;
      message: string;
      dispatchInvoked?: boolean;
    }
  | {
      kind: "uncertain";
      httpStatus: number;
      code: "chat_uncertain";
      message: string;
      recordedMode: "mock" | "live";
      responseId: string | null;
    };

interface ChatIdempotencyRecord {
  idempotencyKey: string;
  effectiveMode: "mock" | "live";
  payloadHash: string;
  state: ChatIdempotencyState;
  task: AcceptedTask | null;
  responseId: string | null;
  terminalAt: number | null;
  expiresAt: number | null;
  waiterPromise: Promise<ChatWaiterOutcome> | null;
  resolveWaiter: ((outcome: ChatWaiterOutcome) => void) | null;
}

export interface ChatIdempotencyStoreOptions {
  maxEntries?: number;
  terminalRetentionMs?: number;
  earlyTerminalTtlMs?: number;
  maxEarlyTerminal?: number;
  now?: () => number;
}

/**
 * Canonical v1 SHA-256 identity hash for POST /api/chat.
 * Excludes idempotencyKey itself. normalizedConversationId MUST be string | null.
 */
export function computeCanonicalChatHash(params: {
  effectiveMode: "mock" | "live";
  normalizedPrompt: string;
  normalizedConversationId: string | null;
}): string {
  const canonical = JSON.stringify([
    CHAT_IDEMPOTENCY_TUPLE_VERSION,
    "chat",
    params.effectiveMode,
    params.normalizedPrompt,
    params.normalizedConversationId,
  ]);
  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
}

export type ChatBeginResult =
  | {
      kind: "acquired";
      completeAccepted: (task: AcceptedTask) => void;
      failPreDispatch: (
        httpStatus: number,
        code: string,
        message: string,
        dispatchInvoked?: boolean
      ) => void;
      markUncertain: (httpStatus: number, message: string, responseId?: string | null) => void;
    }
  | {
      kind: "coalesced";
      promise: Promise<ChatWaiterOutcome>;
    }
  | {
      kind: "replay";
      task: AcceptedTask;
      recordedMode: "mock" | "live";
    }
  | {
      kind: "mode_conflict";
      recordedMode: "mock" | "live";
      currentMode: "mock" | "live";
    }
  | {
      kind: "payload_conflict";
    }
  | {
      kind: "uncertain";
      recordedMode: "mock" | "live";
      responseId: string | null;
    }
  | {
      kind: "tombstone";
      recordedMode: "mock" | "live";
    }
  | {
      kind: "capacity_full";
    };

/**
 * Single-process, in-memory payload- and mode-bound idempotency store for POST /api/chat.
 *
 * Pool accounting:
 * - Single shared `maxEntries` pool (default 500) covering:
 *   `in_flight + uncertain + accepted_active + accepted_terminal + tombstones`.
 * - Converting `accepted_terminal` -> `tombstone` releases payload/session data and the
 *   reverse index entry only; the idempotency slot stays occupied until expiry.
 * - `in_flight`, `uncertain`, `accepted_active`, and unexpired `tombstones` are NEVER
 *   evicted to admit new work (capacity exhaustion fails closed).
 * - Process restart clears all records and ends the protection window; restart is NOT
 *   reconciliation and does not imply an upstream operation stopped or failed.
 */
export class ChatIdempotencyStore {
  private readonly records = new Map<string, ChatIdempotencyRecord>();
  private readonly responseIdToKey = new Map<string, string>();
  private readonly earlyTerminalBuffer = new Map<string, number>();

  private readonly maxEntries: number;
  private readonly terminalRetentionMs: number;
  private readonly earlyTerminalTtlMs: number;
  private readonly maxEarlyTerminal: number;
  private readonly now: () => number;

  constructor(opts: ChatIdempotencyStoreOptions = {}) {
    this.maxEntries = opts.maxEntries ?? CHAT_MAX_ENTRIES;
    this.terminalRetentionMs = opts.terminalRetentionMs ?? CHAT_TERMINAL_RETENTION_MS;
    this.earlyTerminalTtlMs = opts.earlyTerminalTtlMs ?? CHAT_EARLY_TERMINAL_TTL_MS;
    this.maxEarlyTerminal = opts.maxEarlyTerminal ?? CHAT_MAX_EARLY_TERMINAL;
    this.now = opts.now ?? (() => Date.now());
  }

  private safeDeleteReverseIndex(responseId: string | null, ownerKey: string): void {
    if (!responseId) return;
    if (this.responseIdToKey.get(responseId) === ownerKey) {
      this.responseIdToKey.delete(responseId);
    }
  }

  private pruneExpired(t: number): void {
    for (const [key, rec] of this.records) {
      if (
        (rec.state === "accepted_terminal" || rec.state === "tombstone") &&
        rec.expiresAt !== null &&
        rec.expiresAt <= t
      ) {
        this.safeDeleteReverseIndex(rec.responseId, key);
        this.records.delete(key);
      }
    }
    for (const [rid, terminalAt] of this.earlyTerminalBuffer) {
      if (terminalAt + this.earlyTerminalTtlMs <= t) {
        this.earlyTerminalBuffer.delete(rid);
      }
    }
  }

  private recordEarlyTerminal(responseId: string, terminalAt: number, t: number): void {
    this.pruneExpired(t);
    const existing = this.earlyTerminalBuffer.get(responseId);
    if (existing !== undefined) {
      if (terminalAt < existing) {
        this.earlyTerminalBuffer.set(responseId, terminalAt);
      }
      return;
    }
    while (this.earlyTerminalBuffer.size >= this.maxEarlyTerminal) {
      const oldest = this.earlyTerminalBuffer.keys().next().value;
      if (oldest === undefined) break;
      this.earlyTerminalBuffer.delete(oldest);
    }
    this.earlyTerminalBuffer.set(responseId, terminalAt);
  }

  private applyTerminalToRecord(rec: ChatIdempotencyRecord, terminalAt: number): void {
    if (rec.state === "accepted_active") {
      rec.state = "accepted_terminal";
      rec.terminalAt = terminalAt;
      rec.expiresAt = terminalAt + this.terminalRetentionMs;
      return;
    }
    if (rec.state === "accepted_terminal") {
      // Preserve earliest terminalAt on repeated markTerminal() calls.
      if (rec.terminalAt === null || terminalAt < rec.terminalAt) {
        rec.terminalAt = terminalAt;
        rec.expiresAt = terminalAt + this.terminalRetentionMs;
      }
    }
  }

  begin(params: {
    idempotencyKey: string;
    effectiveMode: "mock" | "live";
    payloadHash: string;
  }): ChatBeginResult {
    const t = this.now();
    this.pruneExpired(t);

    const existing = this.records.get(params.idempotencyKey);
    if (existing) {
      // 1. Mode conflict checked FIRST (wins even if payload also differs).
      if (existing.effectiveMode !== params.effectiveMode) {
        return {
          kind: "mode_conflict",
          recordedMode: existing.effectiveMode,
          currentMode: params.effectiveMode,
        };
      }
      // 2. Payload conflict checked SECOND.
      if (existing.payloadHash !== params.payloadHash) {
        return { kind: "payload_conflict" };
      }
      // 3. State check.
      if (existing.state === "in_flight" && existing.waiterPromise) {
        return { kind: "coalesced", promise: existing.waiterPromise };
      }
      if (
        (existing.state === "accepted_active" || existing.state === "accepted_terminal") &&
        existing.task
      ) {
        return {
          kind: "replay",
          task: existing.task,
          recordedMode: existing.effectiveMode,
        };
      }
      if (existing.state === "tombstone") {
        return { kind: "tombstone", recordedMode: existing.effectiveMode };
      }
      return {
        kind: "uncertain",
        recordedMode: existing.effectiveMode,
        responseId: existing.responseId,
      };
    }

    // Shared pool cap check — NEVER evict in_flight, uncertain, accepted_active, or unexpired tombstones.
    if (this.records.size >= this.maxEntries) {
      return { kind: "capacity_full" };
    }

    let resolveWaiter: ((outcome: ChatWaiterOutcome) => void) | null = null;
    const waiterPromise = new Promise<ChatWaiterOutcome>((resolve) => {
      resolveWaiter = resolve;
    });

    const rec: ChatIdempotencyRecord = {
      idempotencyKey: params.idempotencyKey,
      effectiveMode: params.effectiveMode,
      payloadHash: params.payloadHash,
      state: "in_flight",
      task: null,
      responseId: null,
      terminalAt: null,
      expiresAt: null,
      waiterPromise,
      resolveWaiter,
    };
    this.records.set(params.idempotencyKey, rec);

    let settled = false;
    const finishWaiter = (outcome: ChatWaiterOutcome) => {
      const fn = rec.resolveWaiter;
      rec.resolveWaiter = null;
      rec.waiterPromise = null;
      if (fn) fn(outcome);
    };

    return {
      kind: "acquired",
      completeAccepted: (task: AcceptedTask) => {
        if (settled) return;
        settled = true;
        rec.task = task;
        rec.responseId = task.responseId;
        rec.state = "accepted_active";
        this.responseIdToKey.set(task.responseId, rec.idempotencyKey);

        // Drain early-terminal buffer if completion raced ahead of reverse-index install.
        const earlyAt = this.earlyTerminalBuffer.get(task.responseId);
        if (earlyAt !== undefined) {
          this.earlyTerminalBuffer.delete(task.responseId);
          this.applyTerminalToRecord(rec, earlyAt);
        }

        finishWaiter({
          kind: "accepted",
          task,
          recordedMode: rec.effectiveMode,
        });
      },
      failPreDispatch: (
        httpStatus: number,
        code: string,
        message: string,
        dispatchInvoked?: boolean
      ) => {
        if (settled) return;
        settled = true;
        this.safeDeleteReverseIndex(rec.responseId, rec.idempotencyKey);
        this.records.delete(rec.idempotencyKey);
        finishWaiter({
          kind: "pre_dispatch_error",
          httpStatus,
          code,
          message,
          ...(dispatchInvoked !== undefined ? { dispatchInvoked } : {}),
        });
      },
      markUncertain: (httpStatus: number, message: string, responseId: string | null = null) => {
        if (settled) return;
        settled = true;
        rec.state = "uncertain";
        rec.task = null;
        rec.responseId = responseId;
        rec.terminalAt = null;
        rec.expiresAt = null;
        if (responseId) {
          this.responseIdToKey.set(responseId, rec.idempotencyKey);
        }
        finishWaiter({
          kind: "uncertain",
          httpStatus,
          code: "chat_uncertain",
          message,
          recordedMode: rec.effectiveMode,
          responseId,
        });
      },
    };
  }

  /** Idempotent terminal transition; preserves earliest terminalAt across repeated calls. */
  markTerminalByResponseId(responseId: string, nowMs?: number): void {
    const t = nowMs ?? this.now();
    this.pruneExpired(t);
    const key = this.responseIdToKey.get(responseId);
    if (!key) {
      this.recordEarlyTerminal(responseId, t, t);
      return;
    }
    const rec = this.records.get(key);
    if (!rec || rec.responseId !== responseId) {
      this.recordEarlyTerminal(responseId, t, t);
      return;
    }
    this.applyTerminalToRecord(rec, t);
  }

  /**
   * Returns true if the given responseId is protected by an active or uncertain
   * Chat idempotency record and must NOT be evicted from the backing session store.
   * Accepted-terminal records are NOT protected here; they must be converted to a
   * tombstone via evictAcceptedTerminalByResponseId() before session deletion.
   */
  isResponseProtected(responseId: string, nowMs?: number): boolean {
    const t = nowMs ?? this.now();
    this.pruneExpired(t);
    const key = this.responseIdToKey.get(responseId);
    if (!key) return false;
    const rec = this.records.get(key);
    if (!rec || rec.responseId !== responseId) return false;
    return rec.state === "accepted_active" || rec.state === "uncertain";
  }

  /**
   * Converts the accepted_terminal record mapped to responseId (if any) into a
   * tombstone before the backing session is deleted, preserving terminalAt/expiresAt
   * and keeping the idempotency slot occupied until expiry.
   */
  evictAcceptedTerminalByResponseId(responseId: string, nowMs?: number): boolean {
    const t = nowMs ?? this.now();
    this.pruneExpired(t);
    const key = this.responseIdToKey.get(responseId);
    if (!key) return false;
    const rec = this.records.get(key);
    if (!rec || rec.responseId !== responseId || rec.state !== "accepted_terminal") {
      return false;
    }
    return this.evictAcceptedTerminalToTombstone(key, t);
  }

  /**
   * Converts an accepted_terminal record into a tombstone: releases response payload
   * data and reverse index entry ONLY; the idempotency slot stays occupied until expiry.
   */
  evictAcceptedTerminalToTombstone(idempotencyKey: string, nowMs?: number): boolean {
    const t = nowMs ?? this.now();
    this.pruneExpired(t);
    const rec = this.records.get(idempotencyKey);
    if (!rec || rec.state !== "accepted_terminal") return false;
    this.safeDeleteReverseIndex(rec.responseId, idempotencyKey);
    rec.state = "tombstone";
    rec.task = null;
    rec.responseId = null;
    if (rec.expiresAt === null) {
      rec.terminalAt = rec.terminalAt ?? t;
      rec.expiresAt = rec.terminalAt + this.terminalRetentionMs;
    }
    return true;
  }

  getRecordState(idempotencyKey: string, nowMs?: number): {
    state: ChatIdempotencyState;
    effectiveMode: "mock" | "live";
    payloadHash: string;
    terminalAt: number | null;
    expiresAt: number | null;
    responseId: string | null;
  } | null {
    const t = nowMs ?? this.now();
    this.pruneExpired(t);
    const rec = this.records.get(idempotencyKey);
    if (!rec) return null;
    return {
      state: rec.state,
      effectiveMode: rec.effectiveMode,
      payloadHash: rec.payloadHash,
      terminalAt: rec.terminalAt,
      expiresAt: rec.expiresAt,
      responseId: rec.responseId,
    };
  }

  getStats(nowMs?: number) {
    const t = nowMs ?? this.now();
    this.pruneExpired(t);
    let inFlight = 0;
    let uncertain = 0;
    let acceptedActive = 0;
    let acceptedTerminal = 0;
    let tombstones = 0;
    for (const rec of this.records.values()) {
      if (rec.state === "in_flight") inFlight += 1;
      else if (rec.state === "uncertain") uncertain += 1;
      else if (rec.state === "accepted_active") acceptedActive += 1;
      else if (rec.state === "accepted_terminal") acceptedTerminal += 1;
      else if (rec.state === "tombstone") tombstones += 1;
    }
    return {
      usedSlots: this.records.size,
      inFlight,
      uncertain,
      acceptedActive,
      acceptedTerminal,
      tombstones,
      reverseIndexSize: this.responseIdToKey.size,
      earlyTerminalSize: this.earlyTerminalBuffer.size,
    };
  }

  reset(): void {
    this.records.clear();
    this.responseIdToKey.clear();
    this.earlyTerminalBuffer.clear();
  }
}

export const chatRequestStore = new ChatIdempotencyStore();
