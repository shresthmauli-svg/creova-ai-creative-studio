import crypto from "node:crypto";
import type { GptImage2EditInput, GptImage2EditOutput } from "@fal-ai/client/endpoints";
import {
  EDIT_MODEL_ID,
  type EditJobSnapshot,
  type EditSourceRef,
  type MediaArtifact,
  type ResponseSnapshot,
} from "../shared/types.js";
import { getMockSession, retrieveMockSnapshot } from "./mockAgent.js";
import { validateOpaqueId } from "./validation.js";

export const MAX_EDIT_PROMPT_LENGTH = 2000;
export const MAX_EDIT_JOBS = 100;
export const MAX_EDIT_IDEMPOTENCY_ENTRIES = 500;
/** Single terminal-job and tombstone retention window (24 hours). */
export const EDIT_JOB_RETENTION_MS = 24 * 60 * 60 * 1000;
export const EDIT_QUEUE_WAIT_BOUND_MS = 5 * 60 * 1000;
export const EDIT_JOB_ID_PREFIX = "edit_";
export const EDIT_MOCK_TICK_DELAY_MS = 200;

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const ENCODED_BAD_RE = /%(?:0a|0d|2f|5c|00)/i;
const MOCK_SVG_DATA_URL_PREFIX = "data:image/svg+xml;charset=utf-8,";

export interface EditValidationOk<T> {
  ok: true;
  value: T;
}

export interface EditValidationErr {
  ok: false;
  code: string;
  status: number;
  message: string;
}

export type EditValidationResult<T> = EditValidationOk<T> | EditValidationErr;

export function isEditJobId(id: string): boolean {
  return typeof id === "string" && id.startsWith(EDIT_JOB_ID_PREFIX);
}

/**
 * Validates raw Express route `:editId` using the /api/edits route namespace
 * and opaque-ID checks only (never assumes Agent IDs cannot start with `edit_`).
 */
