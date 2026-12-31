import type { AnswerPayload, ResponseSnapshot } from "../shared/types.js";

export const ANSWER_COOLDOWN_MS = 30_000;
export const ANSWER_RETENTION_MS = 30 * 60_000;
export const MAX_ANSWER_RECORDS = 1_000;
export const MAX_ACTIVE_LOCKS = 500;
export const MAX_TOMBSTONES = 1_000;
export const MAX_FALLBACK_BLOCKS = 1_000;

export type AnswerRecordState =
  | "in_flight"
  | "accepted"
  | "uncertain"
  | "pending_submission"
  | "reconciled_resolved";

export type ResolvedCode =
  | "input_not_pending"
  | "response_terminal"
  | "input_expired";

export interface AnswerRecord {
  recordKey: string; // "answer:" + idempotencyKey
  idempotencyKey: string;
  responseId: string;
  inputRequestId: string;
  canonicalPayloadHash: string;
  normalizedAnswer: AnswerPayload;
  state: AnswerRecordState;
  attemptEpoch: number;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
  uncertainAt?: number;
  pendingSubmissionAt?: number;
  pendingSubmissionTargetId?: string;
  ownProtectionDeferred?: boolean;
  targetProtectionDeferred?: boolean;
  cooldownUntil?: number;
  lastReconciledAt?: number;
  reconcileStartedAt?: number;
  reconcileFinishedAt?: number;
  reconciledSequenceNumber?: number;
  resolvedCode?: ResolvedCode;
}

export interface ActiveLockEntry {
  inputKey: string; // JSON.stringify([responseId, inputRequestId])
  responseId: string;
  inputRequestId: string;
  kind: "owner" | "pending_submission_target";
  ownerRecordKey: string;
  expiresAt: number;
}

export interface TombstoneEntry {
  inputKey: string;
  responseId: string;
  inputRequestId: string;
  ownerRecordKey: string;
  code: ResolvedCode;
  expiresAt: number;
}

export interface FallbackBlockEntry {
  targetKey: string;
  responseId: string;
  inputRequestId: string;
  ownerRecordKey: string;
  expiresAt: number;
}

export function makeInputKey(responseId: string, inputRequestId: string): string {
  return JSON.stringify([responseId, inputRequestId]);
}

export type AcquireResult =
  | {
      kind: "acquired";
      record: AnswerRecord;
      attemptEpoch: number;
      isRetry: boolean;
      priorState: AnswerRecordState | null;
    }
  | { kind: "duplicate_accepted"; record: AnswerRecord }
  | {
      kind: "error";
      httpStatus: number;
      code: string;
      message: string;
      retryAfterSeconds?: number;
      reconciliationRequired?: boolean;
      refreshRequired?: boolean;
      pendingSubmission?: boolean;
    };

export interface AnswerStoreOptions {
  now?: () => number;
  cooldownMs?: number;
  retentionMs?: number;
  maxRecords?: number;
  maxActiveLocks?: number;
  maxTombstones?: number;
  maxFallbackBlocks?: number;
}

/**
 * Single-process, in-memory idempotency + tombstone + active-lock +
 * multi-owner fallback target-block store for POST /api/responses/:id/answer.
 *
 * NOT distributed across multiple workers and NOT durable across restarts.
 */
export class AnswerStateStore {
  private readonly records = new Map<string, AnswerRecord>();
  private readonly activeLocks = new Map<string, ActiveLockEntry>();
  private readonly tombstones = new Map<string, TombstoneEntry>();
  // Map<targetKey, Map<ownerRecordKey, FallbackBlockEntry>>
  private readonly fallbackBlocks = new Map<string, Map<string, FallbackBlockEntry>>();
  private totalFallbackBlocks = 0;
  // Bounded by MAX_ANSWER_RECORDS: owners whose own-input and/or cross-input
  // target protection could not fit in activeLocks or fallbackBlocks during
  // capacity exhaustion. Keyed by owner recordKey (deduplicated per owner).
  private readonly deferredOwnerKeys = new Set<string>();
  // Store-wide monotonically increasing epoch (prevents stale callback collision
  // after record eviction/expiry and recreation with the same Idempotency-Key).
  private nextAttemptEpoch = 1;

  private readonly now: () => number;
  private readonly cooldownMs: number;
  private readonly retentionMs: number;
  private readonly maxRecords: number;
  private readonly maxActiveLocks: number;
  private readonly maxTombstones: number;
  private readonly maxFallbackBlocks: number;

  constructor(opts: AnswerStoreOptions = {}) {
    this.now = opts.now ?? (() => Date.now());
    this.cooldownMs = opts.cooldownMs ?? ANSWER_COOLDOWN_MS;
    this.retentionMs = opts.retentionMs ?? ANSWER_RETENTION_MS;
    this.maxRecords = opts.maxRecords ?? MAX_ANSWER_RECORDS;
    this.maxActiveLocks = opts.maxActiveLocks ?? MAX_ACTIVE_LOCKS;
    this.maxTombstones = opts.maxTombstones ?? MAX_TOMBSTONES;
    this.maxFallbackBlocks = opts.maxFallbackBlocks ?? MAX_FALLBACK_BLOCKS;
  }

  private allocateEpoch(): number {
    return this.nextAttemptEpoch++;
  }

  private getCooldownRemainingSeconds(cooldownUntil: number | undefined, t: number): number {
    if (!cooldownUntil || cooldownUntil <= t) return 0;
    return Math.min(
      Math.ceil(this.cooldownMs / 1000),
      Math.ceil((cooldownUntil - t) / 1000)
    );
  }

