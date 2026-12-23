import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ApiErrorResponse,
  ChatAcceptedResponse,
  HealthResponse,
  ResponseSnapshot,
} from "../../shared/types";
import type { ConversationTurn } from "../lib/types";

function makeUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}-${Math.random()
    .toString(36)
    .slice(2)}`;
}

export function useAgentChat() {
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [turns, setTurns] = useState<ConversationTurn[]>([]);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const submittingRef = useRef(false);
  const sourcesRef = useRef<Map<string, EventSource>>(new Map());

  const closeStream = useCallback((responseId: string) => {
    const existing = sourcesRef.current.get(responseId);
    if (existing) {
      existing.close();
      sourcesRef.current.delete(responseId);
    }
  }, []);

  // Load backend health state so mode/missing-key notices are accurate and honest.
  useEffect(() => {
    let active = true;
    fetch("/api/health")
      .then(async (res) => {
        if (!res.ok) return null;
        return (await res.json()) as HealthResponse;
      })
      .then((data) => {
        if (active && data) setHealth(data);
      })
      .catch(() => {
        // Keep silent; submit errors will surface if backend is unreachable.
      });

    return () => {
      active = false;
      for (const source of sourcesRef.current.values()) {
        source.close();
      }
      sourcesRef.current.clear();
    };
  }, []);

  const openStream = useCallback(
    (responseId: string) => {
      closeStream(responseId);

      const url = `/api/responses/${encodeURIComponent(responseId)}/stream`;
      const source = new EventSource(url);
      sourcesRef.current.set(responseId, source);

      let reachedTerminal = false;

      source.addEventListener("snapshot", (event) => {
        try {
          const snapshot = JSON.parse(
            (event as MessageEvent<string>).data
          ) as ResponseSnapshot;

          // Replace the turn's full snapshot (do NOT append outputText).
          setTurns((prev) =>
            prev.map((turn) =>
              turn.responseId === responseId
                ? {
                    ...turn,
                    conversationId: snapshot.conversationId || turn.conversationId,
                    snapshot,
                    streamError: null,
                    streamClosed: snapshot.terminal || snapshot.waitingForInput,
                  }
                : turn
            )
          );

          if (snapshot.conversationId) {
            setConversationId(snapshot.conversationId);
          }

          if (snapshot.terminal || snapshot.waitingForInput) {
            reachedTerminal = true;
            closeStream(responseId);
          }
        } catch {
          // Ignore malformed event frame safely.
        }
      });

      source.addEventListener("done", () => {
        reachedTerminal = true;
        setTurns((prev) =>
          prev.map((turn) =>
            turn.responseId === responseId
              ? { ...turn, streamClosed: true }
              : turn
          )
        );
        closeStream(responseId);
      });

      source.addEventListener("error_event", (event) => {
        reachedTerminal = true;
        let payload: ApiErrorResponse = {
          error: "The response stream encountered an error.",
          code: "stream_error",
        };
        try {
          const raw = (event as MessageEvent<string>).data;
          if (raw) payload = JSON.parse(raw) as ApiErrorResponse;
        } catch {
          // Keep default safe message.
        }
        setTurns((prev) =>
          prev.map((turn) =>
            turn.responseId === responseId
              ? {
                  ...turn,
                  streamError: { code: payload.code, message: payload.error },
                  streamClosed: true,
                }
              : turn
          )
        );
        closeStream(responseId);
      });

      source.onerror = () => {
        if (reachedTerminal) {
          closeStream(responseId);
          return;
        }
        // Close cleanly — never auto-re-POST /api/chat.
        closeStream(responseId);
        setTurns((prev) =>
          prev.map((turn) =>
            turn.responseId === responseId
              ? {
                  ...turn,
                  streamError: {
                    code: "connection_interrupted",
                    message:
                      "Connection to the live stream was interrupted. Your remote task was not cancelled automatically.",
                  },
                  streamClosed: true,
                }
              : turn
          )
        );
      };
    },
    [closeStream]
  );

  const sendPrompt = useCallback(
    async (rawPrompt: string): Promise<boolean> => {
      const prompt = rawPrompt.trim();
      if (!prompt) return false;
      if (submittingRef.current) return false;

      submittingRef.current = true;
      setIsSubmitting(true);
      setSubmitError(null);

      const idempotencyKey = makeUuid();

      try {
        const res = await fetch("/api/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            prompt,
            ...(conversationId ? { conversationId } : {}),
            idempotencyKey,
          }),
        });

        if (!res.ok) {
          let errMessage = "Could not start the request. Please try again.";
          try {
            const errBody = (await res.json()) as Partial<ApiErrorResponse>;
            if (typeof errBody.error === "string" && errBody.error.trim()) {
              errMessage = errBody.error;
            }
          } catch {
            // Use fallback message.
          }
          setSubmitError(errMessage);
          return false;
        }

        const accepted = (await res.json()) as ChatAcceptedResponse;
        setConversationId(accepted.conversationId);

        setTurns((prev) => {
          if (prev.some((t) => t.responseId === accepted.responseId)) {
            return prev;
          }
          return [
            ...prev,
            {
              responseId: accepted.responseId,
              conversationId: accepted.conversationId,
              userPrompt: prompt,
              createdAt: Date.now(),
              snapshot: null,
              streamError: null,
              streamClosed: false,
            },
          ];
        });

        openStream(accepted.responseId);
        return true;
      } catch {
        setSubmitError(
          "Could not reach the server. Check that the backend is running and try again."
        );
        return false;
      } finally {
        submittingRef.current = false;
        setIsSubmitting(false);
      }
    },
    [conversationId, openStream]
  );

  const hasActiveStream = turns.some(
    (t) =>
      !t.streamClosed &&
      !t.snapshot?.terminal &&
      !t.snapshot?.waitingForInput &&
      !t.streamError
  );

  const lastCompletedTurn = [...turns]
    .reverse()
    .find((t) => t.snapshot?.status === "completed");

  return {
    health,
    turns,
    isSubmitting,
    hasActiveStream,
    submitError,
    clearSubmitError: () => setSubmitError(null),
    lastCompletedTurn,
    sendPrompt,
    reconnectStream: openStream,
  };
}
