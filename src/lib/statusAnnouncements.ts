import type { ConversationTurn } from "./types";

export type AnnounceableTurnState = "running" | "waiting_for_input" | "completed";

export interface TurnAnnouncementBaselineEntry {
  state: AnnounceableTurnState | null;
  hadSnapshot: boolean;
}

export interface TurnAnnouncementTrackerState {
  activeLocalThreadId: string | null;
  states: Record<string, TurnAnnouncementBaselineEntry>;
  message: string;
  seq: number;
}

export function createInitialAnnouncementState(): TurnAnnouncementTrackerState {
  return {
    activeLocalThreadId: null,
    states: {},
    message: "",
    seq: 0,
  };
}

/**
 * Maps a turn's current status/phase (mirroring StatusPill.tsx) to an announceable
 * transition state. Returns null for queued, failed, cancelled, incomplete, or
 * unknown states so errors remain owned by role="alert" and intermediate noise is avoided.
 */
export function classifyAnnounceableTurnState(
  turn: Pick<ConversationTurn, "snapshot" | "lastKnownStatus" | "lastKnownPhase">
): AnnounceableTurnState | null {
  const status = turn.snapshot ? turn.snapshot.status : turn.lastKnownStatus;
  const phase = turn.snapshot ? turn.snapshot.phase : turn.lastKnownPhase;
  if (!status || !phase) return null;
  if (phase === "waiting_for_input") return "waiting_for_input";
  if (status === "in_progress") return "running";
  if (status === "completed") return "completed";
  return null;
}

/**
 * Concise, non-sensitive live-region text for an announceable transition.
 * Never includes user prompts, response IDs, URLs, or raw error bodies.
 */
export function formatTurnStatusAnnouncement(
  state: AnnounceableTurnState,
  turnKind?: ConversationTurn["turnKind"]
): string {
  const subject = turnKind === "edit" ? "Image edit" : "Generation";
  switch (state) {
    case "running":
      return `${subject} running.`;
    case "waiting_for_input":
      return `${subject} waiting for input.`;
    case "completed":
      return `${subject} completed.`;
  }
}

function buildBaselineStates(
  turns: ConversationTurn[]
): Record<string, TurnAnnouncementBaselineEntry> {
  const states: Record<string, TurnAnnouncementBaselineEntry> = {};
  for (const turn of turns) {
    states[turn.responseId] = {
      state: classifyAnnounceableTurnState(turn),
      hadSnapshot: turn.snapshot !== null,
    };
  }
  return states;
}

/**
 * Pure announcement state machine scoped strictly to the active thread.
 * - Initial render and thread switches establish a silent baseline (clears message).
 * - Initial hydration of a restored turn (snapshot null -> non-null) updates baseline silently.
 * - New turns appearing during render establish a silent baseline.
 * - Only subsequent transitions into running, waiting_for_input, or completed on the
 *   active thread produce a new announcement; unchanged rerenders/progress updates are silent.
 */
export function advanceTurnStatusAnnouncements(
  prev: TurnAnnouncementTrackerState,
  params: { activeLocalThreadId: string; turns: ConversationTurn[] }
): {
  next: TurnAnnouncementTrackerState;
  announced: boolean;
  threadChanged: boolean;
} {
  const { activeLocalThreadId, turns } = params;

  if (prev.activeLocalThreadId !== activeLocalThreadId) {
    return {
      next: {
        activeLocalThreadId,
        states: buildBaselineStates(turns),
        message: "",
        seq: prev.seq,
      },
      announced: false,
      threadChanged: true,
    };
  }

  const nextStates: Record<string, TurnAnnouncementBaselineEntry> = {};
  const messages: string[] = [];

  for (const turn of turns) {
    const nextState = classifyAnnounceableTurnState(turn);
    const hasSnapshot = turn.snapshot !== null;
    const prevEntry = prev.states[turn.responseId];

    nextStates[turn.responseId] = {
      state: nextState,
      hadSnapshot: hasSnapshot,
    };

    if (!prevEntry) {
      // Newly observed turn establishes a baseline without announcing.
      continue;
    }

    const isInitialRestoredHydration =
      turn.restored && !prevEntry.hadSnapshot && hasSnapshot;
    if (isInitialRestoredHydration) {
      continue;
    }

    if (nextState !== null && nextState !== prevEntry.state) {
      const text = formatTurnStatusAnnouncement(nextState, turn.turnKind);
      if (!messages.includes(text)) {
        messages.push(text);
      }
    }
  }

  if (messages.length > 0) {
    return {
      next: {
        activeLocalThreadId,
        states: nextStates,
        message: messages.join(" "),
        seq: prev.seq + 1,
      },
      announced: true,
      threadChanged: false,
    };
  }

  return {
    next: {
      activeLocalThreadId,
      states: nextStates,
      message: prev.message,
      seq: prev.seq,
    },
    announced: false,
    threadChanged: false,
  };
}
