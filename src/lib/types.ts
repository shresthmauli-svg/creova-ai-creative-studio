import type { ResponseSnapshot } from "../../shared/types";

export interface ConversationTurn {
  /** Keyed by Agent responseId so subsequent turns never overwrite prior turns. */
  responseId: string;
  conversationId: string;
  userPrompt: string;
  createdAt: number;
  snapshot: ResponseSnapshot | null;
  streamError: { code: string; message: string } | null;
  streamClosed: boolean;
}
