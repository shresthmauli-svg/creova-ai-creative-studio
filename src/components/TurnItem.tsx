import { useEffect, useState } from "react";
import { AlertCircle, HelpCircle, Loader2, Pencil, RefreshCw, Sparkles } from "lucide-react";
import type { AnswerPayload, EditSourceRef } from "../../shared/types";
import {
  getUnresolvedEditsForSource,
  requestEditStatusCheck,
  subscribeUnresolvedEdits,
} from "../lib/editClientState";
import { getEligibleImageFiles } from "../lib/mediaUrl";
import { isEditTurn, PROMPT_NOT_SAVED_PLACEHOLDER } from "../lib/threadStorage";
import {
  answerSubmissionKey,
  type AnswerSubmissionState,
  type AppMode,
  type ConversationTurn,
  type ReconciliationMeta,
} from "../lib/types";
import { MediaCard } from "./MediaCard";
import { PendingInputCard } from "./PendingInputCard";
import { StatusPill } from "./StatusPill";

interface TurnItemProps {
  turn: ConversationTurn;
  currentMode?: AppMode | null;
  mockEditEnabled?: boolean;
  availableResponseIds?: ReadonlySet<string>;
  submissions: Record<string, AnswerSubmissionState>;
  reconcileMeta?: ReconciliationMeta;
  isReconciling: boolean;
  onSubmitAnswer: (
    responseId: string,
    inputRequestId: string,
    answer: AnswerPayload,
    options?: { isRetry?: boolean }
  ) => Promise<boolean>;
  onSubmitEdit?: (params: {
    source: EditSourceRef;
    conversationId: string;
    prompt: string;
  }) => Promise<{ ok: boolean; error?: string }>;
  onReconcile: (responseId: string) => void;
  onReconnect: (responseId: string) => void;
  onLoadTurn?: (responseId: string) => void;
}