export function validateRouteEditId(
  rawOriginalUrl: string,
  decodedId: unknown
): EditValidationResult<string> {
  const pathPart = rawOriginalUrl.split("?")[0] ?? "";
  const match = pathPart.match(/^\/api\/edits\/([^/]+)(?:\/stream)?$/);
  if (match && ENCODED_BAD_RE.test(match[1])) {
    return {
      ok: false,
      status: 400,
      code: "invalid_request",
      message: "Invalid encoded characters in edit ID.",
    };
  }
  const base = validateOpaqueId(decodedId, "editId", true);
  if (!base.ok) {
    return { ok: false, status: 400, code: "invalid_request", message: base.message };
  }
  return { ok: true, value: base.value };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export interface ParsedEditRequest {
  conversationId: string;
  source: EditSourceRef;
  prompt: string;
}

/**
 * Strict stateless validation for POST /api/edits.
 * Rejects client-provided URLs, model overrides, sync_mode overrides, or extra properties.
 */
export function validateEditRequestBody(body: unknown): EditValidationResult<ParsedEditRequest> {
  if (!isPlainObject(body)) {
    return { ok: false, status: 400, code: "invalid_request", message: "Request body must be a JSON object." };
  }
  for (const key of Object.keys(body)) {
    if (key === "mask_url" || key === "maskUrl") {
      return {
        ok: false,
        status: 400,
        code: "invalid_request",
        message: "Mask edits (mask_url/maskUrl) are not supported in this no-upload version.",
      };
    }
    if (key !== "conversationId" && key !== "source" && key !== "prompt") {
      return { ok: false, status: 400, code: "invalid_request", message: `Unexpected property: ${key}.` };
    }
  }

  const convRes = validateOpaqueId(body.conversationId, "conversationId");
  if (!convRes.ok) {
    return { ok: false, status: 400, code: "invalid_request", message: convRes.message };
  }

  if (!isPlainObject(body.source)) {
    return { ok: false, status: 400, code: "invalid_request", message: "source must be a JSON object." };
  }
  for (const key of Object.keys(body.source)) {
    if (key !== "responseId" && key !== "artifactId" && key !== "fileIndex") {
      return { ok: false, status: 400, code: "invalid_request", message: `Unexpected source property: ${key}.` };
    }
  }

  const respRes = validateOpaqueId(body.source.responseId, "source.responseId");
  if (!respRes.ok) {
    return { ok: false, status: 400, code: "invalid_request", message: respRes.message };
  }
  const artRes = validateOpaqueId(body.source.artifactId, "source.artifactId");
  if (!artRes.ok) {
    return { ok: false, status: 400, code: "invalid_request", message: artRes.message };
  }
  const fileIndex = body.source.fileIndex;
  if (typeof fileIndex !== "number" || !Number.isSafeInteger(fileIndex) || fileIndex < 0) {
    return {
      ok: false,
      status: 400,
      code: "invalid_request",
      message: "source.fileIndex must be a non-negative integer.",
    };
  }

  if (typeof body.prompt !== "string") {
    return { ok: false, status: 400, code: "invalid_request", message: "prompt must be a string." };
  }
  // Reject blank prompt without altering the decoded value for hashing or dispatch.
  if (body.prompt.trim().length === 0) {
    return { ok: false, status: 400, code: "invalid_request", message: "Edit prompt is required." };
  }
  if (body.prompt.length > MAX_EDIT_PROMPT_LENGTH) {
    return {
      ok: false,
      status: 400,
      code: "invalid_request",
      message: `Edit prompt must be ${MAX_EDIT_PROMPT_LENGTH} characters or fewer.`,
    };
  }

  return {
    ok: true,
    value: {
      conversationId: convRes.value,
      source: {
        responseId: respRes.value,
        artifactId: artRes.value,
        fileIndex,
      },
      prompt: body.prompt,
    },
  };
}

/**
 * Validates source and output URLs.
 * - Requires HTTPS, non-empty hostname, no username/password, and no control characters.
 * - Does NOT invent a fal.ai host allowlist (local SDK does not establish one).
 * - Permits data:image/svg+xml ONLY when allowMockSvg === true (validated Mock provenance).
 * - Rejects arbitrary data:, http:, blob:, file:, javascript:, and malformed URLs.
 */
export function validateEditImageUrl(
  rawUrl: unknown,
  options: { allowMockSvg: boolean }
): EditValidationResult<string> {
  if (typeof rawUrl !== "string" || rawUrl.length === 0) {
    return { ok: false, status: 400, code: "invalid_source_url", message: "Image URL is missing." };
  }
  if (CONTROL_CHAR_RE.test(rawUrl)) {
    return { ok: false, status: 400, code: "invalid_source_url", message: "Image URL contains invalid control characters." };
  }
  if (options.allowMockSvg && rawUrl.startsWith(MOCK_SVG_DATA_URL_PREFIX)) {
    return { ok: true, value: rawUrl };
  }
  if (/^data:/i.test(rawUrl)) {
    return { ok: false, status: 400, code: "invalid_source_url", message: "Inline data URLs are not permitted for this edit source or output." };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, status: 400, code: "invalid_source_url", message: "Image URL is malformed." };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, status: 400, code: "invalid_source_url", message: "Image URL must use HTTPS." };
  }
  if (!parsed.hostname) {
    return { ok: false, status: 400, code: "invalid_source_url", message: "Image URL must include a hostname." };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, status: 400, code: "invalid_source_url", message: "Image URL must not include credentials." };
  }
  return { ok: true, value: rawUrl };
}

/**
 * Validates source URL expiration against the configured queue-wait bound.
 * - Missing/null/unparseable urlExpiresAt is treated as UNKNOWN (never durable).
 * - Already-expired URLs are rejected.
 * - URLs with remaining lifetime below queueWaitBoundMs are rejected.
 */
