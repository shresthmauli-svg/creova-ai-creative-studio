import { Sparkles } from "lucide-react";

interface EmptyStateProps {
  onSelectPrompt: (prompt: string) => void;
}

const STARTER_PROMPTS = [
  "Generate one minimalist square studio photo of a matte white ceramic coffee mug on a plain light gray background, soft daylight, no text",
  "Create a clean flat-lay editorial photograph of wireless headphones, a leather notebook, and espresso on warm sandstone, morning light",
  "Design a vibrant studio product shot of a frosted glass perfume bottle surrounded by subtle water ripples, crisp reflections",
  "Show me an atmospheric photograph of a cozy reading corner with a brass lamp and rain on the window at dusk",
];

export function EmptyState({ onSelectPrompt }: EmptyStateProps) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center px-4 py-10 text-center">
      <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-2xl border border-indigo-500/20 bg-indigo-500/10 text-indigo-400">
        <Sparkles className="h-6 w-6" />
      </div>

      <h2 className="text-xl font-semibold tracking-tight text-zinc-100 sm:text-2xl">
        What would you like to create?
      </h2>
      <p className="mt-2 max-w-md text-sm leading-relaxed text-zinc-400">
        Describe an image in plain language. CREOVA sends your request to the
        official fal Agent SDK, which automatically chooses the right model and
        streams updates as it works.
      </p>

      <div className="mt-7 grid w-full max-w-2xl grid-cols-1 gap-2.5 sm:grid-cols-2">
        {STARTER_PROMPTS.map((prompt) => (
          <button
            key={prompt}
            type="button"
            onClick={() => onSelectPrompt(prompt)}
            className="group rounded-xl border border-zinc-800/90 bg-zinc-900/60 p-3.5 text-left text-xs leading-relaxed text-zinc-300 transition hover:border-zinc-700 hover:bg-zinc-900"
          >
            <span className="line-clamp-3 group-hover:text-zinc-100">
              {prompt}
            </span>
          </button>
        ))}
      </div>

      <p className="mt-4 text-[11px] text-zinc-500">
        Selecting a suggestion fills the composer so you can review or edit before sending.
      </p>
    </div>
  );
}
