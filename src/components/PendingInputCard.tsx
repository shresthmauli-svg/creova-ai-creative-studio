import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  HelpCircle,
  Loader2,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  XCircle,
} from "lucide-react";
import type {
  AnswerPayload,
  PendingInputItem,
} from "../../shared/types";
import {
  buildClarificationPayload,
  canRetrySubmission,
  shouldSubmitOnCardKeyDown,
  type QuestionDraft,
} from "../lib/answerState";
import type { AnswerSubmissionState, ReconciliationMeta } from "../lib/types";

interface PendingInputCardProps {
  responseId: string;
  item: PendingInputItem;
  submission: AnswerSubmissionState | undefined;
  responseReconcileMeta?: ReconciliationMeta;
  isReconciling: boolean;
  isMock: boolean;
  onSubmitAnswer: (
    responseId: string,
    inputRequestId: string,
    answer: AnswerPayload,
    options?: { isRetry?: boolean }
  ) => Promise<boolean>;
  onReconcile: (responseId: string) => void;
}

export function PendingInputCard({
  responseId,
  item,
  submission,
  responseReconcileMeta,
  isReconciling,
  isMock,
  onSubmitAnswer,
  onReconcile,
}: PendingInputCardProps) {
  const [drafts, setDrafts] = useState<Record<string, QuestionDraft>>({});
  const [localError, setLocalError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const errorBannerRef = useRef<HTMLDivElement | null>(null);

  const status = submission?.status ?? null;
  const isBusy = status === "submitting";
  const isLocked = Boolean(submission?.editLocked) || isBusy || status === "resolved";
  const cooldownUntil = submission?.cooldownUntil ?? null;
  const cooldownRemainingSec =
    cooldownUntil !== null ? Math.max(0, Math.ceil((cooldownUntil - nowMs) / 1000)) : 0;

  // Tick countdown only while a cooldown is active.
  useEffect(() => {
    if (cooldownUntil === null) return;
    const now = Date.now();
    if (cooldownUntil <= now) {
      setNowMs(now);
      return;
    }
    setNowMs(now);
    const timer = window.setInterval(() => {
      const next = Date.now();
      setNowMs(next);
      if (next >= cooldownUntil) {
        window.clearInterval(timer);
      }
    }, 500);
    return () => window.clearInterval(timer);
  }, [cooldownUntil]);

  // Focus error banner when an error/uncertain state appears.
  useEffect(() => {
    if (localError || submission?.errorMessage) {
      errorBannerRef.current?.focus();
    }
  }, [localError, submission?.errorMessage]);

  const isPendingSubmission = status === "pending_submission";
  const isUncertain = status === "uncertain";
  const isResolved = status === "resolved";

  const canRetry = canRetrySubmission(submission, isMock, cooldownRemainingSec);

  const questions = item.questions ?? [];
  const hasQuestions = questions.length > 0;

  // Clarification non-answerable check: options empty AND !allowText.
  const hasUnanswerableQuestion =
    item.kind === "clarification" &&
    (!hasQuestions || questions.some((q) => q.options.length === 0 && !q.allowText));

  // Approval acceptedAnswers check.
  const acceptedAnswers = item.acceptedAnswers ?? [];
  const allowApprove = acceptedAnswers.includes("approve");
  const allowReject = acceptedAnswers.includes("reject");
  const approvalUnavailable =
    item.kind === "approval" && acceptedAnswers.length === 0;

  const getDraft = (questionId: string): QuestionDraft =>
    drafts[questionId] ?? { selectedOptionIds: [], text: "" };

  const setSingleOption = (questionId: string, optionId: string) => {
    if (isLocked) return;
    setLocalError(null);
    setDrafts((prev) => ({
      ...prev,
      [questionId]: { ...getDraft(questionId), selectedOptionIds: [optionId] },
    }));
  };

  const toggleMultiOption = (questionId: string, optionId: string) => {
    if (isLocked) return;
    setLocalError(null);
    setDrafts((prev) => {
      const cur = getDraft(questionId);
      const exists = cur.selectedOptionIds.includes(optionId);
      const nextIds = exists
        ? cur.selectedOptionIds.filter((id) => id !== optionId)
        : [...cur.selectedOptionIds, optionId];
      return {
        ...prev,
        [questionId]: { ...cur, selectedOptionIds: nextIds },
      };
    });
  };

  const setQuestionText = (questionId: string, text: string) => {
    if (isLocked) return;
    setLocalError(null);
    setDrafts((prev) => ({
      ...prev,
      [questionId]: { ...getDraft(questionId), text },
    }));
  };

  const handleSubmitClarification = async () => {
    if (isLocked) return;
    const res = buildClarificationPayload(questions, drafts);
    if (!res.ok) {
      setLocalError(res.error);
      return;
    }
    await onSubmitAnswer(responseId, item.id, res.payload);
  };

  const handleApprovalDecision = async (decision: "approve" | "reject") => {
    if (isLocked) return;
    setLocalError(null);
    await onSubmitAnswer(responseId, item.id, { kind: "approval", decision });
  };

  const handleRetrySameKey = async () => {
    if (!submission?.submittedPayload || !submission?.idempotencyKey) return;
    setLocalError(null);
    await onSubmitAnswer(responseId, item.id, submission.submittedPayload, {
      isRetry: true,
    });
  };

  const handleCardKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const tag = (e.target as HTMLElement | null)?.tagName;
    if (
      shouldSubmitOnCardKeyDown({
        key: e.key,
        shiftKey: e.shiftKey,
        isComposing: Boolean(e.nativeEvent.isComposing),
        targetTagName: tag,
        kind: item.kind,
        questionCount: questions.length,
        isLocked,
      })
    ) {
      e.preventDefault();
      void handleSubmitClarification();
    }
  };

  const targetSummary = item.targetSummary;
  const headingId = `pending-input-${responseId}-${item.id}`;

  return (
    <section
      aria-labelledby={headingId}
      aria-busy={isBusy}
      onKeyDown={handleCardKeyDown}
      className="max-w-xl space-y-3 rounded-xl border border-amber-500/30 bg-amber-500/5 p-4 text-sm"
    >
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex items-center gap-2 font-medium text-amber-200">
          {item.kind === "approval" ? (
            <ShieldAlert className="h-4 w-4 shrink-0" />
          ) : (
            <HelpCircle className="h-4 w-4 shrink-0" />
          )}
          <h3 id={headingId} className="text-sm">
            {item.kind === "approval"
              ? "Approval required"
              : "Clarification needed"}
          </h3>
        </div>
        {item.expiresAt && (
          <span
            className="inline-flex items-center gap-1 rounded bg-zinc-900/70 px-2 py-0.5 text-[11px] text-zinc-400"
            title="Server-side expiry timestamp (enforced by server, not browser clock)"
          >
            <Clock className="h-3 w-3" />
            Expires: {item.expiresAt}
          </span>
        )}
      </div>

      {/* Prompt */}
      <p className="text-xs leading-relaxed text-zinc-200">{item.prompt}</p>

      {/* Approval target summary */}
      {item.kind === "approval" && targetSummary && (
        <div className="rounded-lg border border-zinc-700/70 bg-zinc-900/70 px-3 py-2 text-xs text-zinc-300">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-zinc-200">
              {targetSummary.label ??
                `Target ${targetSummary.itemId} (rev ${targetSummary.revision})`}
            </span>
            {targetSummary.kind && (
              <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-zinc-400">
                {targetSummary.kind}
              </span>
            )}
            <span className="text-[11px] text-zinc-500">
              rev {targetSummary.revision}
            </span>
          </div>
          {!targetSummary.resolved && (
            <p className="mt-1 text-[11px] text-zinc-400">
              Target details could not be matched in the current response output.
            </p>
          )}
        </div>
      )}

      {/* Clarification questions */}
      {item.kind === "clarification" && hasQuestions && (
        <div className="space-y-3">
          {questions.map((q) => {
            const draft = getDraft(q.id);
            const qLabelId = `${headingId}-q-${q.id}`;
            const unanswerable = q.options.length === 0 && !q.allowText;

            return (
              <fieldset
                key={q.id}
                disabled={isLocked}
                aria-labelledby={qLabelId}
                className="space-y-2 rounded-lg border border-zinc-800/80 bg-zinc-900/50 p-3 disabled:opacity-75"
              >
                <legend id={qLabelId} className="px-1 text-xs font-medium text-zinc-100">
                  {q.text}
                  <span className="ml-1.5 text-[10px] font-normal text-zinc-400">
                    {q.multiple ? "(Select one or more)" : "(Select one)"}
                    {q.allowText ? " · Optional note allowed" : ""}
                  </span>
                </legend>

                {unanswerable ? (
                  <p className="text-xs text-amber-300">
                    No answer choices or text input are available for this question. Check status to refresh.
                  </p>
                ) : (
                  <>
                    {q.options.length > 0 && (
                      <div className="space-y-1.5">
                        {q.options.map((opt) => {
                          const checked = draft.selectedOptionIds.includes(opt.id);
                          return (
                            <label
                              key={opt.id}
                              className={`flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2 text-xs transition ${
                                checked
                                  ? "border-indigo-500/60 bg-indigo-500/10 text-zinc-100"
                                  : "border-zinc-800 bg-zinc-950/40 text-zinc-300 hover:border-zinc-700"
                              } ${isLocked ? "cursor-not-allowed opacity-75" : ""}`}
                            >
                              <input
                                type={q.multiple ? "checkbox" : "radio"}
                                name={q.multiple ? `${qLabelId}-${opt.id}` : qLabelId}
                                checked={checked}
                                disabled={isLocked}
                                onChange={() =>
                                  q.multiple
                                    ? toggleMultiOption(q.id, opt.id)
                                    : setSingleOption(q.id, opt.id)
                                }
                                className="mt-0.5 accent-indigo-500"
                              />
                              <span className="min-w-0 flex-1">
                                <span className="block font-medium text-zinc-200">
                                  {opt.label}
                                </span>
                                {opt.description && (
                                  <span className="mt-0.5 block text-[11px] text-zinc-400">
                                    {opt.description}
                                  </span>
                                )}
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    )}

                    {q.allowText && (
                      <div className="space-y-1">
                        <label
                          htmlFor={`${qLabelId}-text`}
                          className="block text-[11px] text-zinc-400"
                        >
                          {q.options.length > 0
                            ? "Additional note (optional)"
                            : "Your answer"}
                        </label>
                        <textarea
                          id={`${qLabelId}-text`}
                          rows={2}
                          maxLength={1000}
                          disabled={isLocked}
                          value={draft.text}
                          onChange={(e) => setQuestionText(q.id, e.target.value)}
                          placeholder="Type your response…"
                          className="w-full resize-y rounded-lg border border-zinc-700/80 bg-zinc-950/60 px-2.5 py-1.5 text-xs text-zinc-100 placeholder-zinc-500 focus:border-indigo-500/60 focus:outline-none disabled:cursor-not-allowed"
                        />
                        <div className="text-right text-[10px] text-zinc-500">
                          {draft.text.length}/1000
                        </div>
                      </div>
                    )}
                  </>
                )}
              </fieldset>
            );
          })}
        </div>
      )}

      {/* Non-answerable approval/clarification fallbacks */}
      {item.kind === "clarification" && !hasQuestions && (
        <div className="rounded-lg border border-zinc-700/70 bg-zinc-900/70 px-3 py-2 text-xs text-amber-200">
          This clarification request has no renderable questions. Use{" "}
          <span className="font-medium">Check status</span> to refresh.
        </div>
      )}

      {approvalUnavailable && (
        <div className="rounded-lg border border-zinc-700/70 bg-zinc-900/70 px-3 py-2 text-xs text-amber-200">
          This approval checkpoint lists no accepted decisions. Use{" "}
          <span className="font-medium">Check status</span> to refresh.
        </div>
      )}

      {/* Status / Error / Recovery notices */}
      {(localError || submission?.errorMessage) && (
        <div
          ref={errorBannerRef}
          tabIndex={-1}
          role="alert"
          className={`flex items-start gap-2 rounded-lg border px-3 py-2 text-xs focus:outline-none ${
            isResolved
              ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-200"
              : isPendingSubmission || isUncertain
              ? "border-amber-500/40 bg-amber-500/10 text-amber-100"
              : "border-rose-500/30 bg-rose-500/10 text-rose-200"
          }`}
        >
          {isResolved ? (
            <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" />
          ) : (
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-300" />
          )}
          <div className="min-w-0 flex-1 space-y-1">
            <p>{localError ?? submission?.errorMessage}</p>
            {(isUncertain || isPendingSubmission) && (
              <p className="text-[11px] text-amber-200/90">
                Delivery status is not confirmed. Avoid sending a new answer until status is checked.
              </p>
            )}
            {isPendingSubmission && !isMock && (
              <p className="text-[11px] text-amber-200/90">
                Live retry is disabled while an upstream pending submission is recorded. Use Check status to monitor progress.
              </p>
            )}
            {isPendingSubmission && isMock && !submission?.idempotencyKey && (
              <p className="text-[11px] text-amber-200/90">
                Retry is unavailable because the original submission key is not stored in this browser. Use Check status to monitor progress.
              </p>
            )}
          </div>
        </div>
      )}

      {/* Accepted state confirmation */}
      {status === "accepted" && !submission?.errorMessage && (
        <div className="flex items-center gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-200">
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
          <span>Answer accepted — waiting for updated response status.</span>
        </div>
      )}

      {/* Reconciliation metadata (failed checks never overwrite lastCheckedAt) */}
      {(() => {
        const meta = submission?.reconciliationMeta ?? responseReconcileMeta;
        if (!meta) return null;
        return (
          <div className="space-y-0.5 text-[11px] text-zinc-400">
            {meta.lastCheckedAt !== null && (
              <p>
                Last status check:{" "}
                {new Date(meta.lastCheckedAt).toLocaleTimeString()}{" "}
                {meta.lastOutcome === "updated"
                  ? "(updated)"
                  : meta.lastOutcome === "unchanged"
                  ? "(no newer update yet)"
                  : "(last successful check)"}
              </p>
            )}
            {meta.lastOutcome === "error" && meta.lastErrorMessage && (
              <p className="text-rose-300/90">
                Status check failed: {meta.lastErrorMessage}
              </p>
            )}
          </div>
        );
      })()}

      {/* Action bar */}
      <div className="flex flex-wrap items-center gap-2 pt-1">
        {item.kind === "clarification" &&
          !hasUnanswerableQuestion &&
          !isLocked && (
            <button
              type="button"
              disabled={isBusy}
              onClick={() => void handleSubmitClarification()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-500 px-3.5 py-1.5 text-xs font-medium text-white transition hover:bg-indigo-400 disabled:cursor-not-allowed disabled:bg-zinc-800 disabled:text-zinc-500"
            >
              {isBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              Submit answer
            </button>
          )}

        {item.kind === "approval" && !approvalUnavailable && !isLocked && (
          <>
            {allowApprove && (
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void handleApprovalDecision("approve")}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-medium text-white transition hover:bg-emerald-500 disabled:cursor-not-allowed disabled:bg-zinc-800 disabled:text-zinc-500"
              >
                {isBusy ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <ShieldCheck className="h-3.5 w-3.5" />
                )}
                Approve
              </button>
            )}
            {allowReject && (
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void handleApprovalDecision("reject")}
                className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3.5 py-1.5 text-xs font-medium text-rose-200 transition hover:bg-rose-500/20 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <XCircle className="h-3.5 w-3.5" />
                Reject
              </button>
            )}
          </>
        )}

        {isBusy && (
          <span className="inline-flex items-center gap-1.5 text-xs text-indigo-300">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            Submitting…
          </span>
        )}

        {canRetry && (
          <button
            type="button"
            onClick={() => void handleRetrySameKey()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-amber-400/40 bg-amber-500/10 px-3 py-1.5 text-xs font-medium text-amber-100 transition hover:bg-amber-500/20"
          >
            <RefreshCw className="h-3 w-3" />
            Retry same submission
          </button>
        )}

        {(isUncertain || (isPendingSubmission && isMock)) && cooldownRemainingSec > 0 && (
          <span className="text-[11px] text-amber-300">
            Retry wait: {cooldownRemainingSec}s
          </span>
        )}

        {isPendingSubmission &&
          isMock &&
          cooldownRemainingSec === 0 &&
          submission?.reconciliationRequired && (
            <span className="text-[11px] text-amber-300">
              Check status before retrying this pending submission.
            </span>
          )}

        <button
          type="button"
          disabled={isReconciling}
          onClick={() => onReconcile(responseId)}
          className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 text-xs font-medium text-zinc-200 transition hover:border-zinc-600 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-60"
        >
          <RefreshCw
            className={`h-3 w-3 ${isReconciling ? "animate-spin" : ""}`}
          />
          Check status
        </button>
      </div>
    </section>
  );
}