export function validateSourceUrlExpiry(
  urlExpiresAt: string | null | undefined,
  options: { nowMs?: number; queueWaitBoundMs?: number; allowMissingForMockSvg?: boolean } = {}
): EditValidationResult<null> {
  const nowMs = options.nowMs ?? Date.now();
  const waitBoundMs = options.queueWaitBoundMs ?? EDIT_QUEUE_WAIT_BOUND_MS;

  if (urlExpiresAt === null || urlExpiresAt === undefined) {
    if (options.allowMissingForMockSvg) {
      return { ok: true, value: null };
    }
    return {
      ok: false,
      status: 422,
      code: "unknown_source_expiry",
      message: "Source image URL expiration is unknown; editing cannot safely queue this source.",
    };
  }
  if (typeof urlExpiresAt !== "string") {
    return {
      ok: false,
      status: 422,
      code: "unknown_source_expiry",
      message: "Source image URL expiration is invalid.",
    };
  }
  const expiresMs = Date.parse(urlExpiresAt);
  if (!Number.isFinite(expiresMs)) {
    return {
      ok: false,
      status: 422,
      code: "unknown_source_expiry",
      message: "Source image URL expiration cannot be parsed.",
    };
  }
  if (expiresMs <= nowMs) {
    return {
      ok: false,
      status: 422,
      code: "expired_source_url",
      message: "Source image URL has expired.",
    };
  }
  if (expiresMs - nowMs < waitBoundMs) {
    return {
      ok: false,
      status: 422,
      code: "insufficient_source_ttl",
      message: "Source image URL expires too soon to safely cover the queue wait window.",
    };
  }
  return { ok: true, value: null };
}

/**
 * Pure request builder matching installed @fal-ai/client GptImage2EditInput.
 * Always sets sync_mode: false explicitly so queued output is not returned as a data URI.
 */
export function buildGptImage2EditRequest(params: {
  sourceUrl: string;
  prompt: string;
}): GptImage2EditInput {
  return {
    image_urls: [params.sourceUrl],
    prompt: params.prompt,
    sync_mode: false,
  };
}

/**
 * Validates queued result matching GptImage2EditOutput (photaOutput = { images: Array<ImageFile> }).
 */
export function validateEditResult(
  raw: unknown,
  options: { allowMockSvg: boolean }
): EditValidationResult<MediaArtifact[]> {
  if (!isPlainObject(raw) || !Array.isArray(raw.images) || raw.images.length === 0) {
    return {
      ok: false,
      status: 502,
      code: "invalid_edit_output",
      message: "Edit result did not include any image output.",
    };
  }

  const files = [];
  for (const item of raw.images) {
    if (!isPlainObject(item)) {
      return {
        ok: false,
        status: 502,
        code: "invalid_edit_output",
        message: "Edit result contained an invalid image entry.",
      };
    }
    const urlCheck = validateEditImageUrl(item.url, { allowMockSvg: options.allowMockSvg });
    if (!urlCheck.ok) {
      return {
        ok: false,
        status: 502,
        code: "invalid_edit_output",
        message: "Edit result contained an unsafe or malformed image URL.",
      };
    }
    const contentType =
      typeof item.content_type === "string" && item.content_type.length > 0
        ? item.content_type
        : "image/png";
    if (!contentType.startsWith("image/")) {
      return {
        ok: false,
        status: 502,
        code: "invalid_edit_output",
        message: "Edit result returned non-image content.",
      };
    }
    files.push({
      role: "output",
      url: urlCheck.value,
      mimeType: contentType,
      urlExpiresAt: null,
    });
  }

  return {
    ok: true,
    value: [
      {
        id: `art_edit_${crypto.randomBytes(6).toString("hex")}`,
        kind: "media",
        mediaType: "image",
        files,
      },
    ],
  };
}

export interface CanonicalEditHashInput {
  conversationId: string;
  source: EditSourceRef;
  prompt: string;
  imageSize?: string | null;
  numImages?: number | null;
  outputFormat?: string | null;
  quality?: string | null;
}

/**
 * Deterministic SHA-256 hash over a compact 10-element JSON array in exact contract order:
 *   [responseId, conversationId, artifactId, fileIndex, prompt,
 *    imageSize, numImages, outputFormat, quality, false]
 * - Preserves prompt whitespace/Unicode verbatim (no trim, no NFC normalization).
 * - Omitted and explicit null optional fields canonicalize identically to null.
 * - Never includes idempotency key or server-generated values.
 */
export function computeCanonicalEditHash(req: CanonicalEditHashInput): string {
  const canonical = JSON.stringify([
    req.source.responseId,
    req.conversationId,
    req.source.artifactId,
    req.source.fileIndex,
    req.prompt,
    req.imageSize ?? null,
    req.numImages ?? null,
    req.outputFormat ?? null,
    req.quality ?? null,
    false,
  ]);
  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
}

export interface ResolvedSourceImage {
  sourceUrl: string;
  urlExpiresAt: string | null;
  mimeType: string;
  isMock: boolean;
}

