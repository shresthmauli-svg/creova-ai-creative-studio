import { useEffect, useRef, useState } from "react";
import { Composer } from "./components/Composer";
import { EmptyState } from "./components/EmptyState";
import { Header } from "./components/Header";
import { TurnItem } from "./components/TurnItem";
import { useAgentChat } from "./hooks/useAgentChat";

const FOLLOW_UP_CHIPS = [
  "Generate a warmer golden-hour version of this concept",
  "Create a darker, high-contrast studio lighting variation",
  "Try a minimal overhead flat-lay composition",
];

export function App() {
  const {
    health,
    turns,
    isSubmitting,
    submitError,
    clearSubmitError,
    lastCompletedTurn,
    sendPrompt,
    reconnectStream,
  } = useAgentChat();

  const [draft, setDraft] = useState("");
  const endRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [turns]);

  const handleSubmit = async (prompt: string) => {
    const ok = await sendPrompt(prompt);
    if (ok) {
      setDraft("");
    }
  };

  // Chips only populate the composer — never trigger a paid request automatically.
  const handlePopulateDraft = (prompt: string) => {
    clearSubmitError();
    setDraft(prompt);
  };

  return (
    <div className="flex h-full flex-col bg-[#0b0d10] text-zinc-100">
      <Header health={health} />

      <main className="flex flex-1 flex-col overflow-y-auto">
        {turns.length === 0 ? (
          <EmptyState onSelectPrompt={handlePopulateDraft} />
        ) : (
          <div className="mx-auto w-full max-w-4xl flex-1 space-y-8 px-4 py-6 sm:px-6">
            {turns.map((turn) => (
              <TurnItem
                key={turn.responseId}
                turn={turn}
                onReconnect={reconnectStream}
              />
            ))}
            <div ref={endRef} />
          </div>
        )}
      </main>

      <Composer
        value={draft}
        onChange={(next) => {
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
