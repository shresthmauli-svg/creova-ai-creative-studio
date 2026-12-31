import { AlertTriangle } from "lucide-react";
import {
  canOfferChatRetry,
  getMonotonicNow,
  type ClientChatEntry,
} from "../lib/chatClientState";

export interface ChatRecoveryBannerProps {
  unresolvedChats: ClientChatEntry[];
  nowMono?: number | null;
  isSubmitting: boolean;
  draft: string;
  confirmOverride: boolean;
  onToggleConfirmOverride: (next: boolean) => void;
  onVerifyRetrySafety: (idempotencyKey: string) => void;
  onRetry: (idempotencyKey: string) => void;
  onCheckStatus: (idempotencyKey: string) => void;
  onConfirmOverride: () => void;
}

export function ChatRecoveryBanner({
  unresolvedChats,
  nowMono,
  isSubmitting,
  draft,
  confirmOverride,
  onToggleConfirmOverride,
  onVerifyRetrySafety,
  onRetry,
  onCheckStatus,
  onConfirmOverride,
}: ChatRecoveryBannerProps) {
  const uncertainChats = unresolvedChats.filter((e) => e.status === "uncertain");
  if (uncertainChats.length === 0) return null;

  const effectiveNowMono = nowMono === undefined ? getMonotonicNow() : nowMono;

  return (
    <div
      role="alert"
      className="border-t border-amber-500/30 bg-amber-500/10"
    >
      <div className="mx-auto max-w-4xl space-y-2 px-4 py-2 text-[11px] text-amber-100 sm:px-6">
        <div className="flex items-start gap-2">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-300" />
          <div className="flex-1 space-y-1">
            <div className="font-medium text-amber-200">
              {uncertainChats.length === 1
                ? "1 request has an uncertain outcome"
                : `${uncertainChats.length} requests have an uncertain outcome`}
            </div>
            <p className="text-amber-200/80">
              Switching or starting a new thread does not cancel an earlier request. Unresolved keys are held in memory only and are lost if you refresh this page.
            </p>
            <div className="space-y-1.5 pt-1">
              {uncertainChats.map((entry) => {
                const canCheckStatus = Boolean(
                  entry.statusLookupAvailable && entry.responseId
                );
                const retryGate = canOfferChatRetry(entry, effectiveNowMono);
                return (
                  <div
                    key={entry.idempotencyKey}
                    className="flex flex-wrap items-center justify-between gap-2 rounded border border-amber-500/20 bg-black/20 px-2.5 py-1.5"
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="truncate text-amber-100">
                        {entry.normalizedPrompt}
                      </div>
                      {entry.lastError && (
                        <div className="text-[10px] text-amber-200/80">
                          {entry.lastError}
                        </div>
                      )}
                      <div className="text-[10px] text-amber-200/60">
                        {canCheckStatus
                          ? `Response ID: ${entry.responseId} (status lookup may be attempted; retention not guaranteed)`
                          : "No response ID returned — automatic status lookup is unavailable."}
                      </div>
                      {entry.lastStatusCheckMessage && (
                        <div className="text-[10px] text-sky-200/90">
                          {entry.lastStatusCheckMessage}
                        </div>
                      )}
                      {!retryGate.allowed && retryGate.reason && (
                        <div className="text-[10px] text-amber-300/80">
                          {retryGate.reason}
                        </div>
                      )}
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      {canCheckStatus && (
                        <button
                          type="button"
                          disabled={isSubmitting}
                          onClick={() => onCheckStatus(entry.idempotencyKey)}
                          className="rounded border border-sky-400/40 bg-sky-500/20 px-2 py-1 text-[10px] font-medium text-sky-100 hover:bg-sky-500/30 disabled:opacity-50"
                        >
                          Check status
                        </button>
                      )}
                      {!retryGate.allowed && retryGate.needsFreshHealth && (
                        <button
                          type="button"
                          disabled={isSubmitting}
                          onClick={() => onVerifyRetrySafety(entry.idempotencyKey)}
                          className="rounded border border-amber-400/40 bg-amber-500/15 px-2 py-1 text-[10px] font-medium text-amber-100 hover:bg-amber-500/25 disabled:opacity-50"
                        >
                          Check retry safety
                        </button>
                      )}
                      {retryGate.allowed && (
                        <button
                          type="button"
                          disabled={isSubmitting}
                          onClick={() => onRetry(entry.idempotencyKey)}
                          className="rounded border border-amber-400/40 bg-amber-500/20 px-2 py-1 text-[10px] font-medium text-amber-100 hover:bg-amber-500/30 disabled:opacity-50"
                        >
                          Retry same request
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
            <div className="flex flex-wrap items-center gap-2 pt-1">
              {!confirmOverride ? (
                <button
                  type="button"
                  disabled={isSubmitting || !draft.trim()}
                  onClick={() => onToggleConfirmOverride(true)}
                  className="rounded border border-amber-400/30 bg-transparent px-2 py-1 text-[10px] font-medium text-amber-200 hover:bg-amber-500/20 disabled:opacity-40"
                >
                  Send draft as new request (override)...
                </button>
              ) : (
                <>
                  <span className="text-[10px] text-amber-200">
                    This sends a new request with a new key (may duplicate work/cost) and leaves earlier entries unresolved.
                  </span>
                  <button
                    type="button"
                    disabled={isSubmitting || !draft.trim()}
                    onClick={onConfirmOverride}
                    className="rounded border border-rose-400/50 bg-rose-500/20 px-2 py-1 text-[10px] font-medium text-rose-100 hover:bg-rose-500/30 disabled:opacity-50"
                  >
                    Confirm send new request
                  </button>
                  <button
                    type="button"
                    onClick={() => onToggleConfirmOverride(false)}
                    className="rounded border border-zinc-600 px-2 py-1 text-[10px] text-zinc-200 hover:bg-zinc-800"
                  >
                    Cancel
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