  private isRecordProtected(rec: AnswerRecord, t: number): boolean {
    if (rec.state === "in_flight") return true;
    if (rec.state === "pending_submission") return rec.expiresAt > t;
    if (rec.state === "uncertain") return rec.expiresAt > t;
    return false;
  }

  private removeFallbackBlock(targetKey: string, ownerRecordKey: string): void {
    const inner = this.fallbackBlocks.get(targetKey);
    if (!inner) return;
    if (inner.delete(ownerRecordKey)) {
      this.totalFallbackBlocks -= 1;
    }
    if (inner.size === 0) {
      this.fallbackBlocks.delete(targetKey);
    }
  }

  private hasExternalFallbackBlock(targetKey: string, excludeOwnerRecordKey?: string): boolean {
    const inner = this.fallbackBlocks.get(targetKey);
    if (!inner || inner.size === 0) return false;
    if (!excludeOwnerRecordKey) return true;
    for (const owner of inner.keys()) {
      if (owner !== excludeOwnerRecordKey) return true;
    }
    return false;
  }

  private isRecordDeferred(rec: AnswerRecord): boolean {
    return Boolean(rec.ownProtectionDeferred || rec.targetProtectionDeferred);
  }

  private syncDeferredOwnerKey(rec: AnswerRecord): void {
    if (this.isRecordDeferred(rec)) {
      this.deferredOwnerKeys.add(rec.recordKey);
    } else {
      this.deferredOwnerKeys.delete(rec.recordKey);
    }
  }

  private hasDeferredTargetProtection(
    responseId: string,
    inputRequestId: string,
    excludeOwnerRecordKey: string | undefined,
    t: number
  ): boolean {
    if (this.deferredOwnerKeys.size === 0) return false;
    for (const ownerKey of this.deferredOwnerKeys) {
      if (excludeOwnerRecordKey && ownerKey === excludeOwnerRecordKey) continue;
      const owner = this.records.get(ownerKey);
      if (
        !owner ||
        owner.state !== "pending_submission" ||
        owner.expiresAt <= t ||
        owner.responseId !== responseId
      ) {
        continue;
      }
      if (owner.ownProtectionDeferred && owner.inputRequestId === inputRequestId) {
        return true;
      }
      if (
        owner.targetProtectionDeferred &&
        owner.pendingSubmissionTargetId === inputRequestId
      ) {
        return true;
      }
    }
    return false;
  }

  private removeOwnedOwnFallbackAndDeferred(rec: AnswerRecord): void {
    rec.ownProtectionDeferred = undefined;
    const ownKey = makeInputKey(rec.responseId, rec.inputRequestId);
    this.removeFallbackBlock(ownKey, rec.recordKey);
    this.syncDeferredOwnerKey(rec);
  }

  private removeOwnedTargetProtections(rec: AnswerRecord): void {
    rec.targetProtectionDeferred = undefined;
    if (
      rec.pendingSubmissionTargetId &&
      rec.pendingSubmissionTargetId !== rec.inputRequestId
    ) {
      const targetKey = makeInputKey(rec.responseId, rec.pendingSubmissionTargetId);
      const lock = this.activeLocks.get(targetKey);
      if (
        lock &&
        lock.kind === "pending_submission_target" &&
        lock.ownerRecordKey === rec.recordKey
      ) {
        this.activeLocks.delete(targetKey);
      }
      this.removeFallbackBlock(targetKey, rec.recordKey);
    }
    this.syncDeferredOwnerKey(rec);
  }

  private ensureOwnProtection(rec: AnswerRecord, t: number): boolean {
    const ownKey = makeInputKey(rec.responseId, rec.inputRequestId);
    const existingOwnLock = this.activeLocks.get(ownKey);
    // Already protected by this owner's own active lock.
    if (existingOwnLock && existingOwnLock.ownerRecordKey === rec.recordKey) {
      existingOwnLock.expiresAt = rec.expiresAt;
      rec.ownProtectionDeferred = undefined;
      this.removeFallbackBlock(ownKey, rec.recordKey);
      this.syncDeferredOwnerKey(rec);
      return true;
    }

    if (!existingOwnLock && this.ensureActiveLockCapacity(t)) {
      this.activeLocks.set(ownKey, {
        inputKey: ownKey,
        responseId: rec.responseId,
        inputRequestId: rec.inputRequestId,
        kind: "owner",
        ownerRecordKey: rec.recordKey,
        expiresAt: rec.expiresAt,
      });
      rec.ownProtectionDeferred = undefined;
      this.removeFallbackBlock(ownKey, rec.recordKey);
      this.syncDeferredOwnerKey(rec);
      return true;
    }

    // Contention OR active-lock saturation -> install owner-tagged fallback block on own input.
    const installed = this.installFallbackBlock(
      ownKey,
      rec.responseId,
      rec.inputRequestId,
      rec.recordKey,
      rec.expiresAt,
      t
    );
    if (installed) {
      rec.ownProtectionDeferred = undefined;
      this.syncDeferredOwnerKey(rec);
      return true;
    }

    // Both active-lock & fallback capacities exhausted: retain bounded deferred own-input protection.
    rec.ownProtectionDeferred = true;
    this.syncDeferredOwnerKey(rec);
    return false;
  }

