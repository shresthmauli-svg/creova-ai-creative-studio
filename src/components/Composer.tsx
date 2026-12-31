import { type FormEvent, type KeyboardEvent } from "react";
import { AlertCircle, ArrowUp, Loader2 } from "lucide-react";

interface ComposerProps {
  value: string;
  onChange: (value: string) => void;
  onSubmit: (value: string) => void;
  isSubmitting: boolean;
  submitError: string | null;
  followUpChips: string[];
  onChipClick: (prompt: string) => void;
}

export function Composer({
  value,
  onChange,
  onSubmit,
  isSubmitting,
  submitError,
  followUpChips,
  onChipClick,
}: ComposerProps) {
  const canSend = value.trim().length > 0 && !isSubmitting;

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!canSend) return;
    onSubmit(value);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if (canSend) onSubmit(value);
    }
  };

  return (
    <div className="border-t border-zinc-800/80 bg-[#0b0d10]/95 backdrop-blur-md">
      <div className="mx-auto max-w-4xl px-4 py-3 sm:px-6">
        {submitError && (
          <div
            role="alert"
            className="mb-2.5 flex items-start gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-200"
          >
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
            <span>{submitError}</span>
          </div>
        )}

        {/* Contextual follow-up chips ONLY populate the composer — never auto-submit. */}
        {followUpChips.length > 0 && (
          <div className="mb-2.5 flex flex-wrap gap-1.5">
            {followUpChips.map((chip) => (
              <button
                key={chip}
                type="button"
                onClick={() => onChipClick(chip)}
                className="rounded-full border border-zinc-800 bg-zinc-900 px-3 py-1 text-[11px] text-zinc-300 transition hover:border-zinc-700 hover:bg-zinc-800 hover:text-zinc-100"
              >
                {chip}
              </button>
            ))}
          </div>
        )}

        <form
          onSubmit={handleSubmit}
          className="flex items-end gap-2 rounded-2xl border border-zinc-700/80 bg-zinc-900/90 p-2 shadow-sm focus-within:border-indigo-500/60"
        >
          <textarea
            rows={2}
            aria-label="Image prompt"
            value={value}
            onChange={(e) => onChange(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="Describe the image you want to create…"
            maxLength={2000}
            className="max-h-40 min-h-[44px] flex-1 resize-none bg-transparent px-2 py-1.5 text-sm leading-relaxed text-zinc-100 placeholder-zinc-500 focus:outline-none"
          />

          <button
            type="submit"
            disabled={!canSend}
            aria-label="Send prompt"
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-indigo-500 text-white transition hover:bg-indigo-400 disabled:cursor-not-allowed disabled:bg-zinc-800 disabled:text-zinc-500"
          >
            {isSubmitting ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <ArrowUp className="h-4 w-4" />
            )}
          </button>
        </form>

        <div className="mt-1.5 flex items-center justify-between px-1 text-[11px] text-zinc-500">
          <span>Enter to send · Shift+Enter for newline</span>
          <span>CREOVA · Image studio prototype</span>
        </div>
      </div>
    </div>
  );
}
