import { describe, expect, it } from "vitest";
import type { SavedChatEvent } from "./eve-chat-history";
import { reconcileChatSession } from "./chat-session";
const started = { type: "session.started", data: {}, meta: { id: crypto.randomUUID(), at: "2026-09-20T00:00:00Z" } } satisfies SavedChatEvent;
const received = { type: "message.received", data: { message: "Hello", turnId: "turn_0", sequence: 0 }, meta: { id: crypto.randomUUID(), at: "2026-09-20T00:00:01Z" } } satisfies SavedChatEvent;
const waiting = { type: "session.waiting", data: { continuationToken: "fresh", wait: "next-user-message" }, meta: { id: crypto.randomUUID(), at: "2026-09-20T00:00:02Z" } } satisfies SavedChatEvent;
describe("saved chat stream cursor", () => {
  it("advances an old cursor past the already-rendered turn", () => {
    const fixed = reconcileChatSession({ events: [started, received, waiting], session: { sessionId: "s", streamIndex: 1 } });
    expect(fixed.session).toEqual({ sessionId: "s", streamIndex: 3 });
  });
  it("removes replayed events even when JSONB reordered object keys", () => {
    const replay = { meta: received.meta, data: { sequence: 0, turnId: "turn_0", message: "Hello" }, type: received.type } satisfies SavedChatEvent;
    const fixed = reconcileChatSession({ events: [started, received, waiting, replay, waiting], session: { sessionId: "s", streamIndex: 3 } });
    expect(fixed.events).toHaveLength(3);
    expect(fixed.session.streamIndex).toBe(3);
  });
  it("keeps repeated prompts in distinct turns", () => {
    const second = { ...received, data: { message: "Hello", turnId: "turn_1", sequence: 1 }, meta: { id: crypto.randomUUID(), at: "2026-09-20T00:01:00Z" } } satisfies SavedChatEvent;
    expect(reconcileChatSession({ events: [started, received, waiting, second], session: { sessionId: "s", streamIndex: 3 } }).events).toHaveLength(4);
  });
  it("counts from the current session rather than older conversation history", () => {
    const next = { ...started, meta: { id: crypto.randomUUID(), at: "2026-09-21T00:00:00Z" } };
    expect(reconcileChatSession({ events: [started, received, waiting, next], session: { sessionId: "new", streamIndex: 0 } }).session.streamIndex).toBe(1);
  });
  it("does not guess a cursor from partial logs or resurrect terminal sessions", () => {
    const partial = { events: [received], session: { sessionId: "s", streamIndex: 50 } };
    expect(reconcileChatSession(partial)).toBe(partial);
    const ended = { events: [started, waiting], session: undefined };
    expect(reconcileChatSession(ended)).toBe(ended);
  });
});

describe("Eve 1.0 line cursors", () => {
  const event = (type: string, line: number, index: number, endOfLine: boolean): SavedChatEvent => ({
    type, data: {}, meta: { at: "2026-12-01T00:00:00Z", position: { line, index }, endOfLine },
  });
  const start = event("session.started", 0, 0, false);
  const admitted = event("delivery.admitted", 0, 1, true);
  const turn = event("turn.started", 1, 0, false);
  const consumed = event("delivery.consumed", 1, 1, true);
  const settled = event("turn.settled", 2, 0, false);

  it("advances only past complete persisted lines when the wire cursor is absent", () => {
    const session = { sessionId: "current", streamIndex: 0, inbox: "opaque" };
    const saved = reconcileChatSession({ session, events: [started, start, admitted, turn, consumed, settled] });
    expect(saved.session).toEqual({ ...session, streamIndex: 2 });
    expect(saved.events).toHaveLength(6);
  });

  it("deduplicates a partially stored line when the rest of the line is replayed", () => {
    const handled = event("delivery.settled", 2, 1, true);
    const saved = reconcileChatSession({
      session: { sessionId: "current", streamIndex: 2 },
      events: [start, admitted, turn, consumed, settled, settled, handled],
    });
    expect(saved.events).toEqual([start, admitted, turn, consumed, settled, handled]);
    expect(saved.session.streamIndex).toBe(3);
  });
});