  private ensureTargetProtection(
    rec: AnswerRecord,
    targetInputRequestId: string,
    t: number
  ): boolean {
    // Same-input target: delegated to owner's own protection; never clear ownProtectionDeferred.
    if (targetInputRequestId === rec.inputRequestId) {
      rec.targetProtectionDeferred = undefined;
      this.syncDeferredOwnerKey(rec);
      return true;
    }

    const targetKey = makeInputKey(rec.responseId, targetInputRequestId);
    const existingTargetLock = this.activeLocks.get(targetKey);
    // Already protected by this owner's active target lock.
    if (
      existingTargetLock &&
      existingTargetLock.kind === "pending_submission_target" &&
      existingTargetLock.ownerRecordKey === rec.recordKey
    ) {
      existingTargetLock.expiresAt = rec.expiresAt;
      rec.targetProtectionDeferred = undefined;
      this.removeFallbackBlock(targetKey, rec.recordKey);
      this.syncDeferredOwnerKey(rec);
      return true;
    }

    if (!existingTargetLock && this.ensureActiveLockCapacity(t)) {
      this.activeLocks.set(targetKey, {
        inputKey: targetKey,
        responseId: rec.responseId,
        inputRequestId: targetInputRequestId,
        kind: "pending_submission_target",
        ownerRecordKey: rec.recordKey,
        expiresAt: rec.expiresAt,
      });
      rec.targetProtectionDeferred = undefined;
      this.removeFallbackBlock(targetKey, rec.recordKey);
      this.syncDeferredOwnerKey(rec);
      return true;
    }

    // Contention OR active-lock saturation -> install owner-tagged fallback target block.
    const installed = this.installFallbackBlock(
      targetKey,
      rec.responseId,
      targetInputRequestId,
      rec.recordKey,
      rec.expiresAt,
      t
    );
    if (installed) {
      rec.targetProtectionDeferred = undefined;
      this.syncDeferredOwnerKey(rec);
      return true;
    }

    // Both active-lock & fallback capacities exhausted: retain bounded deferred target protection on owner record.
    rec.targetProtectionDeferred = true;
    this.syncDeferredOwnerKey(rec);
    return false;
  }

  private removeRecordLinkedArtifacts(rec: AnswerRecord): void {
    const inputKey = makeInputKey(rec.responseId, rec.inputRequestId);
    const lock = this.activeLocks.get(inputKey);
    if (lock && lock.ownerRecordKey === rec.recordKey) {
      this.activeLocks.delete(inputKey);
    }
    const tomb = this.tombstones.get(inputKey);
    if (tomb && tomb.ownerRecordKey === rec.recordKey) {
      this.tombstones.delete(inputKey);
    }
    this.removeOwnedOwnFallbackAndDeferred(rec);
    this.removeOwnedTargetProtections(rec);
  }

  private pruneExpired(t: number): void {
    // 1. Expired records (and their linked locks/tombstones/target blocks)
    for (const [key, rec] of this.records) {
      if (rec.state !== "in_flight" && rec.expiresAt <= t) {
        this.removeRecordLinkedArtifacts(rec);
        this.records.delete(key);
      }
    }
    // 2. Any orphan expired tombstones
    for (const [inputKey, tomb] of this.tombstones) {
      if (tomb.expiresAt <= t) {
        this.tombstones.delete(inputKey);
      }
    }
    // 3. Any orphan expired fallback blocks whose owner is gone or expired
    for (const [targetKey, inner] of this.fallbackBlocks) {
      for (const [ownerKey, entry] of inner) {
        const owner = this.records.get(ownerKey);
        if (entry.expiresAt <= t || !owner || owner.state !== "pending_submission") {
          inner.delete(ownerKey);
          this.totalFallbackBlocks -= 1;
        }
      }
      if (inner.size === 0) {
        this.fallbackBlocks.delete(targetKey);
      }
    }
    // 4. Any orphan expired active locks (never evict in_flight or active owner locks)
    for (const [inputKey, lock] of this.activeLocks) {
      const owner = this.records.get(lock.ownerRecordKey);
      if (lock.expiresAt <= t && (!owner || !this.isRecordProtected(owner, t))) {
        this.activeLocks.delete(inputKey);
      }
    }
    // 5. Any orphan deferred-protection owner markers
    for (const ownerKey of this.deferredOwnerKeys) {
      const owner = this.records.get(ownerKey);
      if (
        !owner ||
        owner.state !== "pending_submission" ||
        !this.isRecordDeferred(owner) ||
        owner.expiresAt <= t
      ) {
        if (owner) {
          owner.ownProtectionDeferred = undefined;
          owner.targetProtectionDeferred = undefined;
        }
        this.deferredOwnerKeys.delete(ownerKey);
      }
    }
  }

  private evictOneEvictableRecord(t: number): boolean {
    // Priority 1: oldest reconciled_resolved
    for (const [key, rec] of this.records) {
      if (rec.state === "reconciled_resolved" && !this.isRecordProtected(rec, t)) {
        this.removeRecordLinkedArtifacts(rec);
        this.records.delete(key);
        return true;
      }
    }
    // Priority 2: oldest accepted
    for (const [key, rec] of this.records) {
      if (rec.state === "accepted" && !this.isRecordProtected(rec, t)) {
        this.removeRecordLinkedArtifacts(rec);
        this.records.delete(key);
        return true;
      }
    }
    return false;
  }

  private ensureRecordCapacity(t: number): boolean {
    this.pruneExpired(t);
    while (this.records.size >= this.maxRecords) {
      if (!this.evictOneEvictableRecord(t)) return false;
    }
    return true;
  }

