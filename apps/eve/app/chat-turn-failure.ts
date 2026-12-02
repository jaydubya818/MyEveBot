import type { SavedChatEvent } from "../lib/eve-chat-history";

function latestFailure(events: readonly SavedChatEvent[]): string | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event.type === "turn.settled") {
      return event.data.outcome === "failed" ? event.data.error?.message ?? "" : undefined;
    }
    if (event.type === "turn.failed") return event.data.message ?? "";
    if (["turn.started", "delivery.consumed", "message.received", "turn.completed", "turn.cancelled"].includes(event.type)) return;
  }
}

export function latestTurnContextLimit(events: readonly SavedChatEvent[]): boolean {
  return /\bEXTERNAL_ALPHA_CONTEXT_BOUND\b/.test(latestFailure(events) ?? "");
}

/** A recoverable failed turn remains visible after Eve returns to session.waiting. */
export function latestTurnFailed(events: readonly SavedChatEvent[]): boolean {
  return latestFailure(events) !== undefined;
}
