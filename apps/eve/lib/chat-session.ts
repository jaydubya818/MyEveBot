import type { ClientSessionState } from "eve/client";
import { isEve27Event, type SavedChatEvent } from "./eve-chat-history";

function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)))
      : item,
  );
}

/** Keep a persisted transcript and its next unread stream position together. */
export function reconcileChatSession<T extends {
  events?: readonly SavedChatEvent[];
  session?: ClientSessionState;
}>(chat: T): T {
  if (!chat.session?.sessionId || !chat.events?.length) return chat;
  const start = chat.events.findLastIndex(event => event.type === "session.started");
  // A partial transcript cannot establish an absolute stream position.
  if (start < 0) return chat;
  const modern = isEve27Event(chat.events[start]);
  const seen = new Set<string>();
  const events = chat.events.filter((event, i) => {
    // Only deduplicate replayed wire events, never identical user submissions.
    if (!event.meta?.at) return true;
    const key = i >= start && isEve27Event(event)
      ? `v27:${event.meta.position.line}:${event.meta.position.index}`
      : stableJson(event);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const current = events.slice(events.findLastIndex(event => event.type === "session.started"));
  const complete = current.filter(isEve27Event).findLast(event => event.meta.endOfLine !== false);
  const next = complete && (complete.meta.next ?? complete.meta.position.line + 1);
  return {
    ...chat,
    events,
    session: {
      ...chat.session,
      streamIndex: modern ? next ?? 0 : current.length,
    },
  };
}