  private ensureActiveLockCapacity(t: number): boolean {
    this.pruneExpired(t);
    return this.activeLocks.size < this.maxActiveLocks;
  }

  private ensureTombstoneCapacity(t: number): boolean {
    this.pruneExpired(t);
    while (this.tombstones.size >= this.maxTombstones) {
      // Evict oldest reconciled_resolved tombstone first, then oldest accepted.
      let evicted = false;
      for (const [k, tomb] of this.tombstones) {
        if (tomb.code !== "input_not_pending") {
          const owner = this.records.get(tomb.ownerRecordKey);
          if (owner) this.records.delete(owner.recordKey);
          this.tombstones.delete(k);
          evicted = true;
          break;
        }
      }
      if (!evicted) {
        const oldestKey = this.tombstones.keys().next().value;
        if (oldestKey === undefined) return false;
        const tomb = this.tombstones.get(oldestKey)!;
        const owner = this.records.get(tomb.ownerRecordKey);
        if (owner && owner.state === "accepted") {
          this.records.delete(owner.recordKey);
        }
        this.tombstones.delete(oldestKey);
      }
    }
    return true;
  }

  private installFallbackBlock(
    targetKey: string,
    responseId: string,
    inputRequestId: string,
    ownerRecordKey: string,
    expiresAt: number,
    t: number
  ): boolean {
    this.pruneExpired(t);
    let inner = this.fallbackBlocks.get(targetKey);
    if (inner?.has(ownerRecordKey)) {
      inner.set(ownerRecordKey, {
        targetKey,
        responseId,
        inputRequestId,
        ownerRecordKey,
        expiresAt,
      });
      return true;
    }
    if (this.totalFallbackBlocks >= this.maxFallbackBlocks) {
      return false;
    }
    if (!inner) {
      inner = new Map();
      this.fallbackBlocks.set(targetKey, inner);
    }
    inner.set(ownerRecordKey, {
      targetKey,
      responseId,
      inputRequestId,
      ownerRecordKey,
      expiresAt,
    });
    this.totalFallbackBlocks += 1;
    return true;
  }

