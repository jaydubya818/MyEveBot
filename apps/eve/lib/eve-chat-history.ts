import { conversationOf, type EveMessage, type SessionStreamEvent } from "eve/client";

/** A stored event can predate Eve's v27 protocol. Keep old bytes as an archive. */
export type SavedChatEvent = SessionStreamEvent | {
  readonly type: string;
  // Historical Eve versions stored several different event payload schemas.
  readonly data: Readonly<Record<string, any>>;
  readonly meta?: { readonly id?: string; readonly at?: string; readonly position?: { readonly line: number; readonly index: number }; readonly next?: number; readonly endOfLine?: boolean };
  readonly scope?: { readonly turnId?: string; readonly runId?: string };
};

export function isEve27Event(event: SavedChatEvent): event is SessionStreamEvent {
  return Number.isSafeInteger(event.meta?.position?.line) && Number.isSafeInteger(event.meta?.position?.index);
}

export function isCurrentTurnBoundaryEvent(event: SavedChatEvent): boolean {
  return ["turn.settled", "turn.completed", "turn.failed", "turn.cancelled"].includes(event.type);
}

export function separateChatHistory(events: readonly SavedChatEvent[], sessionId?: string) {
  const start = sessionId ? events.findLastIndex(event =>
    isEve27Event(event) && event.type === "session.started") : -1;
  return { archive: start < 0 ? events : events.slice(0, start),
    current: start < 0 ? [] : events.slice(start).filter(isEve27Event) };
}

function archiveMessages(events: readonly SavedChatEvent[]): EveMessage[] {
  const messages: EveMessage[] = [];
  let modern: SessionStreamEvent[] = [];
  const flush = () => {
    if (!modern.length) return;
    messages.push(...conversationOf(modern).messages);
    modern = [];
  };
  for (const [index, event] of events.entries()) {
    if (isEve27Event(event)) {
      if (event.type === "session.started") flush();
      modern.push(event);
      continue;
    }
    flush();
    if (event.type !== "message.received" && event.type !== "message.completed") continue;
    if (event.type === "message.received" && event.data.kind === "execution.background_task") continue;
    const text = event.data?.message;
    const parts: EveMessage["parts"][number][] = [];
    if (event.type === "message.received" && Array.isArray(event.data.parts) && event.data.parts.length) {
      for (const part of event.data.parts) {
        if (part?.type === "text" && typeof part.text === "string") {
          parts.push({ type: "text", text: part.text });
        } else if (part?.type === "file" && typeof part.mediaType === "string") {
          parts.push({
            type: "file", mediaType: part.mediaType,
            ...(typeof part.filename === "string" ? { filename: part.filename } : {}),
            ...(typeof part.size === "number" ? { size: part.size } : {}),
            ...(typeof part.url === "string" ? { url: part.url } : {}),
          });
        }
      }
    } else if (typeof text === "string" && text) {
      parts.push({ type: "text", text });
    }
    if (!parts.length) continue;
    messages.push({
      id: `archived-${index}`,
      role: event.type === "message.received" ? "user" : "assistant",
      parts,
      metadata: { imported: true, status: "complete", turnId: typeof event.data.turnId === "string" ? event.data.turnId : undefined },
    });
  }
  flush();
  // Never carry old approvals or sign-in links into a live Eve session.
  return messages.map((message, index) => ({
    ...message, id: `archive:${index}:${message.id}`,
    metadata: { ...message.metadata, imported: true },
    parts: message.parts.filter(part => part.type === "text" || part.type === "reasoning" || part.type === "file"),
  }));
}

export { archiveMessages };