/**
 * Resolves and verifies (responseId, conversationId, artifactId, fileIndex)
 * against an authoritative server-side snapshot (Agent response OR completed edit job).
 * Client-provided URLs are never accepted as proof of consistency.
 */
export function resolveSourceImageFromSnapshot(params: {
  snapshot: ResponseSnapshot | EditJobSnapshot;
  conversationId: string;
  artifactId: string;
  fileIndex: number;
  nowMs?: number;
  queueWaitBoundMs?: number;
}): EditValidationResult<ResolvedSourceImage> {
  const { snapshot, conversationId, artifactId, fileIndex } = params;

  if (snapshot.conversationId !== conversationId) {
    return {
      ok: false,
      status: 404,
      code: "source_not_found",
      message: "Source image was not found in the requested conversation.",
    };
  }
  if (!snapshot.terminal || snapshot.status !== "completed") {
    return {
      ok: false,
      status: 409,
      code: "source_not_ready",
      message: "Only completed images can be edited.",
    };
  }
  const artifact = snapshot.artifacts.find((a) => a.id === artifactId);
  if (!artifact || artifact.mediaType !== "image") {
    return {
      ok: false,
      status: 400,
      code: "invalid_source_media",
      message: "Requested source artifact is not an eligible image.",
    };
  }
  const file = artifact.files[fileIndex];
  if (!file || !file.mimeType.startsWith("image/")) {
    return {
      ok: false,
      status: 400,
      code: "invalid_source_media",
      message: "Requested source file is missing or not an image.",
    };
  }

  const isMockSvgFixture =
    snapshot.isMock && file.url.startsWith(MOCK_SVG_DATA_URL_PREFIX);

  const urlCheck = validateEditImageUrl(file.url, { allowMockSvg: snapshot.isMock });
  if (!urlCheck.ok) {
    return {
      ok: false,
      status: 400,
      code: urlCheck.code,
      message: urlCheck.message,
    };
  }

  const expiryCheck = validateSourceUrlExpiry(file.urlExpiresAt, {
    nowMs: params.nowMs,
    queueWaitBoundMs: params.queueWaitBoundMs,
    allowMissingForMockSvg: isMockSvgFixture,
  });
  if (!expiryCheck.ok) {
    return expiryCheck;
  }

  return {
    ok: true,
    value: {
      sourceUrl: urlCheck.value,
      urlExpiresAt: file.urlExpiresAt,
      mimeType: file.mimeType,
      isMock: snapshot.isMock,
    },
  };
}

/**
 * Resolves a source exclusively through server-side Mock state (mockSessions first,
 * then Mock edit jobs). Never classifies Agent vs. edit IDs by `edit_` prefix alone.
 */
export function resolveMockEditSource(params: {
  request: ParsedEditRequest;
  editStore: EditJobStore;
  nowMs?: number;
  queueWaitBoundMs?: number;
}): EditValidationResult<ResolvedSourceImage> {
  const { responseId, artifactId, fileIndex } = params.request.source;

  const mockSession = getMockSession(responseId);
  if (mockSession) {
    const mockSnap = retrieveMockSnapshot(responseId);
    if (!mockSnap) {
      return {
        ok: false,
        status: 404,
        code: "source_not_found",
        message: "Mock source response was not found.",
      };
    }
    return resolveSourceImageFromSnapshot({
      snapshot: mockSnap,
      conversationId: params.request.conversationId,
      artifactId,
      fileIndex,
      nowMs: params.nowMs,
      queueWaitBoundMs: params.queueWaitBoundMs,
    });
  }

  const editSnap = params.editStore.getSnapshot(responseId);
  if (editSnap && editSnap.isMock) {
    return resolveSourceImageFromSnapshot({
      snapshot: editSnap,
      conversationId: params.request.conversationId,
      artifactId,
      fileIndex,
      nowMs: params.nowMs,
      queueWaitBoundMs: params.queueWaitBoundMs,
    });
  }

  return {
    ok: false,
    status: 404,
    code: "source_not_found",
    message: "Mock source response was not found.",
  };
}