  /**
   * Used by mockAgent.ts 101-session eviction so sessions protected by active
   * locks, fallback target blocks, or deferred target protections are never evicted.
   */
  isResponseLocked(responseId: string): boolean {
    const t = this.now();
    this.pruneExpired(t);
    for (const lock of this.activeLocks.values()) {
      if (lock.responseId === responseId) return true;
    }
    for (const inner of this.fallbackBlocks.values()) {
      for (const entry of inner.values()) {
        if (entry.responseId === responseId) return true;
      }
    }
    for (const ownerKey of this.deferredOwnerKeys) {
      const owner = this.records.get(ownerKey);
      if (
        owner &&
        owner.state === "pending_submission" &&
        this.isRecordDeferred(owner) &&
        owner.expiresAt > t &&
        owner.responseId === responseId
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Step 5 atomic synchronous lookup & acquisition (zero await).
   */
  acquire(params: {
    idempotencyKey: string;
    responseId: string;
    inputRequestId: string;
    canonicalPayloadHash: string;
    normalizedAnswer: AnswerPayload;
    isLive: boolean;
    allowMockPendingSubmissionRetry?: boolean;
  }): AcquireResult {
    const t = this.now();
    this.pruneExpired(t);

    const recordKey = `answer:${params.idempotencyKey}`;
    const inputKey = makeInputKey(params.responseId, params.inputRequestId);
    const existingRec = this.records.get(recordKey);

    // 1. Check idempotency record first.
    if (existingRec) {
      const tupleMatches =
        existingRec.responseId === params.responseId &&
        existingRec.inputRequestId === params.inputRequestId &&
        existingRec.canonicalPayloadHash === params.canonicalPayloadHash;

      if (!tupleMatches) {
        return {
          kind: "error",
          httpStatus: 409,
          code: "idempotency_conflict",
          message:
            "This Idempotency-Key was already used for a different response, input, or answer.",
        };
      }

      if (existingRec.state === "accepted") {
        return { kind: "duplicate_accepted", record: existingRec };
      }

      if (existingRec.state === "reconciled_resolved") {
        const resolvedCode = existingRec.resolvedCode ?? "input_not_pending";
        return {
          kind: "error",
          httpStatus: 409,
          code: resolvedCode,
          message:
            resolvedCode === "response_terminal"
              ? "This response has already finished."
              : resolvedCode === "input_expired"
                ? "This input request has expired."
                : "This input request is no longer pending.",
          refreshRequired: true,
        };
      }

      if (existingRec.state === "in_flight") {
        return {
          kind: "error",
          httpStatus: 409,
          code: "input_in_flight",
          message: "An answer for this input is currently being processed.",
        };
      }

      // Check external fallback & deferred target blocks BEFORE permitting retry of uncertain / pending_submission!
      if (
        this.hasExternalFallbackBlock(inputKey, recordKey) ||
        this.hasDeferredTargetProtection(
          params.responseId,
          params.inputRequestId,
          recordKey,
          t
        )
      ) {
        return {
          kind: "error",
          httpStatus: 409,
          code: "pending_submission",
          message:
            "This input is currently blocked by an unresolved pending submission.",
          refreshRequired: true,
          pendingSubmission: true,
        };
      }

      // Also check if another owner holds a pending_submission_target lock on this input.
      const curLock = this.activeLocks.get(inputKey);
      if (
        curLock &&
        curLock.kind === "pending_submission_target" &&
        curLock.ownerRecordKey !== recordKey
      ) {
        return {
          kind: "error",
          httpStatus: 409,
          code: "pending_submission",
          message:
            "This input is currently blocked by an unresolved pending submission.",
          refreshRequired: true,
          pendingSubmission: true,
        };
      }

      if (existingRec.state === "pending_submission") {
        if (params.isLive || !params.allowMockPendingSubmissionRetry) {
          const remaining = this.getCooldownRemainingSeconds(
            existingRec.cooldownUntil,
            t
          );
          const hasFreshGet =
            existingRec.lastReconciledAt !== undefined &&
            existingRec.pendingSubmissionAt !== undefined &&
            existingRec.reconcileStartedAt !== undefined &&
            existingRec.reconcileStartedAt >= existingRec.pendingSubmissionAt;
          return {
            kind: "error",
            httpStatus: 409,
            code: "pending_submission",
            message: params.isLive
              ? "A previous submission is pending confirmation on fal. Live retry is disabled."
              : "A previous submission is pending confirmation. Wait for cooldown and refresh status before retrying.",
            retryAfterSeconds: params.isLive ? undefined : remaining,
            reconciliationRequired: params.isLive ? true : !hasFreshGet,
            refreshRequired: true,
            pendingSubmission: true,
          };
        }

        // Mock Case B retry allowed only after cooldown + qualifying GET.
        const remaining = this.getCooldownRemainingSeconds(
          existingRec.cooldownUntil,
          t
        );
        const hasFreshGet =
          existingRec.lastReconciledAt !== undefined &&
          existingRec.pendingSubmissionAt !== undefined &&
          existingRec.reconcileStartedAt !== undefined &&
          existingRec.reconcileStartedAt >= existingRec.pendingSubmissionAt;
        if (remaining > 0 || !hasFreshGet) {
          return {
            kind: "error",
            httpStatus: 409,
            code: "pending_submission",
            message:
              remaining > 0
                ? "Please wait before retrying this pending submission."
                : "Refresh response status before retrying this pending submission.",
            retryAfterSeconds: remaining,
            reconciliationRequired: remaining === 0 && !hasFreshGet,
            refreshRequired: true,
            pendingSubmission: true,
          };
        }

        if (!curLock && !this.ensureActiveLockCapacity(t)) {
          return {
            kind: "error",
            httpStatus: 503,
            code: "capacity_exceeded",
            message: "Server lock capacity is full. Please retry later.",
          };
        }

        existingRec.state = "in_flight";
        existingRec.attemptEpoch = this.allocateEpoch();
        existingRec.updatedAt = t;
        existingRec.expiresAt = t + this.retentionMs;
        if (!curLock) {
          this.activeLocks.set(inputKey, {
            inputKey,
            responseId: params.responseId,
            inputRequestId: params.inputRequestId,
            kind: "owner",
            ownerRecordKey: recordKey,
            expiresAt: existingRec.expiresAt,
          });
        } else if (curLock.ownerRecordKey === recordKey) {
          curLock.expiresAt = existingRec.expiresAt;
        }
        this.removeOwnedOwnFallbackAndDeferred(existingRec);
        return {
          kind: "acquired",
          record: existingRec,
          attemptEpoch: existingRec.attemptEpoch,
          isRetry: true,
          priorState: "pending_submission",
        };
      }

      if (existingRec.state === "uncertain") {
        const remaining = this.getCooldownRemainingSeconds(
          existingRec.cooldownUntil,
          t
        );
        const hasFreshGet =
          existingRec.lastReconciledAt !== undefined &&
          existingRec.uncertainAt !== undefined &&
          existingRec.reconcileStartedAt !== undefined &&
          existingRec.reconcileStartedAt >= existingRec.uncertainAt;

        if (remaining > 0) {
          return {
            kind: "error",
            httpStatus: 409,
            code: "input_uncertain",
            message:
              "Previous attempt outcome is uncertain. Please wait before checking status and retrying.",
            retryAfterSeconds: remaining,
            reconciliationRequired: false,
            refreshRequired: true,
          };
        }
        if (!hasFreshGet) {
          return {
            kind: "error",
            httpStatus: 409,
            code: "input_uncertain",
            message:
              "Previous attempt outcome is uncertain. Refresh response status before retrying.",
            retryAfterSeconds: 0,
            reconciliationRequired: true,
            refreshRequired: true,
          };
        }

        existingRec.state = "in_flight";
        existingRec.attemptEpoch = this.allocateEpoch();
        existingRec.updatedAt = t;
        existingRec.expiresAt = t + this.retentionMs;
        if (curLock && curLock.ownerRecordKey === recordKey) {
          curLock.expiresAt = existingRec.expiresAt;
        }
        return {
          kind: "acquired",
          record: existingRec,
          attemptEpoch: existingRec.attemptEpoch,
          isRetry: true,
          priorState: "uncertain",
        };
      }
    }

    // 2. Check fallback / deferred target blocks & active locks for this input (different key).
    if (
      this.hasExternalFallbackBlock(inputKey) ||
      this.hasDeferredTargetProtection(
        params.responseId,
        params.inputRequestId,
        undefined,
        t
      )
    ) {
      return {
        kind: "error",
        httpStatus: 409,
        code: "pending_submission",
        message:
          "This input is currently blocked by an unresolved pending submission.",
        refreshRequired: true,
        pendingSubmission: true,
      };
    }

    const activeLock = this.activeLocks.get(inputKey);
    if (activeLock) {
      if (activeLock.kind === "pending_submission_target") {
        return {
          kind: "error",
          httpStatus: 409,
          code: "pending_submission",
          message:
            "This input is currently blocked by an unresolved pending submission.",
          refreshRequired: true,
          pendingSubmission: true,
        };
      }
      const owner = this.records.get(activeLock.ownerRecordKey);
      if (owner?.state === "pending_submission") {
        return {
          kind: "error",
          httpStatus: 409,
          code: "pending_submission",
          message:
            "A submission for this input is currently pending confirmation.",
          refreshRequired: true,
          pendingSubmission: true,
        };
      }
      if (owner?.state === "uncertain") {
        const remaining = this.getCooldownRemainingSeconds(owner.cooldownUntil, t);
        return {
          kind: "error",
          httpStatus: 409,
          code: "input_uncertain",
          message:
            "Another attempt for this input has an uncertain outcome. Refresh status before submitting.",
          retryAfterSeconds: remaining,
          reconciliationRequired: remaining === 0,
          refreshRequired: true,
        };
      }
      return {
        kind: "error",
        httpStatus: 409,
        code: "input_in_flight",
        message: "An answer for this input is currently being processed.",
      };
    }

    // 3. Check resolved-input tombstones (prevents different key from re-submitting accepted/resolved input).
    const tomb = this.tombstones.get(inputKey);
    if (tomb && tomb.expiresAt > t) {
      return {
        kind: "error",
        httpStatus: 409,
        code: tomb.code,
        message:
          tomb.code === "response_terminal"
            ? "This response has already finished."
            : tomb.code === "input_expired"
              ? "This input request has expired."
              : "This input request has already been accepted or resolved.",
        refreshRequired: true,
      };
    }

    // 4. Capacity checks (fail closed with 503 if saturated with protected records).
    if (!this.ensureRecordCapacity(t) || !this.ensureActiveLockCapacity(t)) {
      return {
        kind: "error",
        httpStatus: 503,
        code: "capacity_exceeded",
        message: "Server is temporarily at capacity for protected answer records.",
      };
    }

    const initialEpoch = this.allocateEpoch();
    const rec: AnswerRecord = {
      recordKey,
      idempotencyKey: params.idempotencyKey,
      responseId: params.responseId,
      inputRequestId: params.inputRequestId,
      canonicalPayloadHash: params.canonicalPayloadHash,
      normalizedAnswer: structuredClone(params.normalizedAnswer),
      state: "in_flight",
      attemptEpoch: initialEpoch,
      createdAt: t,
      updatedAt: t,
      expiresAt: t + this.retentionMs,
    };
    this.records.set(recordKey, rec);
    this.activeLocks.set(inputKey, {
      inputKey,
      responseId: params.responseId,
      inputRequestId: params.inputRequestId,
      kind: "owner",
      ownerRecordKey: recordKey,
      expiresAt: rec.expiresAt,
    });

    return {
      kind: "acquired",
      record: rec,
      attemptEpoch: initialEpoch,
      isRetry: false,
      priorState: null,
    };
  }

  /** Fresh attempt accepted cleanly (no fal.pending_submission). */
  markAccepted(recordKey: string, attemptEpoch: number): boolean {
    const rec = this.records.get(recordKey);
    if (!rec || rec.attemptEpoch !== attemptEpoch) return false;
    const t = this.now();
    const inputKey = makeInputKey(rec.responseId, rec.inputRequestId);

    this.ensureTombstoneCapacity(t);
    rec.state = "accepted";
    rec.updatedAt = t;
    rec.expiresAt = t + this.retentionMs;

    // Release ONLY this record's own active lock AND all own/target protections owned by this record.
    const lock = this.activeLocks.get(inputKey);
    if (lock && lock.ownerRecordKey === rec.recordKey) {
      this.activeLocks.delete(inputKey);
    }
    this.removeOwnedOwnFallbackAndDeferred(rec);
    this.removeOwnedTargetProtections(rec);
    rec.pendingSubmissionTargetId = undefined;

    // Install resolved-input tombstone (does NOT consume the 500 active-lock cap).
    this.tombstones.set(inputKey, {
      inputKey,
      responseId: rec.responseId,
      inputRequestId: rec.inputRequestId,
      ownerRecordKey: rec.recordKey,
      code: "input_not_pending",
      expiresAt: rec.expiresAt,
    });
    return true;
  }

  /**
   * Answer 2xx returned fal.pending_submission (same-input OR cross-input target B).
   * Returns { ok: false, capacityExceeded: true } if the 1,000-entry fallback map is saturated.
   */
  markPendingSubmission(
    recordKey: string,
    attemptEpoch: number,
    targetInputRequestId: string
  ): { ok: boolean; capacityExceeded: boolean } {
    const rec = this.records.get(recordKey);
    if (!rec || rec.attemptEpoch !== attemptEpoch) {
      return { ok: false, capacityExceeded: false };
    }
    const t = this.now();

    // Ensure record state transitions to pending_submission (NEVER accepted!).
    // If retargeting to a new target, release stale owned protection for the prior target first.
    if (
      rec.pendingSubmissionTargetId &&
      rec.pendingSubmissionTargetId !== targetInputRequestId
    ) {
      this.removeOwnedTargetProtections(rec);
    }
    rec.state = "pending_submission";
    rec.pendingSubmissionAt = t;
    rec.pendingSubmissionTargetId = targetInputRequestId;
    rec.cooldownUntil = t + this.cooldownMs;
    rec.lastReconciledAt = undefined;
    rec.updatedAt = t;
    rec.expiresAt = t + this.retentionMs;

    const ownProtected = this.ensureOwnProtection(rec, t);
    const targetProtected = this.ensureTargetProtection(rec, targetInputRequestId, t);
    if (!ownProtected || !targetProtected) {
      // Fail closed: A stays in pending_submission with bounded deferred protection for missing own/target input(s).
      return { ok: false, capacityExceeded: true };
    }
    return { ok: true, capacityExceeded: false };
  }

  /** Ambiguous failure / timeout / upstream 5xx (incl. 503). */
  markUncertain(recordKey: string, attemptEpoch: number): boolean {
    const rec = this.records.get(recordKey);
    if (!rec || rec.attemptEpoch !== attemptEpoch) return false;
    const t = this.now();
    rec.state = "uncertain";
    rec.uncertainAt = t;
    rec.cooldownUntil = t + this.cooldownMs;
    rec.lastReconciledAt = undefined;
    rec.updatedAt = t;
    rec.expiresAt = t + this.retentionMs;

    const inputKey = makeInputKey(rec.responseId, rec.inputRequestId);
    const lock = this.activeLocks.get(inputKey);
    if (lock && lock.ownerRecordKey === rec.recordKey) {
      lock.expiresAt = rec.expiresAt;
    }
    return true;
  }

  /**
   * Definite rejection handling:
   *  - Fresh attempt -> delete provisional record & release its own active lock (lockRetained: false).
   *  - Retry of uncertain / pending_submission -> revert to priorState, reset cooldown, clear lastReconciledAt, retain lock (lockRetained: true).
   */
  handleDefiniteRejection(
    recordKey: string,
    attemptEpoch: number,
    priorState: AnswerRecordState | null
  ): { lockRetained: boolean } {
    const rec = this.records.get(recordKey);
    if (!rec || rec.attemptEpoch !== attemptEpoch) {
      return { lockRetained: false };
    }
    const t = this.now();
    const inputKey = makeInputKey(rec.responseId, rec.inputRequestId);

    if (priorState === "uncertain" || priorState === "pending_submission") {
      rec.state = priorState;
      rec.cooldownUntil = t + this.cooldownMs;
      rec.lastReconciledAt = undefined;
      rec.updatedAt = t;
      rec.expiresAt = t + this.retentionMs;
      const lock = this.activeLocks.get(inputKey);
      if (lock && lock.ownerRecordKey === rec.recordKey) {
        lock.expiresAt = rec.expiresAt;
      }
      return { lockRetained: true };
    }

    // Fresh provisional attempt -> remove record & release ONLY its own active lock.
    const lock = this.activeLocks.get(inputKey);
    if (lock && lock.ownerRecordKey === rec.recordKey) {
      this.activeLocks.delete(inputKey);
    }
    this.records.delete(recordKey);
    return { lockRetained: false };
  }

  /** Authoritative resolved rejection (input_not_pending / response_terminal / input_expired). */
  markReconciledResolved(
    recordKey: string,
    attemptEpoch: number,
    code: ResolvedCode
  ): boolean {
    const rec = this.records.get(recordKey);
    if (!rec || rec.attemptEpoch !== attemptEpoch) return false;
    const t = this.now();
    const inputKey = makeInputKey(rec.responseId, rec.inputRequestId);

    this.ensureTombstoneCapacity(t);
    rec.state = "reconciled_resolved";
    rec.resolvedCode = code;
    rec.attemptEpoch = this.allocateEpoch();
    rec.updatedAt = t;
    rec.expiresAt = t + this.retentionMs;

    const lock = this.activeLocks.get(inputKey);
    if (lock && lock.ownerRecordKey === rec.recordKey) {
      this.activeLocks.delete(inputKey);
    }
    this.removeOwnedOwnFallbackAndDeferred(rec);
    this.removeOwnedTargetProtections(rec);
    rec.pendingSubmissionTargetId = undefined;

    this.tombstones.set(inputKey, {
      inputKey,
      responseId: rec.responseId,
      inputRequestId: rec.inputRequestId,
      ownerRecordKey: rec.recordKey,
      code,
      expiresAt: rec.expiresAt,
    });
    return true;
  }

  /**
   * Applies authoritative GET snapshot reconciliation rules (Section 11).
   * Never touches active `in_flight` records.
   * Never updates timestamps on failed GET (caller only invokes on HTTP 200).
   */
  applyReconciliation(
    responseId: string,
    snapshot: ResponseSnapshot,
    reconcileStartedAt: number
  ): { ok: boolean; capacityExceeded: boolean } {
    const t = this.now();
    this.pruneExpired(t);

    const pendingIds = new Set(snapshot.pendingInputs.map((p) => p.id));
    const pendingSub = snapshot.pendingSubmission;
    let capacityExceeded = false;

    for (const rec of this.records.values()) {
      if (rec.responseId !== responseId) continue;
      if (rec.state === "in_flight" || rec.state === "reconciled_resolved") continue;

      const matchesPendingSub =
        pendingSub !== null &&
        (pendingSub.inputRequestId === rec.inputRequestId ||
          rec.pendingSubmissionTargetId === pendingSub.inputRequestId);

      if (matchesPendingSub && pendingSub) {
        const targetId = pendingSub.inputRequestId;

        if (rec.state === "uncertain") {
          // Explicit transition: uncertain -> pending_submission
          if (
            rec.pendingSubmissionTargetId &&
            rec.pendingSubmissionTargetId !== targetId
          ) {
            this.removeOwnedTargetProtections(rec);
          }
          rec.state = "pending_submission";
          rec.attemptEpoch = this.allocateEpoch();
          rec.pendingSubmissionAt = t;
          rec.pendingSubmissionTargetId = targetId;
          rec.cooldownUntil = t + this.cooldownMs;
          rec.lastReconciledAt = undefined;
          rec.updatedAt = t;
          rec.expiresAt = t + this.retentionMs;

          const ownOk = this.ensureOwnProtection(rec, t);
          const targetOk = this.ensureTargetProtection(rec, targetId, t);
          if (!ownOk || !targetOk) {
            capacityExceeded = true;
          }
        } else if (rec.state === "accepted") {
          // Explicit transition: accepted -> pending_submission (remove tombstone!)
          const ownKey = makeInputKey(responseId, rec.inputRequestId);
          const tomb = this.tombstones.get(ownKey);
          if (tomb && tomb.ownerRecordKey === rec.recordKey) {
            this.tombstones.delete(ownKey);
          }
          rec.state = "pending_submission";
          rec.attemptEpoch = this.allocateEpoch();
          rec.pendingSubmissionAt = t;
          rec.pendingSubmissionTargetId = targetId;
          rec.cooldownUntil = t + this.cooldownMs;
          rec.lastReconciledAt = undefined;
          rec.updatedAt = t;
          rec.expiresAt = t + this.retentionMs;

          const ownOk = this.ensureOwnProtection(rec, t);
          const targetOk = this.ensureTargetProtection(rec, targetId, t);
          if (!ownOk || !targetOk) {
            capacityExceeded = true;
          }
        } else if (rec.state === "pending_submission") {
          // Stay in pending_submission (even if absent from pending_input_ids!)
          // If target changed (B1 -> B2 or B1 -> A), release only obsolete owned target protection.
          if (
            rec.pendingSubmissionTargetId &&
            rec.pendingSubmissionTargetId !== targetId
          ) {
            this.removeOwnedTargetProtections(rec);
          }
          rec.pendingSubmissionTargetId = targetId;
          // Retry installing concrete protection for BOTH own input and target if missing/deferred.
          const ownOk = this.ensureOwnProtection(rec, t);
          const targetOk = this.ensureTargetProtection(rec, targetId, t);
          if (!ownOk || !targetOk) {
            capacityExceeded = true;
            continue;
          }
          if (
            rec.pendingSubmissionAt !== undefined &&
            reconcileStartedAt >= rec.pendingSubmissionAt
          ) {
            rec.reconcileStartedAt = reconcileStartedAt;
            rec.reconcileFinishedAt = t;
            rec.lastReconciledAt = t;
            rec.reconciledSequenceNumber = snapshot.sequenceNumber;
          }
        }
        continue;
      }

      // No matching fal.pending_submission
      if (rec.state === "uncertain") {
        if (rec.uncertainAt !== undefined && reconcileStartedAt < rec.uncertainAt) {
          // GET started BEFORE uncertainty began — does NOT qualify!
          continue;
        }
        if (snapshot.terminal || !pendingIds.has(rec.inputRequestId)) {
          const code: ResolvedCode = snapshot.terminal
            ? "response_terminal"
            : "input_not_pending";
          this.markReconciledResolved(rec.recordKey, rec.attemptEpoch, code);
        } else {
          // Still pending with no pending_submission -> keep uncertain, record qualifying GET.
          rec.reconcileStartedAt = reconcileStartedAt;
          rec.reconcileFinishedAt = t;
          rec.lastReconciledAt = t;
          rec.reconciledSequenceNumber = snapshot.sequenceNumber;
        }
      } else if (rec.state === "pending_submission") {
        if (
          rec.pendingSubmissionAt !== undefined &&
          reconcileStartedAt < rec.pendingSubmissionAt
        ) {
          continue;
        }
        if (snapshot.terminal || !pendingIds.has(rec.inputRequestId)) {
          const code: ResolvedCode = snapshot.terminal
            ? "response_terminal"
            : "input_not_pending";
          this.markReconciledResolved(rec.recordKey, rec.attemptEpoch, code);
        } else {
          // Target pending_submission cleared, owner still pending -> release target lock/fallback/deferred owned by rec.
          this.removeOwnedTargetProtections(rec);
          rec.pendingSubmissionTargetId = undefined;
          if (!this.ensureOwnProtection(rec, t)) {
            capacityExceeded = true;
            continue;
          }
          rec.reconcileStartedAt = reconcileStartedAt;
          rec.reconcileFinishedAt = t;
          rec.lastReconciledAt = t;
          rec.reconciledSequenceNumber = snapshot.sequenceNumber;
        }
      }
    }

    return { ok: !capacityExceeded, capacityExceeded };
  }

  getRecord(idempotencyKey: string): AnswerRecord | null {
    return this.records.get(`answer:${idempotencyKey}`) ?? null;
  }

  getStats() {
    return {
      records: this.records.size,
      activeLocks: this.activeLocks.size,
      tombstones: this.tombstones.size,
      fallbackBlocks: this.totalFallbackBlocks,
      deferredProtections: this.deferredOwnerKeys.size,
    };
  }

  reset(): void {
    this.records.clear();
    this.activeLocks.clear();
    this.tombstones.clear();
    this.fallbackBlocks.clear();
    this.deferredOwnerKeys.clear();
    this.totalFallbackBlocks = 0;
  }
}

export const answerStateStore = new AnswerStateStore();
