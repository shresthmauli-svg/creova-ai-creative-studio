import { useState } from "react";
import { Download, ImageOff } from "lucide-react";
import type { MediaFile } from "../../shared/types";

interface MediaCardProps {
  file: MediaFile;
  artifactId: string;
  isMock: boolean;
}

export function MediaCard({ file, artifactId, isMock }: MediaCardProps) {
  const [failed, setFailed] = useState(false);

  const isImage = file.mimeType.startsWith("image/");
  if (!isImage) {
    return null;
  }

  return (
    <div className="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950/70 shadow-sm">
      {failed ? (
        <div className="flex flex-col items-center justify-center gap-2 px-4 py-12 text-center text-xs text-zinc-400">
          <ImageOff className="h-6 w-6 text-zinc-500" />
          <p>This image could not be loaded (the CDN URL may have expired).</p>
        </div>
      ) : (
        <img
          src={file.url}
          alt={`Generated artwork ${artifactId}`}
          loading="lazy"
          onError={() => setFailed(true)}
          className="block max-h-[460px] w-full object-contain bg-zinc-900/50"
        />
      )}

      <div className="flex items-center justify-between gap-2 border-t border-zinc-800/80 px-3 py-2 text-[11px] text-zinc-400">
        <div className="flex items-center gap-2 truncate">
          <span className="capitalize text-zinc-300">
            {file.role || "image"}
          </span>
          {isMock && (
            <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
              Mock fixture
            </span>
          )}
          {file.urlExpiresAt && (
            <span className="truncate text-zinc-500">
              Expires {new Date(file.urlExpiresAt).toLocaleString()}
            </span>
          )}
        </div>

        <a
          href={file.url}
          download={`creova-${artifactId}`}
          target="_blank"
          rel="noreferrer"
          className="inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-zinc-300 transition hover:bg-zinc-800 hover:text-zinc-100"
        >
          <Download className="h-3 w-3" />
          Save
        </a>
      </div>
    </div>
  );
}
