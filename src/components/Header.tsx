import { Sparkles } from "lucide-react";
import type { HealthResponse } from "../../shared/types";

interface HeaderProps {
  health: HealthResponse | null;
}

export function Header({ health }: HeaderProps) {
  return (
    <header className="sticky top-0 z-10 border-b border-zinc-800/80 bg-[#0b0d10]/90 backdrop-blur-md">
      <div className="mx-auto flex h-14 max-w-4xl items-center justify-between px-4 sm:px-6">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-gradient-to-br from-indigo-500 to-violet-600 text-white shadow-sm">
            <Sparkles className="h-4 w-4" />
          </div>
          <div className="flex items-baseline gap-2">
            <h1 className="text-sm font-semibold tracking-wide text-zinc-100">
              CREOVA
            </h1>
            <span className="hidden text-xs text-zinc-500 sm:inline">
              AI Creative Studio
            </span>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {health?.mode === "mock" && (
            <span
              className="rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-[11px] font-medium text-amber-300"
              title="Explicit mock mode is enabled via MOCK_AGENT=true"
            >
              Mock Mode
            </span>
          )}

          {health?.mode === "live" && !health.falKeyConfigured && (
            <span
              className="rounded-full border border-rose-500/30 bg-rose-500/10 px-2.5 py-1 text-[11px] font-medium text-rose-300"
              title="FAL_KEY is not configured on the server"
            >
              FAL_KEY missing
            </span>
          )}

          {/* Static informational label — not an interactive model picker in Tier 1. */}
          <span className="select-none rounded-full border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-[11px] font-medium text-zinc-400">
            Model: Auto
          </span>
        </div>
      </div>
    </header>
  );
}