function buildMockEditedSvgDataUrl(prompt: string, sourceResponseId: string): string {
  const safePrompt = prompt.replace(/[<>&"']/g, "").slice(0, 44);
  const safeSource = sourceResponseId.replace(/[<>&"']/g, "").slice(0, 28);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">
    <defs>
      <linearGradient id="bgEdit" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="#dbeafe"/>
        <stop offset="100%" stop-color="#c7d2fe"/>
      </linearGradient>
    </defs>
    <rect width="512" height="512" fill="url(#bgEdit)"/>
    <rect x="206" y="210" width="100" height="120" rx="18" fill="#1e293b" stroke="#6366f1" stroke-width="3"/>
    <path d="M306 235 h26 a22 22 0 0 1 0 48 h-26" fill="none" stroke="#1e293b" stroke-width="16" stroke-linecap="round"/>
    <path d="M306 235 h26 a22 22 0 0 1 0 48 h-26" fill="none" stroke="#6366f1" stroke-width="3" stroke-linecap="round"/>
    <ellipse cx="256" cy="212" rx="48" ry="12" fill="#334155" stroke="#6366f1" stroke-width="2"/>
    <rect x="24" y="24" width="212" height="32" rx="16" fill="#18181b" fill-opacity="0.88"/>
    <text x="130" y="45" font-family="system-ui, sans-serif" font-size="12" font-weight="600" fill="#93c5fd" text-anchor="middle">EDITED MOCK FIXTURE</text>
    <text x="256" y="424" font-family="system-ui, sans-serif" font-size="13" fill="#1e293b" text-anchor="middle">${safePrompt}</text>
    <text x="256" y="448" font-family="system-ui, sans-serif" font-size="11" fill="#475569" text-anchor="middle">From ${safeSource}</text>
    <text x="256" y="470" font-family="system-ui, sans-serif" font-size="11" fill="#64748b" text-anchor="middle">Not generated by fal (MOCK_AGENT=true)</text>
  </svg>`;
  return `${MOCK_SVG_DATA_URL_PREFIX}${encodeURIComponent(svg)}`;
}

type IdempotencyState = "reserved" | "accepted" | "uncertain" | "tombstone";

interface IdempotencyRecord {
  state: IdempotencyState;
  payloadHash: string;
  editId: string | null;
  conversationId: string;
  source: EditSourceRef;
  /** Null while active or uncertain (never expires in those states). Set on terminal transition. */
  retentionExpiresAt: number | null;
}

interface InternalEditJob {
  snapshot: EditJobSnapshot;
  idempotencyKey: string;
  uncertain: boolean;
  terminalAt: number | null;
  retentionExpiresAt: number | null;
  subscribers: Set<(snap: EditJobSnapshot) => void>;
}

export interface EditJobStoreOptions {
  maxJobs?: number;
  maxIdempotencyEntries?: number;
  retentionMs?: number;
}

/**
 * Bounded single-process in-memory edit job and idempotency store.
 * - Active (queued/in_progress) and uncertain records NEVER expire and are NEVER evicted.
 * - Terminal retention (`EDIT_JOB_RETENTION_MS`, default 24h) starts at the terminal transition.
 * - Evicting a terminal job retains a tombstone (key + canonical payloadHash) until retention expires.
 * - Unexpired tombstones count against `maxJobs` capacity and cannot be evicted before expiry.
 * - After retention expires, both tombstone and idempotency reservation are removed so the key
 *   may be accepted again as a brand-new request.
 * - Lost on server restart (no durable backend storage exists in this prototype).
 */
export class EditJobStore {
  private readonly jobs = new Map<string, InternalEditJob>();
  private readonly idempotency = new Map<string, IdempotencyRecord>();
  private readonly tombstonedEditIds = new Set<string>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly maxJobs: number;
  private readonly maxIdempotencyEntries: number;
  private readonly retentionMs: number;

  constructor(opts: EditJobStoreOptions = {}) {
    this.maxJobs = opts.maxJobs ?? MAX_EDIT_JOBS;
    this.maxIdempotencyEntries = opts.maxIdempotencyEntries ?? MAX_EDIT_IDEMPOTENCY_ENTRIES;
    this.retentionMs = opts.retentionMs ?? EDIT_JOB_RETENTION_MS;
  }

  private countTombstones(): number {
    let n = 0;
    for (const rec of this.idempotency.values()) {
      if (rec.state === "tombstone") n += 1;
    }
    return n;
  }

  private usedCapacity(): number {
    return this.jobs.size + this.countTombstones();
  }

  /** Removes ONLY expired terminal jobs and expired tombstones. Active/uncertain NEVER expire. */
  private pruneExpired(now: number): void {
    for (const [id, job] of this.jobs) {
      if (
        job.snapshot.terminal &&
        !job.uncertain &&
        job.retentionExpiresAt !== null &&
        job.retentionExpiresAt <= now
      ) {
        job.subscribers.clear();
        this.jobs.delete(id);
        this.idempotency.delete(job.idempotencyKey);
      }
    }
    for (const [key, rec] of this.idempotency) {
      if (
        (rec.state === "tombstone" || rec.state === "accepted") &&
        rec.retentionExpiresAt !== null &&
        rec.retentionExpiresAt <= now
      ) {
        if (rec.editId && !this.jobs.has(rec.editId)) {
          this.tombstonedEditIds.delete(rec.editId);
        }
        this.idempotency.delete(key);
      }
    }
  }

  /**
   * Explicitly evicts a terminal non-uncertain job into a tombstone retaining its key,
   * payloadHash, and remaining retentionExpiresAt. Returns false if active/uncertain/missing.
   */
  evictTerminalJob(editId: string, nowMs?: number): boolean {
    const now = nowMs ?? Date.now();
    this.pruneExpired(now);
    const job = this.jobs.get(editId);
    if (!job || !job.snapshot.terminal || job.uncertain) {
      return false;
    }
    const rec = this.idempotency.get(job.idempotencyKey);
    const expiresAt = job.retentionExpiresAt ?? now + this.retentionMs;
    job.subscribers.clear();
    this.jobs.delete(editId);
    if (rec && rec.editId === editId) {
      rec.state = "tombstone";
      rec.retentionExpiresAt = expiresAt;
      this.tombstonedEditIds.add(editId);
    }
    return true;
  }

  checkAndReserve(params: {
    idempotencyKey: string;
    payloadHash: string;
    conversationId: string;
    source: EditSourceRef;
    nowMs?: number;
  }):
    | { kind: "reserved"; editId: string }
    | { kind: "duplicate"; editId: string; conversationId: string; source: EditSourceRef }
    | { kind: "conflict" }
    | { kind: "unavailable" }
    | { kind: "uncertain"; editId: string | null }
    | { kind: "in_flight"; editId: string | null }
    | { kind: "capacity_full" } {
    const now = params.nowMs ?? Date.now();
    this.pruneExpired(now);

    const existing = this.idempotency.get(params.idempotencyKey);
    if (existing) {
      if (existing.payloadHash !== params.payloadHash) {
        return { kind: "conflict" };
      }
      if (existing.state === "tombstone") {
        return { kind: "unavailable" };
      }
      if (existing.state === "accepted") {
        // Race-safe guard: never return 200 duplicate with a dead/evicted edit ID.
        if (!existing.editId || !this.jobs.has(existing.editId)) {
          return { kind: "unavailable" };
        }
        return {
          kind: "duplicate",
          editId: existing.editId,
          conversationId: existing.conversationId,
          source: existing.source,
        };
      }
      if (existing.state === "uncertain") {
        return { kind: "uncertain", editId: existing.editId };
      }
      return { kind: "in_flight", editId: existing.editId };
    }

    // Active, uncertain, and unexpired tombstones all count against capacity and cannot be evicted.
    // Expired terminal jobs and expired tombstones were already pruned above.
    if (this.usedCapacity() >= this.maxJobs) {
      return { kind: "capacity_full" };
    }
    if (this.idempotency.size >= this.maxIdempotencyEntries) {
      return { kind: "capacity_full" };
    }

    const editId = `${EDIT_JOB_ID_PREFIX}${crypto.randomUUID()}`;
    const job: InternalEditJob = {
      snapshot: {
        id: editId,
        kind: "edit",
        conversationId: params.conversationId,
        source: { ...params.source },
        model: EDIT_MODEL_ID,
        status: "queued",
        phase: "queued",
        sequenceNumber: 1,
        outputText: "Queued image edit…",
        artifacts: [],
        error: null,
        isMock: true,
        terminal: false,
      },
      idempotencyKey: params.idempotencyKey,
      uncertain: false,
      terminalAt: null,
      retentionExpiresAt: null,
      subscribers: new Set(),
    };

    this.jobs.set(editId, job);
    this.idempotency.set(params.idempotencyKey, {
      state: "reserved",
      payloadHash: params.payloadHash,
      editId,
      conversationId: params.conversationId,
      source: { ...params.source },
      retentionExpiresAt: null, // Active records never expire.
    });

    return { kind: "reserved", editId };
  }

  markAccepted(idempotencyKey: string): void {
    const rec = this.idempotency.get(idempotencyKey);
    if (!rec || rec.state !== "reserved") return;
    rec.state = "accepted";
    // Remains non-expiring until the job transitions to terminal.
    const job = rec.editId ? this.jobs.get(rec.editId) : undefined;
    if (job && job.snapshot.terminal && !job.uncertain) {
      rec.retentionExpiresAt = job.retentionExpiresAt;
    } else {
      rec.retentionExpiresAt = null;
    }
  }

  /** Definite pre-dispatch failure: releases BOTH capacity slot and idempotency key. */
  releaseReservation(idempotencyKey: string, editId: string): void {
    const rec = this.idempotency.get(idempotencyKey);
    if (rec && rec.state === "reserved" && rec.editId === editId) {
      this.idempotency.delete(idempotencyKey);
    }
    const job = this.jobs.get(editId);
    if (job && !job.uncertain && job.snapshot.sequenceNumber === 1 && !job.snapshot.terminal) {
      job.subscribers.clear();
      this.jobs.delete(editId);
    }
  }

  /** Ambiguous post-dispatch failure: retains job AND idempotency record indefinitely (never expires). */
  markUncertain(idempotencyKey: string, editId: string, safeMessage: string): void {
    const rec = this.idempotency.get(idempotencyKey);
    if (rec && rec.editId === editId) {
      rec.state = "uncertain";
      rec.retentionExpiresAt = null;
    }
    const job = this.jobs.get(editId);
    if (job && !job.snapshot.terminal) {
      job.uncertain = true;
      job.terminalAt = null;
      job.retentionExpiresAt = null;
      job.snapshot = {
        ...job.snapshot,
        status: "failed",
        phase: "finished",
        sequenceNumber: job.snapshot.sequenceNumber + 1,
        outputText: "",
        error: { code: "edit_uncertain", message: safeMessage },
        terminal: true,
      };
      this.notify(job);
    }
  }

  /** Advances job monotonically; starts terminal retention clock on terminal transition. */
  advanceJob(
    editId: string,
    patch: Partial<Pick<EditJobSnapshot, "status" | "phase" | "outputText" | "artifacts" | "error" | "terminal">>,
    nowMs?: number
  ): EditJobSnapshot | null {
    const job = this.jobs.get(editId);
    if (!job) return null;
    if (job.snapshot.terminal) {
      return structuredClone(job.snapshot);
    }
    const next: EditJobSnapshot = {
      ...job.snapshot,
      ...patch,
      sequenceNumber: job.snapshot.sequenceNumber + 1,
    };
    job.snapshot = next;
    if (next.terminal && !job.uncertain) {
      const now = nowMs ?? Date.now();
      job.terminalAt = now;
      job.retentionExpiresAt = now + this.retentionMs;
      const rec = this.idempotency.get(job.idempotencyKey);
      if (rec && rec.editId === editId && rec.state !== "uncertain") {
        rec.retentionExpiresAt = job.retentionExpiresAt;
      }
    }
    this.notify(job);
    return structuredClone(next);
  }

  getSnapshot(editId: string, nowMs?: number): EditJobSnapshot | null {
    if (nowMs !== undefined) {
      this.pruneExpired(nowMs);
    }
    const job = this.jobs.get(editId);
    return job ? structuredClone(job.snapshot) : null;
  }

  isTombstoned(editId: string, nowMs?: number): boolean {
    if (nowMs !== undefined) {
      this.pruneExpired(nowMs);
    }
    return this.tombstonedEditIds.has(editId);
  }

  isUncertain(editId: string): boolean {
    return Boolean(this.jobs.get(editId)?.uncertain);
  }

  getJobCount(): number {
    return this.jobs.size;
  }

  getTombstoneCount(): number {
    return this.countTombstones();
  }

  getUsedCapacity(): number {
    return this.usedCapacity();
  }

  getRetentionMs(): number {
    return this.retentionMs;
  }

  trackTimer(timer: ReturnType<typeof setTimeout>): void {
    this.timers.add(timer);
    timer.unref?.();
  }

  untrackTimer(timer: ReturnType<typeof setTimeout>): void {
    this.timers.delete(timer);
  }

  clearTimers(): void {
    for (const t of this.timers) {
      clearTimeout(t);
    }
    this.timers.clear();
  }

  reset(): void {
    this.clearTimers();
    for (const job of this.jobs.values()) {
      job.subscribers.clear();
    }
    this.jobs.clear();
    this.idempotency.clear();
    this.tombstonedEditIds.clear();
  }

  private notify(job: InternalEditJob): void {
    const cloned = structuredClone(job.snapshot);
    for (const cb of Array.from(job.subscribers)) {
      cb(cloned);
    }
  }

  async *streamSnapshots(
    editId: string,
    signal: AbortSignal
  ): AsyncGenerator<EditJobSnapshot, void, unknown> {
    const job = this.jobs.get(editId);
    if (!job) return;

    const queue: EditJobSnapshot[] = [structuredClone(job.snapshot)];
    let wakeup: (() => void) | null = null;

    const onUpdate = (snap: EditJobSnapshot) => {
      queue.push(snap);
      if (wakeup) {
        const fn = wakeup;
        wakeup = null;
        fn();
      }
    };

    const onAbort = () => {
      if (wakeup) {
        const fn = wakeup;
        wakeup = null;
        fn();
      }
    };

    job.subscribers.add(onUpdate);
    signal.addEventListener("abort", onAbort, { once: true });

    try {
      while (!signal.aborted) {
        while (queue.length > 0) {
          const snap = queue.shift()!;
          yield snap;
          if (snap.terminal || signal.aborted) {
            return;
          }
        }
        await new Promise<void>((resolve) => {
          wakeup = resolve;
        });
      }
    } finally {
      job.subscribers.delete(onUpdate);
      signal.removeEventListener("abort", onAbort);
    }
  }
}

export interface EditQueueAdapter {
  submitEdit(request: GptImage2EditInput): Promise<{ requestId: string; mode: "mock" }>;
  completeMockJob?: (editId: string, request: GptImage2EditInput, sourceResponseId: string) => void;
}

export function scheduleMockEditLifecycle(params: {
  store: EditJobStore;
  editId: string;
  prompt: string;
  sourceResponseId: string;
  tickDelayMs?: number;
}): void {
  const { store, editId, prompt, sourceResponseId } = params;
  const delay = params.tickDelayMs ?? EDIT_MOCK_TICK_DELAY_MS;
  const lower = prompt.toLowerCase();

  const t1 = setTimeout(() => {
    store.untrackTimer(t1);
    store.advanceJob(editId, {
      status: "in_progress",
      phase: "running",
      outputText: "Applying requested edit (mock mode)…",
    });

    const t2 = setTimeout(() => {
      store.untrackTimer(t2);
      if (lower.includes("[edit-fail]")) {
        store.advanceJob(editId, {
          status: "failed",
          phase: "finished",
          outputText: "",
          artifacts: [],
          error: {
            code: "mock_edit_failed",
            message: "Mock image edit failed as requested. Your original image is unchanged.",
          },
          terminal: true,
        });
        return;
      }

      const rawOutput: GptImage2EditOutput = {
        images: [
          {
            url: buildMockEditedSvgDataUrl(prompt, sourceResponseId),
            content_type: "image/svg+xml",
            file_name: `mock-edit-${editId}.svg`,
          },
        ],
      };
      const validated = validateEditResult(rawOutput, { allowMockSvg: true });
      if (!validated.ok) {
        store.advanceJob(editId, {
          status: "failed",
          phase: "finished",
          outputText: "",
          artifacts: [],
          error: { code: validated.code, message: validated.message },
          terminal: true,
        });
        return;
      }

      store.advanceJob(editId, {
        status: "completed",
        phase: "finished",
        outputText: "Mock image edit complete (not generated by fal.ai).",
        artifacts: validated.value,
        error: null,
        terminal: true,
      });
    }, delay);
    store.trackTimer(t2);
  }, Math.max(20, Math.floor(delay / 2)));
  store.trackTimer(t1);
}

export const editJobStore = new EditJobStore();
