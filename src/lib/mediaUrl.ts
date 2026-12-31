import type { MediaArtifact, MediaFile } from "../../shared/types";

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MOCK_SVG_DATA_URL_PREFIX = "data:image/svg+xml;charset=utf-8,";

export interface IndexedImageFile {
  artifactId: string;
  /** Index inside the original, unfiltered `artifact.files` array. */
  fileIndex: number;
  file: MediaFile;
}

/**
 * Extracts image files while preserving each file's ORIGINAL index in `artifact.files`.
 * Never filters before indexing, so non-image entries preceding an image never renumber `fileIndex`.
 */
export function getEligibleImageFiles(
  artifacts: MediaArtifact[] | undefined
): IndexedImageFile[] {
  return (artifacts ?? []).flatMap((artifact) =>
    artifact.files
      .map((file, fileIndex) => ({ artifactId: artifact.id, fileIndex, file }))
      .filter(({ file }) => file.mimeType.startsWith("image/"))
  );
}

/**
 * Validates an image URL before rendering in <img src> or <a href>.
 * - Requires HTTPS with a non-empty hostname, no username/password, and no control characters.
 * - Does NOT invent a fal.ai host allowlist (local SDK does not establish one).
 * - Permits data:image/svg+xml ONLY when allowMockSvg === true (strictly from
 *   validated Mock provenance: snapshot.isMock === true, NEVER from persisted turn.mode).
 * - Rejects arbitrary data:, http:, blob:, file:, javascript:, and malformed URLs.
 */
export function isSafeDisplayImageUrl(
  rawUrl: unknown,
  allowMockSvg: boolean
): boolean {
  if (typeof rawUrl !== "string" || rawUrl.length === 0) {
    return false;
  }
  if (CONTROL_CHAR_RE.test(rawUrl)) {
    return false;
  }
  if (allowMockSvg && rawUrl.startsWith(MOCK_SVG_DATA_URL_PREFIX)) {
    return true;
  }
  if (/^data:/i.test(rawUrl)) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") {
    return false;
  }
  if (!parsed.hostname) {
    return false;
  }
  if (parsed.username || parsed.password) {
    return false;
  }
  return true;
}
