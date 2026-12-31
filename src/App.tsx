import { useEffect, useRef, useState } from "react";
import { HelpCircle } from "lucide-react";
import { ChatRecoveryBanner } from "./components/ChatRecoveryBanner";
import { Composer } from "./components/Composer";
import { EmptyState } from "./components/EmptyState";
import { Header } from "./components/Header";
import { ThreadSwitcher } from "./components/ThreadSwitcher";
import { TurnItem } from "./components/TurnItem";
import { useAgentChat } from "./hooks/useAgentChat";
import {
  advanceTurnStatusAnnouncements,
  createInitialAnnouncementState,
  type TurnAnnouncementTrackerState,
} from "./lib/statusAnnouncements";
import { resolvePostSubmitDraftAction } from "./lib/threadStorage";

const FOLLOW_UP_CHIPS = [
  "Generate a warmer golden-hour version of this concept",
  "Create a darker, high-contrast studio lighting variation",
  "Try a minimal overhead flat-lay composition",
];

export function App() {
  const {
    health,
    threads,
    activeLocalThreadId,
    turns,
    storageWarning,
    hydrationPausedReason,
    submissions,
    reconcilingIds,
    reconcileMetaByResponse,
    isSubmitting,
    hasPausedTurn,
    submitError,
    unresolvedChats,
    clearSubmitError,
    lastCompletedTurn,
    sendPrompt,
    verifyChatRetrySafety,
    retryUnresolvedChat,
    checkUnresolvedChatStatus,
    submitEdit,
    submitAnswer,
    reconcileResponse,
    loadTurn,
    reconnectStream,
    selectThread,
    startNewThread,
    clearLocalThreads,
  } = useAgentChat();

  const [draft, setDraft] = useState("");
  const [confirmOverride, setConfirmOverride] = useState(false);
  const [statusAnnouncement, setStatusAnnouncement] = useState("");
  const announcementRef = useRef<TurnAnnouncementTrackerState>(
    createInitialAnnouncementState()
  );
  const draftRevisionRef = useRef(0);
  const endRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const result = advanceTurnStatusAnnouncements(announcementRef.current, {
      activeLocalThreadId,
      turns,
    });
    announcementRef.current = result.next;
    if (result.announced || result.threadChanged) {
      setStatusAnnouncement(result.next.message);
    }
  }, [activeLocalThreadId, turns]);

  const bumpDraftRevision = () => {
    draftRevisionRef.current += 1;
  };

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [turns]);

  const handleSubmit = async (prompt: string) => {
    const submittedRevision = draftRevisionRef.current;
    const ok = await sendPrompt(prompt);
    if (
      resolvePostSubmitDraftAction({
        accepted: ok,
        submittedRevision,
        currentRevision: draftRevisionRef.current,
      }) === "clear"
    ) {
      bumpDraftRevision();
      setDraft("");
      setConfirmOverride(false);
    }
  };

  const handleOverrideSubmit = async () => {
    const trimmed = draft.trim();
    if (!trimmed) return;
    const submittedRevision = draftRevisionRef.current;
    setConfirmOverride(false);
    const ok = await sendPrompt(trimmed, { overridePending: true });
    if (
      resolvePostSubmitDraftAction({
        accepted: ok,
        submittedRevision,
        currentRevision: draftRevisionRef.current,
      }) === "clear"
    ) {
      bumpDraftRevision();
      setDraft("");
    }
  };

  // Chips only populate the composer — never trigger a paid request automatically.
  const handlePopulateDraft = (prompt: string) => {
    bumpDraftRevision();
    clearSubmitError();
    setDraft(prompt);
  };

  const handleSelectThread = (id: string) => {
    bumpDraftRevision();
    selectThread(id);
  };

  const handleNewThread = () => {
    bumpDraftRevision();
    startNewThread();
  };

  const handleClearLocalThreads = () => {
    bumpDraftRevision();
    clearLocalThreads();
  };

  return (
    <div className="flex h-full flex-col bg-[#0b0d10] text-zinc-100">
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
      >
        {statusAnnouncement}
      </div>
      <Header health={health} />
      <ThreadSwitcher
        threads={threads}
        activeLocalThreadId={activeLocalThreadId}
        storageWarning={storageWarning}
        hydrationPausedReason={hydrationPausedReason}
        onSelectThread={handleSelectThread}
        onNewThread={handleNewThread}
        onClearLocalThreads={handleClearLocalThreads}
      />

      <main className="flex flex-1 flex-col overflow-y-auto">
        {turns.length === 0 ? (
          <EmptyState onSelectPrompt={handlePopulateDraft} />
        ) : (
          <div className="mx-auto w-full max-w-4xl flex-1 space-y-8 px-4 py-6 sm:px-6">
            {(() => {
              const availableResponseIds = new Set(turns.map((t) => t.responseId));
              return turns.map((turn) => (
                <TurnItem
                  key={turn.responseId}
                  turn={turn}
                  currentMode={health?.mode ?? null}
                  mockEditEnabled={Boolean(health?.mockEditEnabled)}
                  availableResponseIds={availableResponseIds}
                  submissions={submissions}
                  reconcileMeta={reconcileMetaByResponse[turn.responseId]}
                  isReconciling={Boolean(reconcilingIds[turn.responseId])}
                  onSubmitAnswer={submitAnswer}
                  onSubmitEdit={submitEdit}
                  onReconcile={(id) => void reconcileResponse(id)}
                  onReconnect={reconnectStream}
                  onLoadTurn={(id) => void loadTurn(id)}
                />
              ));
            })()}
            <div ref={endRef} />
          </div>
        )}
      </main>

      <ChatRecoveryBanner
        unresolvedChats={unresolvedChats}
        isSubmitting={isSubmitting}
        draft={draft}
        confirmOverride={confirmOverride}
        onToggleConfirmOverride={setConfirmOverride}
        onVerifyRetrySafety={(key) => void verifyChatRetrySafety(key)}
        onRetry={(key) => void retryUnresolvedChat(key)}
        onCheckStatus={(key) => void checkUnresolvedChatStatus(key)}
        onConfirmOverride={() => void handleOverrideSubmit()}
      />

      {hasPausedTurn && (
        <div className="border-t border-amber-500/20 bg-amber-500/5">
          <div className="mx-auto flex max-w-4xl items-center gap-2 px-4 py-1.5 text-[11px] text-amber-200 sm:px-6">
            <HelpCircle className="h-3.5 w-3.5 shrink-0 text-amber-300" />
            <span>
              An earlier turn is waiting for your input above. You can answer it there or send a new prompt below (live paused-turn behavior is unverified).
            </span>
          </div>
        </div>
      )}

      <Composer
        value={draft}
        onChange={(next) => {
          bumpDraftRevision();
          clearSubmitError();
          setDraft(next);
        }}
        onSubmit={handleSubmit}
        isSubmitting={isSubmitting}
        submitError={submitError}
        followUpChips={lastCompletedTurn ? FOLLOW_UP_CHIPS : []}
        onChipClick={handlePopulateDraft}
      />
    </div>
  );
}
export default App;
