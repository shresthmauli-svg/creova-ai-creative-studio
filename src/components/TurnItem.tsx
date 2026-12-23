import { AlertCircle, HelpCircle, RefreshCw, Sparkles } from "lucide-react";
import type { ConversationTurn } from "../lib/types";
import { MediaCard } from "./MediaCard";
import { StatusPill } from "./StatusPill";

interface TurnItemProps {
  turn: ConversationTurn;
  onReconnect: (responseId: string) => void;
}

export function TurnItem({ turn, onReconnect }: TurnItemProps) {
  const { snapshot, streamError } = turn;
  const isWaiting = snapshot?.phase === "waiting_for_input";
  const isRunning =
    !streamError &&
    (!snapshot ||
      snapshot.status === "queued" ||
      snapshot.status === "in_progress") &&
    !isWaiting;

  const imageFiles = (snapshot?.artifacts ?? []).flatMap((artifact) =>
    artifact.files
      .filter((f) => f.mimeType.startsWith("image/"))
      .map((file) => ({ artifactId: artifact.id, file }))
  );

  return (
    <div className="space-y-4">
      {/* User message */}
      <div className="flex justify-end">
        <div className="max-w-[85%] rounded-2xl rounded-tr-sm border border-zinc-700/60 bg-zinc-800 px-4 py-2.5 text-sm leading-relaxed text-zinc-100 sm:max-w-[75%]">
          {turn.userPrompt}
        </div>
      </div>

      {/* Agent response */}
      <div className="flex items-start gap-3">
        <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-indigo-500/25 bg-indigo-500/10 text-indigo-400">
          <Sparkles className="h-3.5 w-3.5" />
        </div>

        <div className="min-w-0 flex-1 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium text-zinc-300">CREOVA</span>
            {snapshot ? (
              <StatusPill status={snapshot.status} phase={snapshot.phase} />
            ) : !streamError ? (
              <StatusPill status="queued" phase="queued" />
            ) : null}
            {snapshot?.isMock && (
              <span className="rounded bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
                Mock fixture
              </span>
            )}
          </div>

          {/* Operation activity summary (only real SDK fields, no invented percentages) */}
          {snapshot && snapshot.operations.length > 0 && isRunning && (
            <div className="space-y-1.5 rounded-lg border border-zinc-800/80 bg-zinc-900/50 px-3 py-2 text-xs text-zinc-400">
              {snapshot.operations.map((op) => (
                <div
                  key={op.id}
                  className="flex items-center justify-between gap-2"
                >
                  <span className="truncate text-zinc-300">{op.name}</span>
                  <span className="shrink-0 capitalize text-zinc-500">
                    {op.progressMessage ?? op.status.replace("_", " ")}
                  </span>
                </div>
              ))}
            </div>
          )}

          {/* Assistant text (full snapshot replacement) */}
          {snapshot?.outputText && (
            <p className="whitespace-pre-wrap text-sm leading-relaxed text-zinc-200">
              {snapshot.outputText}
            </p>
          )}

          {/* Loading placeholder card while media is being generated */}
          {isRunning && imageFiles.length === 0 && (
            <div className="flex h-52 max-w-md flex-col items-center justify-center gap-2 rounded-xl border border-zinc-800/90 bg-zinc-900/60 text-xs text-zinc-500">
              <div className="h-6 w-6 animate-pulse rounded-full bg-indigo-500/20" />
              <span>
                {snapshot?.status === "queued"
                  ? "Queued with fal Agent…"
                  : "Generating your creative…"}
              </span>
            </div>
          )}

          {/* Generated image cards */}
          {imageFiles.length > 0 && (
            <div className="grid max-w-lg grid-cols-1 gap-3">
              {imageFiles.map(({ artifactId, file }, idx) => (
                <MediaCard
                  key={`${artifactId}-${idx}`}
                  artifactId={artifactId}
                  file={file}
                  isMock={snapshot?.isMock ?? false}
                />
              ))}
            </div>
          )}

          {/* waiting_for_input (non-interactive in Tier 1) */}
          {isWaiting && (
            <div className="max-w-lg space-y-2.5 rounded-xl border border-amber-500/30 bg-amber-500/5 p-3.5 text-sm">
              <div className="flex items-center gap-2 font-medium text-amber-200">
                <HelpCircle className="h-4 w-4 shrink-0" />
                <span>The agent asked a clarifying question</span>
              </div>

              {snapshot.pendingInputs.map((item) => (
                <div key={item.id} className="space-y-1.5 text-xs text-zinc-200">
                  <p>{item.prompt}</p>
                  {item.questions?.map((q) => (
                    <div key={q.id} className="pl-2 text-zinc-300">
                      <p className="font-medium text-zinc-200">{q.text}</p>
                      {q.options.length > 0 && (
                        <ul className="mt-1 list-disc pl-4 text-zinc-400">
                          {q.options.map((opt) => (
                            <li key={opt.id}>{opt.label}</li>
                          ))}
                        </ul>
                      )}
                    </div>
                  ))}
                </div>
              ))}

              <p className="border-t border-amber-500/20 pt-2 text-xs font-medium text-amber-300">
                Follow-up replies arrive in Tier 2 — try a more specific prompt
              </p>
            </div>
          )}

          {/* Agent failure / incomplete error */}
          {snapshot?.error && (
            <div className="flex max-w-lg items-start gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-200">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
              <div>
                <p className="font-medium">Generation failed</p>
                <p className="mt-0.5 text-rose-300/90">
                  {snapshot.error.message}
                </p>
              </div>
            </div>
          )}

          {/* SSE stream / connection error */}
          {streamError && (
            <div className="flex max-w-lg flex-col gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-200">
              <div className="flex items-start gap-2">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                <div>
                  <p className="font-medium">Stream interrupted</p>
                  <p className="mt-0.5 text-rose-300/90">
                    {streamError.message}
                  </p>
                </div>
              </div>
              {streamError.code === "connection_interrupted" && (
                <div>
                  <button
                    type="button"
                    onClick={() => onReconnect(turn.responseId)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-rose-400/30 bg-rose-500/10 px-2.5 py-1 text-[11px] font-medium text-rose-100 transition hover:bg-rose-500/20"
                  >
                    <RefreshCw className="h-3 w-3" />
                    Reconnect stream (read-only)
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