export function TurnItem({
  turn,
  currentMode = null,
  mockEditEnabled = false,
  availableResponseIds,
  submissions,
  reconcileMeta,
  isReconciling,
  onSubmitAnswer,
  onSubmitEdit,
  onReconcile,
  onReconnect,
  onLoadTurn,
}: TurnItemProps) {
  const [editingSource, setEditingSource] = useState<{
    artifactId: string;
    fileIndex: number;
  } | null>(null);
  const [editPrompt, setEditPrompt] = useState("");
  const [editError, setEditError] = useState<string | null>(null);
  const [isSubmittingEdit, setIsSubmittingEdit] = useState(false);
  const [, setUnresolvedEditVersion] = useState(0);

  useEffect(() => {
    return subscribeUnresolvedEdits(() => {
      setUnresolvedEditVersion((v) => v + 1);
    });
  }, []);

  const { snapshot, streamError, hydrationState } = turn;
  const editTurn = isEditTurn(turn);
  const isWaiting = !editTurn && Boolean(snapshot?.waitingForInput);
  const hasPendingSubmission = !editTurn && Boolean(snapshot?.pendingSubmission);
  const sourcePresent =
    !editTurn ||
    !turn.parentResponseId ||
    !availableResponseIds ||
    availableResponseIds.has(turn.parentResponseId);
  const isHydrationBlocked =
    hydrationState === "mode_mismatch" ||
    hydrationState === "unavailable" ||
    hydrationState === "deferred";
  const isHydrating =
    !snapshot && (hydrationState === "loading" || hydrationState === "queued");
  const isRunning =
    !isHydrationBlocked &&
    !streamError &&
    !hasPendingSubmission &&
    (!snapshot ||
      snapshot.status === "queued" ||
      snapshot.status === "in_progress") &&
    !isWaiting &&
    !(turn.restored && !snapshot && !isHydrating);

  const imageFiles = getEligibleImageFiles(snapshot?.artifacts);

  const pendingInputs = editTurn ? [] : (snapshot?.pendingInputs ?? []);

  const canOfferEdit = Boolean(
    onSubmitEdit &&
      mockEditEnabled &&
      currentMode === "mock" &&
      snapshot?.terminal &&
      snapshot.status === "completed" &&
      snapshot.isMock === true &&
      !isHydrationBlocked &&
      !isWaiting &&
      !hasPendingSubmission
  );

  const handleEditFormSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingSource || !onSubmitEdit || isSubmittingEdit) return;
    if (editPrompt.trim().length === 0) {
      setEditError("Enter an edit instruction first.");
      return;
    }
    setIsSubmittingEdit(true);
    setEditError(null);
    try {
      const res = await onSubmitEdit({
        source: {
          responseId: turn.responseId,
          artifactId: editingSource.artifactId,
          fileIndex: editingSource.fileIndex,
        },
        conversationId: turn.conversationId,
        // Preserve exact decoded prompt without trimming for canonical hashing and dispatch.
        prompt: editPrompt,
      });
      if (res.ok) {
        setEditPrompt("");
        setEditingSource(null);
      } else {
        setEditError(res.error ?? "Could not start the image edit.");
      }
    } finally {
      setIsSubmittingEdit(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* User message */}
      <div className="flex justify-end">
        <div
          className={`max-w-[85%] rounded-2xl rounded-tr-sm border px-4 py-2.5 text-sm leading-relaxed sm:max-w-[75%] ${
            turn.userPrompt !== null
              ? "border-zinc-700/60 bg-zinc-800 text-zinc-100"
              : "border-zinc-800 bg-zinc-900/80 italic text-zinc-400"
          }`}
        >
          {turn.userPrompt !== null ? turn.userPrompt : PROMPT_NOT_SAVED_PLACEHOLDER}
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
            ) : turn.lastKnownStatus && turn.lastKnownPhase ? (
              <StatusPill
                status={turn.lastKnownStatus}
                phase={turn.lastKnownPhase}
              />
            ) : !streamError ? (
              <StatusPill status="queued" phase="queued" />
            ) : null}
            {(snapshot?.isMock || (!snapshot && turn.mode === "mock")) && (
              <span className="rounded bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
                Mock fixture
              </span>
            )}
            {turn.restored && (
              <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] font-medium text-zinc-400">
                Restored
              </span>
            )}
            {editTurn && (
              <span className="inline-flex items-center gap-1 rounded bg-indigo-500/15 px-1.5 py-0.5 text-[10px] font-medium text-indigo-300">
                <Pencil className="h-2.5 w-2.5" />
                {sourcePresent && turn.parentResponseId
                  ? `Edited image (${turn.parentResponseId.slice(0, 14)})`
                  : "Edited image (source turn unavailable)"}
              </span>
            )}
          </div>

          {/* Mode mismatch notice — never sends GET or SSE across modes */}
          {hydrationState === "mode_mismatch" && (
            <div role="status" className="max-w-lg rounded-xl border border-amber-500/35 bg-amber-500/10 p-3 text-xs text-amber-100">
              <div className="flex items-start gap-2">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" />
                <div className="space-y-1">
                  <p className="font-medium">Saved in {turn.mode} mode</p>
                  <p className="text-amber-200/90">
                    The server is currently running in {currentMode ?? "a different"} mode. Local metadata is preserved without calling the server for this response.
                  </p>
                </div>
              </div>
            </div>
          )}

          {/* Unavailable / 404 turn notice */}
          {hydrationState === "unavailable" && (
            <div role="status" className="max-w-lg rounded-xl border border-zinc-700/80 bg-zinc-900/70 p-3 text-xs text-zinc-300">
              <div className="flex items-start gap-2">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-zinc-400" />
                <div className="space-y-1">
                  <p className="font-medium text-zinc-200">Response unavailable</p>
                  <p className="text-zinc-400">
                    {turn.hydrationError ??
                      "This response is no longer available on the server. Local metadata is preserved."}
                  </p>
                </div>
              </div>
            </div>
          )}

          {/* Older terminal turn deferred behind manual load */}
          {hydrationState === "deferred" && !snapshot && (
            <div className="flex max-w-lg flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-800 bg-zinc-900/60 px-3 py-2.5 text-xs text-zinc-300">
              <span>Older saved turn — not loaded automatically.</span>
              <button
                type="button"
                disabled={isReconciling}
                onClick={() => (onLoadTurn ?? onReconcile)(turn.responseId)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-[11px] font-medium text-zinc-100 transition hover:bg-zinc-700 disabled:opacity-60"
              >
                <RefreshCw
                  className={`h-3 w-3 ${isReconciling ? "animate-spin" : ""}`}
                />
                Load turn
              </button>
            </div>
          )}

          {/* Restoring indicator */}
          {isHydrating && (
            <div className="inline-flex items-center gap-2 rounded-lg border border-zinc-800 bg-zinc-900/60 px-3 py-2 text-xs text-zinc-400">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-400" />
              <span>Checking saved response status…</span>
            </div>
          )}

          {/* Hydration error without a loaded snapshot */}
          {hydrationState === "error" && !snapshot && !streamError && (
            <div role="alert" className="flex max-w-lg flex-wrap items-center justify-between gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2.5 text-xs text-rose-200">
              <span>
                {turn.hydrationError ?? "Could not restore this response."}
              </span>
              <button
                type="button"
                disabled={isReconciling}
                onClick={() => onReconcile(turn.responseId)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-rose-400/30 bg-rose-500/10 px-2.5 py-1 text-[11px] font-medium text-rose-100 transition hover:bg-rose-500/20 disabled:opacity-60"
              >
                <RefreshCw
                  className={`h-3 w-3 ${isReconciling ? "animate-spin" : ""}`}
                />
                Check status
              </button>
            </div>
          )}

          {/* Restored turn idle (e.g. hydration paused for missing key or health) */}
          {turn.restored &&
            !snapshot &&
            !isHydrating &&
            !isHydrationBlocked &&
            hydrationState !== "error" &&
            !streamError && (
              <div className="flex max-w-lg flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-800 bg-zinc-900/60 px-3 py-2.5 text-xs text-zinc-400">
                <span>Saved metadata loaded. Status not yet refreshed.</span>
                <button
                  type="button"
                  disabled={isReconciling}
                  onClick={() => onReconcile(turn.responseId)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-800 px-2.5 py-1 text-[11px] font-medium text-zinc-200 transition hover:bg-zinc-700 disabled:opacity-60"
                >
                  <RefreshCw
                    className={`h-3 w-3 ${isReconciling ? "animate-spin" : ""}`}
                  />
                  Check status
                </button>
              </div>
            )}

          {/* Operation activity summary (only real SDK fields, no invented percentages) */}
          {snapshot &&
            snapshot.operations.length > 0 &&
            (isRunning || snapshot.operations.some((op) => Boolean(op.errorMessage))) && (
              <div className="space-y-1.5 rounded-lg border border-zinc-800/80 bg-zinc-900/50 px-3 py-2 text-xs text-zinc-400">
                {snapshot.operations.map((op) => {
                  const hasProgressPair =
                    typeof op.progressCompleted === "number" &&
                    typeof op.progressTotal === "number" &&
                    Number.isFinite(op.progressCompleted) &&
                    Number.isFinite(op.progressTotal) &&
                    Number.isInteger(op.progressCompleted) &&
                    Number.isInteger(op.progressTotal) &&
                    op.progressTotal > 0 &&
                    op.progressCompleted >= 0 &&
                    op.progressCompleted <= op.progressTotal;
                  if (!isRunning && !op.errorMessage) return null;
                  return (
                    <div key={op.id} className="space-y-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-zinc-300">{op.name}</span>
                        <span className="shrink-0 capitalize text-zinc-500">
                          {hasProgressPair
                            ? `${op.progressCompleted} / ${op.progressTotal}`
                            : op.progressMessage ?? op.status.replace("_", " ")}
                        </span>
                      </div>
                      {isRunning && hasProgressPair && (
                        <div className="space-y-0.5">
                          <div className="h-1 w-full overflow-hidden rounded-full bg-zinc-800">
                            <div
                              className="h-full rounded-full bg-indigo-500 transition-all"
                              style={{
                                width: `${Math.round((op.progressCompleted! / op.progressTotal!) * 100)}%`,
                              }}
                            />
                          </div>
                          {op.progressMessage && (
                            <p className="text-[11px] text-zinc-500">{op.progressMessage}</p>
                          )}
                        </div>
                      )}
                      {op.errorMessage && (
                        <p role="alert" className="text-[11px] text-rose-300/90">
                          {op.errorMessage}
                        </p>
                      )}
                    </div>
                  );
                })}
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
            <div
              className={
                imageFiles.length > 1
                  ? "grid max-w-3xl grid-cols-1 gap-3 sm:grid-cols-2"
                  : "grid max-w-lg grid-cols-1 gap-3"
              }
            >
              {imageFiles.map(({ artifactId, fileIndex, file }, displayIndex) => {
                const isEditingThis =
                  editingSource?.artifactId === artifactId &&
                  editingSource.fileIndex === fileIndex;
                const editFormId = `edit-form-${turn.responseId}-${artifactId}-${fileIndex}`;
                const editInputId = `edit-input-${turn.responseId}-${artifactId}-${fileIndex}`;
                const editErrorId = `edit-error-${turn.responseId}-${artifactId}-${fileIndex}`;
                const unresolvedEntries = getUnresolvedEditsForSource(
                  turn.responseId,
                  artifactId,
                  fileIndex
                );
                return (
                  <div key={`${artifactId}-${fileIndex}`} className="min-w-0 space-y-2">
                    <MediaCard
                      artifactId={artifactId}
                      fileIndex={fileIndex}
                      displayIndex={displayIndex}
                      displayTotal={imageFiles.length}
                      file={file}
                      isMock={snapshot?.isMock === true}
                      editExpanded={onSubmitEdit ? isEditingThis && canOfferEdit : undefined}
                      editControlsId={isEditingThis && canOfferEdit ? editFormId : undefined}
                      onEdit={
                        onSubmitEdit
                          ? () => {
                              setEditError(null);
                              setEditingSource(
                                isEditingThis ? null : { artifactId, fileIndex }
                              );
                            }
                          : undefined
                      }
                      editDisabled={!canOfferEdit}
                      editDisabledReason={
                        !canOfferEdit
                          ? "Mock Mode image editing is unavailable for this image (Live Mode editing is disabled)."
                          : "Edit this image (mock mode)"
                      }
                    />
                    {unresolvedEntries.map((entry) => (
                      <div
                        key={entry.identityKey}
                        role="status"
                        className="space-y-2 rounded-xl border border-amber-500/35 bg-amber-500/10 p-3 text-xs text-amber-100"
                      >
                        <div className="flex items-start gap-2">
                          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-300" />
                          <div className="min-w-0 space-y-1">
                            <p className="font-medium">
                              {entry.unavailable
                                ? "Edit unavailable on server"
                                : "Edit outcome unconfirmed"}
                            </p>
                            {entry.lastError && (
                              <p className="text-[11px] text-amber-200/90">
                                {entry.lastError}
                              </p>
                            )}
                            {entry.lastStatusCheckMessage && (
                              <p className="text-[11px] text-amber-100/90">
                                {entry.lastStatusCheckMessage}
                              </p>
                            )}
                            {!entry.editId && (
                              <p className="text-[11px] text-amber-200/80">
                                No edit ID is available for status lookup. Duplicate-prevention protection remains active.
                              </p>
                            )}
                          </div>
                        </div>
                        {entry.editId && (
                          <div>
                            <button
                              type="button"
                              disabled={entry.checkingStatus}
                              onClick={() => void requestEditStatusCheck(entry.identityKey)}
                              className="inline-flex items-center gap-1.5 rounded-lg border border-amber-400/40 bg-amber-500/10 px-2.5 py-1 text-[11px] font-medium text-amber-100 transition hover:bg-amber-500/20 disabled:opacity-60"
                            >
                              <RefreshCw
                                className={`h-3 w-3 ${entry.checkingStatus ? "animate-spin" : ""}`}
                              />
                              Check edit status
                            </button>
                          </div>
                        )}
                      </div>
                    ))}
                    {isEditingThis && canOfferEdit && (
                      <form
                        id={editFormId}
                        onSubmit={(e) => void handleEditFormSubmit(e)}
                        className="space-y-2 rounded-xl border border-indigo-500/30 bg-zinc-900/80 p-3"
                      >
                        <label
                          htmlFor={editInputId}
                          className="block text-[11px] font-medium text-indigo-200"
                        >
                          Describe your edit (Mock Mode only — Live Mode editing disabled)
                        </label>
                        <input
                          id={editInputId}
                          type="text"
                          value={editPrompt}
                          maxLength={2000}
                          aria-invalid={Boolean(editError)}
                          aria-describedby={editError ? editErrorId : undefined}
                          onChange={(e) => {
                            setEditError(null);
                            setEditPrompt(e.target.value);
                          }}
                          placeholder="e.g., Change the mug color to matte cobalt blue"
                          className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-1.5 text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-indigo-400 focus:outline-none"
                        />
                        {editError && (
                          <p
                            id={editErrorId}
                            role="alert"
                            className="text-[11px] text-rose-300"
                          >
                            {editError}
                          </p>
                        )}
                        <div className="flex items-center justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => {
                              setEditingSource(null);
                              setEditError(null);
                            }}
                            className="rounded-md px-2.5 py-1 text-[11px] text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
                          >
                            Cancel
                          </button>
                          <button
                            type="submit"
                            disabled={isSubmittingEdit}
                            className="inline-flex items-center gap-1 rounded-md bg-indigo-500 px-3 py-1 text-[11px] font-medium text-white transition hover:bg-indigo-400 disabled:opacity-60"
                          >
                            {isSubmittingEdit && (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            )}
                            Apply edit
                          </button>
                        </div>
                      </form>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {/* Pending submission notice (even if target input isn't listed separately) */}
          {snapshot?.pendingSubmission && (
            <div className="max-w-xl space-y-2 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3.5 text-xs text-amber-100">
              <div className="flex items-start gap-2">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" />
                <div className="space-y-1">
                  <p className="font-medium">
                    Pending submission requires status check
                  </p>
                  <p className="text-amber-200/90">
                    {snapshot.pendingSubmission.error.message}
                  </p>
                  <p className="text-[11px] text-amber-200/80">
                    Input target: {snapshot.pendingSubmission.inputRequestId}. Automatic streaming is paused while delivery status is unconfirmed.
                  </p>
                </div>
              </div>
              <div>
                <button
                  type="button"
                  disabled={isReconciling}
                  onClick={() => onReconcile(turn.responseId)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-amber-400/40 bg-amber-500/10 px-2.5 py-1 text-[11px] font-medium text-amber-100 transition hover:bg-amber-500/20 disabled:opacity-60"
                >
                  <RefreshCw
                    className={`h-3 w-3 ${isReconciling ? "animate-spin" : ""}`}
                  />
                  Check status
                </button>
              </div>
            </div>
          )}

          {/* Interactive pending inputs (clarification questions & approvals) */}
          {pendingInputs.length > 0 && (
            <div className="space-y-3">
              {pendingInputs.map((item) => {
                const subKey = answerSubmissionKey(turn.responseId, item.id);
                return (
                  <PendingInputCard
                    key={subKey}
                    responseId={turn.responseId}
                    item={item}
                    submission={submissions[subKey]}
                    responseReconcileMeta={reconcileMeta}
                    isReconciling={isReconciling}
                    isMock={snapshot?.isMock === true}
                    onSubmitAnswer={onSubmitAnswer}
                    onReconcile={onReconcile}
                  />
                );
              })}
            </div>
          )}

          {/* Fallback when waitingForInput is true but zero renderable inputs arrived */}
          {isWaiting && pendingInputs.length === 0 && (
            <div className="max-w-xl space-y-2 rounded-xl border border-amber-500/30 bg-amber-500/5 p-3.5 text-xs text-amber-200">
              <div className="flex items-center gap-2 font-medium">
                <HelpCircle className="h-4 w-4 shrink-0" />
                <span>Waiting for input, but no question details were returned</span>
              </div>
              <p className="text-zinc-300">
                Refresh the response status to retrieve the latest pending input details.
              </p>
              <button
                type="button"
                disabled={isReconciling}
                onClick={() => onReconcile(turn.responseId)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-amber-400/40 bg-amber-500/10 px-2.5 py-1 text-[11px] font-medium text-amber-100 transition hover:bg-amber-500/20 disabled:opacity-60"
              >
                <RefreshCw
                  className={`h-3 w-3 ${isReconciling ? "animate-spin" : ""}`}
                />
                Check status
              </button>
            </div>
          )}

          {/* Agent failure / incomplete error */}
          {snapshot?.error && (
            <div role="alert" className="flex max-w-lg items-start gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-200">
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
            <div role="alert" className="flex max-w-lg flex-col gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-200">
              <div className="flex items-start gap-2">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
                <div>
                  <p className="font-medium">Stream interrupted</p>
                  <p className="mt-0.5 text-rose-300/90">
                    {streamError.message}
                  </p>
                </div>
              </div>
              {(streamError.code === "connection_interrupted" ||
                streamError.code === "stream_limit_reached" ||
                streamError.code === "conversation_mismatch") && (
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={isReconciling}
                    onClick={() => onReconcile(turn.responseId)}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-rose-400/30 bg-rose-500/10 px-2.5 py-1 text-[11px] font-medium text-rose-100 transition hover:bg-rose-500/20 disabled:opacity-60"
                  >
                    <RefreshCw
                      className={`h-3 w-3 ${isReconciling ? "animate-spin" : ""}`}
                    />
                    Check status
                  </button>
                  {streamError.code !== "conversation_mismatch" && (
                    <button
                      type="button"
                      onClick={() => onReconnect(turn.responseId)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-rose-400/30 bg-rose-500/10 px-2.5 py-1 text-[11px] font-medium text-rose-100 transition hover:bg-rose-500/20"
                    >
                      <RefreshCw className="h-3 w-3" />
                      Reconnect stream (read-only)
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
