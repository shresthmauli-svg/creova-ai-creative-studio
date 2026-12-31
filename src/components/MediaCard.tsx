import { useState } from "react";
import { Download, ImageOff, Loader2, Pencil, RefreshCw, ShieldAlert } from "lucide-react";
import type { MediaFile } from "../../shared/types";
import { isSafeDisplayImageUrl } from "../lib/mediaUrl";

export type UrlExpiryStatus =
  | { kind: "none" }
  | { kind: "invalid" }
  | { kind: "expired"; expiresMs: number; formatted: string }
  | { kind: "future"; expiresMs: number; formatted: string };

/**
 * Parses `urlExpiresAt` safely without ever emitting "Invalid Date".
 * Informational only — depends on the device clock and does not alter Save/Edit eligibility.
 */
export function classifyUrlExpiry(
  urlExpiresAt: string | null | undefined,
  nowMs: number = Date.now()
): UrlExpiryStatus {
  if (urlExpiresAt === null || urlExpiresAt === undefined) {
    return { kind: "none" };
  }
  const trimmed = typeof urlExpiresAt === "string" ? urlExpiresAt.trim() : "";
  if (trimmed.length === 0) {
    return { kind: "none" };
  }
  const expiresMs = Date.parse(trimmed);
  if (!Number.isFinite(expiresMs)) {
    return { kind: "invalid" };
  }
  const formatted = new Date(expiresMs).toLocaleString();
  if (expiresMs <= nowMs) {
    return { kind: "expired", expiresMs, formatted };
  }
  return { kind: "future", expiresMs, formatted };
}

export function buildMediaAltText(params: {
  artifactId: string;
  fileIndex?: number;
  displayIndex?: number;
  displayTotal?: number;
}): string {
  const { artifactId, fileIndex, displayIndex, displayTotal } = params;
  const fileSuffix = fileIndex !== undefined ? ` (file ${fileIndex})` : "";
  if (
    displayTotal !== undefined &&
    displayTotal > 1 &&
    displayIndex !== undefined
  ) {
    return `Generated artwork ${artifactId}, image ${displayIndex + 1} of ${displayTotal}${fileSuffix}`;
  }
  return `Generated artwork ${artifactId}${fileSuffix}`;
}

export function buildMediaDownloadFilename(
  artifactId: string,
  fileIndex?: number
): string {
  return fileIndex !== undefined
    ? `creova-${artifactId}-${fileIndex}`
    : `creova-${artifactId}`;
}

export type ImageLoadPhase = "loading" | "loaded" | "failed";

export interface ImageLoadState {
  url: string;
  attempt: number;
  status: ImageLoadPhase;
}

export type ImageLoadEvent =
  | { type: "load"; url: string; attempt: number }
  | { type: "error"; url: string; attempt: number }
  | { type: "reload" }
  | { type: "url_change"; url: string };

export function createInitialImageLoadState(url: string): ImageLoadState {
  return { url, attempt: 0, status: "loading" };
}

/**
 * Pure image-load transition enforcing URL + attempt identity so delayed
 * onLoad/onError events from an earlier URL or earlier manual reload attempt
 * can never overwrite the active image state.
 */
export function applyImageLoadEvent(
  state: ImageLoadState,
  event: ImageLoadEvent
): ImageLoadState {
  if (event.type === "url_change") {
    if (event.url === state.url) return state;
    return createInitialImageLoadState(event.url);
  }
  if (event.type === "reload") {
    return { url: state.url, attempt: state.attempt + 1, status: "loading" };
  }
  if (event.url !== state.url || event.attempt !== state.attempt) {
    return state;
  }
  if (event.type === "load") {
    return state.status === "loaded" ? state : { ...state, status: "loaded" };
  }
  return state.status === "failed" ? state : { ...state, status: "failed" };
}

interface MediaCardImageBodyProps {
  url: string;
  altText: string;
  expiry: UrlExpiryStatus;
}

