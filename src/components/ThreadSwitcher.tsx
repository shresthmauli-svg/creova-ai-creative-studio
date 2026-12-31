import { useState } from "react";
import { AlertTriangle, MessageSquare, Plus, Trash2 } from "lucide-react";
import type { LocalThread } from "../lib/types";

export const CLEAR_LOCAL_THREADS_WARNING =
  "This clears the local thread list on this device only. It does not cancel remote work, delete server responses, or release backend answer locks.";

export type HydrationPausedReason =
  | "health_unavailable"
  | "missing_api_key"
  | "rate_limited"
  | "service_unavailable"
  | null;

interface ThreadSwitcherProps {
  threads: LocalThread[];
  activeLocalThreadId: string;
  storageWarning: string | null;
  hydrationPausedReason: HydrationPausedReason;
  onSelectThread: (localThreadId: string) => void;
  onNewThread: () => void;
  onClearLocalThreads: () => void;
}

export function ClearLocalThreadsNotice({
  onConfirm,
  onCancel,
}: {
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <div
      role="alertdialog"
      aria-label="Clear local threads confirmation"
      className="flex flex-col gap-2 rounded-lg border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-100 sm:flex-row sm:items-center sm:justify-between"
    >
      <div className="flex items-start gap-2">
        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-300" />
        <p className="leading-snug">{CLEAR_LOCAL_THREADS_WARNING}</p>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <button
          type="button"
          onClick={onCancel}
          className="rounded-md border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-[11px] font-medium text-zinc-200 transition hover:bg-zinc-800"
        >
          Cancel
        </button>
        <button
          type="button"
          onClick={onConfirm}
          className="rounded-md border border-rose-500/40 bg-rose-500/15 px-2.5 py-1 text-[11px] font-medium text-rose-200 transition hover:bg-rose-500/25"
        >
          Clear local list
        </button>
      </div>
    </div>
  );
}

export function ThreadSwitcher({
  threads,
  activeLocalThreadId,
  storageWarning,
  hydrationPausedReason,
  onSelectThread,
  onNewThread,
  onClearLocalThreads,
}: ThreadSwitcherProps) {
  const [confirmingClear, setConfirmingClear] = useState(false);

  const hasSavedOrMultiThreads =
    threads.length > 1 || threads.some((t) => t.conversationId !== null);

  return (
    <div className="border-b border-zinc-800/70 bg-[#0b0d10]/70">
      <div className="mx-auto max-w-4xl space-y-2 px-4 py-2 sm:px-6">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <MessageSquare className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
            <label htmlFor="creova-thread-select" className="sr-only">
              Active thread
            </label>
            <select
              id="creova-thread-select"
              value={activeLocalThreadId}
              onChange={(e) => {
                setConfirmingClear(false);
                onSelectThread(e.target.value);
              }}
              className="min-w-0 max-w-[220px] flex-1 truncate rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1 text-xs text-zinc-200 focus:border-indigo-500/60 focus:outline-none sm:max-w-[280px]"
            >
              {threads.map((thread) => {
                const count = thread.turns.length;
                const label =
                  thread.conversationId === null
                    ? "New draft (unsaved)"
                    : `${thread.title} (${count})`;
                return (
                  <option key={thread.localThreadId} value={thread.localThreadId}>
                    {label}
                  </option>
                );
              })}
            </select>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                setConfirmingClear(false);
                onNewThread();
              }}
              className="inline-flex items-center gap-1 rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-[11px] font-medium text-zinc-200 transition hover:border-zinc-700 hover:bg-zinc-800"
            >
              <Plus className="h-3 w-3" />
              New thread
            </button>

            {hasSavedOrMultiThreads && (
              <button
                type="button"
                onClick={() => setConfirmingClear((prev) => !prev)}
                className="inline-flex items-center gap-1 rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-[11px] font-medium text-zinc-400 transition hover:border-rose-500/40 hover:bg-rose-500/10 hover:text-rose-200"
              >
                <Trash2 className="h-3 w-3" />
                Clear local
              </button>
            )}
          </div>
        </div>

        {confirmingClear && (
          <ClearLocalThreadsNotice
            onCancel={() => setConfirmingClear(false)}
            onConfirm={() => {
              setConfirmingClear(false);
              onClearLocalThreads();
            }}
          />
        )}

        {storageWarning && (
          <p
            role="status"
            aria-live="polite"
            className="text-[11px] text-amber-300/90"
          >
            {storageWarning}
          </p>
        )}

        {hydrationPausedReason === "missing_api_key" && (
          <p role="status" aria-live="polite" className="text-[11px] text-amber-300/90">
            Automatic thread restore is paused because live mode has no configured API key.
          </p>
        )}
        {hydrationPausedReason === "health_unavailable" && (
          <p role="status" aria-live="polite" className="text-[11px] text-amber-300/90">
            Automatic thread restore is paused until backend mode is confirmed.
          </p>
        )}
        {hydrationPausedReason === "rate_limited" && (
          <p role="status" aria-live="polite" className="text-[11px] text-amber-300/90">
            Automatic status loading stopped due to rate limiting (429). Use Check status or Load turn later.
          </p>
        )}
        {hydrationPausedReason === "service_unavailable" && (
          <p role="status" aria-live="polite" className="text-[11px] text-amber-300/90">
            Automatic status loading stopped because the server returned 503. Local metadata is preserved.
          </p>
        )}
      </div>
    </div>
  );
}