function MediaCardImageBody({ url, altText, expiry }: MediaCardImageBodyProps) {
  const [loadState, setLoadState] = useState<ImageLoadState>(() =>
    createInitialImageLoadState(url)
  );
  const currentAttempt = loadState.attempt;

  if (loadState.status === "failed") {
    const isKnownExpired = expiry.kind === "expired";
    return (
      <div
        role="status"
        className="flex flex-col items-center justify-center gap-2 px-4 py-12 text-center text-xs text-zinc-400"
      >
        <ImageOff
          className={`h-6 w-6 ${isKnownExpired ? "text-amber-400" : "text-zinc-500"}`}
        />
        {isKnownExpired ? (
          <p className="text-amber-200/90">
            This image could not be loaded. Metadata indicates its URL expired ({expiry.formatted}).
          </p>
        ) : (
          <>
            <p>
              This image could not be loaded. The browser did not report why loading failed.
            </p>
            <button
              type="button"
              onClick={() =>
                setLoadState((prev) => applyImageLoadEvent(prev, { type: "reload" }))
              }
              className="mt-1 inline-flex items-center gap-1.5 rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-[11px] font-medium text-zinc-200 transition hover:border-zinc-600 hover:bg-zinc-800"
            >
              <RefreshCw className="h-3 w-3" />
              Try loading again
            </button>
          </>
        )}
      </div>
    );
  }

  return (
    <div className="relative bg-zinc-900/50">
      {loadState.status === "loading" && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 z-10 flex items-center justify-end p-2"
        >
          <span className="inline-flex items-center gap-1 rounded-full bg-zinc-950/75 px-2 py-0.5 text-[10px] text-zinc-400 backdrop-blur-sm">
            <Loader2 className="h-2.5 w-2.5 animate-spin text-indigo-400" />
            Loading
          </span>
        </div>
      )}
      <img
        key={currentAttempt}
        src={url}
        alt={altText}
        loading="lazy"
        referrerPolicy="no-referrer"
        onLoad={() =>
          setLoadState((prev) =>
            applyImageLoadEvent(prev, {
              type: "load",
              url,
              attempt: currentAttempt,
            })
          )
        }
        onError={() =>
          setLoadState((prev) =>
            applyImageLoadEvent(prev, {
              type: "error",
              url,
              attempt: currentAttempt,
            })
          )
        }
        className="block max-h-[460px] w-full object-contain bg-zinc-900/50"
      />
    </div>
  );
}

interface MediaCardProps {
  file: MediaFile;
  artifactId: string;
  /** Original unfiltered index inside `artifact.files`. */
  fileIndex?: number;
  /** 0-based position among displayed image cards in the turn. */
  displayIndex?: number;
  /** Total number of displayed image cards in the turn. */
  displayTotal?: number;
  /** Optional clock override (used by tests for deterministic expiry formatting). */
  nowMs?: number;
  isMock: boolean;
  onEdit?: () => void;
  editDisabled?: boolean;
  editDisabledReason?: string;
  editExpanded?: boolean;
  editControlsId?: string;
}

export function MediaCard({
  file,
  artifactId,
  fileIndex,
  displayIndex,
  displayTotal,
  nowMs,
  isMock,
  onEdit,
  editDisabled = false,
  editDisabledReason,
  editExpanded,
  editControlsId,
}: MediaCardProps) {
  const isImage = file.mimeType.startsWith("image/");
  if (!isImage) {
    return null;
  }

  // Strictly require validated Mock provenance (`isMock === true` from server snapshot)
  // to permit `data:image/svg+xml`. Persisted `turn.mode` must never authorize SVG URLs.
  const urlAllowed = isSafeDisplayImageUrl(file.url, isMock === true);
  const expiry = classifyUrlExpiry(file.urlExpiresAt, nowMs);
  const altText = buildMediaAltText({
    artifactId,
    fileIndex,
    displayIndex,
    displayTotal,
  });
  const downloadFilename = buildMediaDownloadFilename(artifactId, fileIndex);
  const showPosition =
    displayTotal !== undefined &&
    displayTotal > 1 &&
    displayIndex !== undefined;

  return (
    <div className="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950/70 shadow-sm">
      {!urlAllowed ? (
        <div
          role="status"
          className="flex flex-col items-center justify-center gap-2 px-4 py-12 text-center text-xs text-amber-300"
        >
          <ShieldAlert className="h-6 w-6 text-amber-400" />
          <p>Image blocked by URL safety policy.</p>
        </div>
      ) : (
        <MediaCardImageBody
          key={file.url}
          url={file.url}
          altText={altText}
          expiry={expiry}
        />
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-800/80 px-3 py-2 text-[11px] text-zinc-400">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          {showPosition && (
            <span className="shrink-0 font-medium text-zinc-200">
              Image {displayIndex! + 1} of {displayTotal}
            </span>
          )}
          <span className="capitalize text-zinc-300">
            {file.role || "image"}
          </span>
          {isMock && (
            <span className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
              Mock fixture
            </span>
          )}
          {expiry.kind === "future" && (
            <span className="break-words text-zinc-500">
              Expires {expiry.formatted}
            </span>
          )}
          {expiry.kind === "expired" && (
            <span className="break-words text-amber-300/90">
              Expired {expiry.formatted}
            </span>
          )}
          {expiry.kind === "invalid" && (
            <span className="text-zinc-500">
              Expiry unavailable
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {onEdit && (
            <button
              type="button"
              disabled={editDisabled}
              aria-expanded={editExpanded}
              aria-controls={editControlsId}
              title={editDisabledReason ?? "Edit this image"}
              onClick={onEdit}
              className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-indigo-300 transition hover:bg-indigo-500/15 hover:text-indigo-200 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Pencil className="h-3 w-3" />
              Edit
            </button>
          )}
          {urlAllowed && (
            <a
              href={file.url}
              download={downloadFilename}
              target="_blank"
              rel="noreferrer"
              className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-zinc-300 transition hover:bg-zinc-800 hover:text-zinc-100"
            >
              <Download className="h-3 w-3" />
              Save
            </a>
          )}
        </div>
      </div>
    </div>
  );
}
