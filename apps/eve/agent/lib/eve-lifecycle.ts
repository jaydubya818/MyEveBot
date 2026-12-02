import { call, runs, type Usage } from "eve/events";
import { defineHook, type HookContext, type HookEvent } from "eve/hooks";

type Failure = { code: string; message: string };
type Action = { kind: "tool-call" | "subagent-call" | "skill-call" | "control"; toolName: string; callId: string; input?: unknown };
type Result = { kind: "tool-result" | "subagent-result" | "skill-result" | "control"; toolName: string; subagentName: string; callId: string; output?: unknown };
type Turn = { turnId: string };
type Step = Turn & { stepIndex: number };
type Terminal = Turn & Partial<Failure>;
type Payloads = {
  "turn.started": Turn;
  "message.received": Turn & { message: string; parts: { type: "text" | "file" }[] };
  "message.completed": Step & { message: string };
  "result.completed": Step & { result: unknown };
  "step.started": Step;
  "step.completed": Step & { usage?: Usage };
  "turn.completed": Terminal;
  "turn.failed": Terminal;
  "turn.cancelled": Terminal;
  "session.failed": Partial<Failure>;
  "actions.requested": Step & { actions: Action[] };
  "action.result": Step & { result: Result; status: "completed" | "failed" | "cancelled" | "denied"; error?: Failure };
  "compaction.requested": Turn;
  "subagent.called": { sessionId: string; childSessionId: string; callId: string; name: string };
  "subagent.completed": { callId: string; subagentName: string; output: string };
};
export type SofieLifecycleHandlers = Partial<{
  [K in keyof Payloads]: (event: { data: Payloads[K]; meta?: { at: string } }, ctx: HookContext) => void | Promise<void>;
}>;

/** Keep Sofie's audit and accounting consumers on one domain lifecycle while Eve emits v27 facts. */
export function lifecycleHandlers(handlers: SofieLifecycleHandlers) {
  const emit = <K extends keyof Payloads>(type: K, data: Payloads[K], ctx: HookContext) =>
    handlers[type]?.({ data, meta: { at: ctx.now.toISOString() } }, ctx);
  const guarded = async <K extends "turn.started" | "step.started" | "step.completed" | "actions.requested">(
    type: K, data: Payloads[K], ctx: HookContext,
  ) => {
    try {
      await emit(type, data, ctx);
    } catch (error) {
      ctx.cancel(error instanceof Error ? error.message : "Sofie execution authority unavailable.");
      throw error;
    }
  };
  const position = (ctx: HookContext, event: { scope?: { turnId?: string; runId?: string } }): Step => {
    const turnId = event.scope?.turnId ?? ctx.session.turn.id;
    const history = runs(ctx.view, { turnId });
    const index = history.findIndex(run => run.runId === event.scope?.runId);
    return { turnId, stepIndex: index < 0 ? Math.max(0, history.length - 1) : index };
  };
  return {
    "turn.started": (event: HookEvent<"turn.started">, ctx: HookContext) => guarded("turn.started", { turnId: event.data.turnId }, ctx),
    "delivery.consumed": (event: HookEvent<"delivery.consumed">, ctx: HookContext) => {
      if (!event.data.parts.length) return;
      const message = event.data.parts.filter(part => part.kind === "text").map(part => part.text).join("");
      return emit("message.received", { turnId: event.data.turnId, message, parts: event.data.parts.map(part => ({ type: part.kind })) }, ctx);
    },
    "content.completed": (event: HookEvent<"content.completed">, ctx: HookContext) => {
      if (event.data.phase !== "reply") return;
      const at = position(ctx, event);
      if (event.data.kind === "text" && typeof event.data.value === "string") {
        return emit("message.completed", { ...at, message: event.data.value }, ctx);
      }
      if (event.data.kind === "result") return emit("result.completed", { ...at, result: event.data.value }, ctx);
    },
    "model.requested": (event: HookEvent<"model.requested">, ctx: HookContext) => {
      if ("turnId" in event.data.owner) return guarded("step.started", position(ctx, event), ctx);
    },
    "model.settled": (event: HookEvent<"model.settled">, ctx: HookContext) => {
      if (event.data.outcome !== "completed" || !event.scope?.turnId) return;
      const usage = runs(ctx.view, { turnId: event.scope.turnId }).find(run => run.runId === event.data.runId)?.usage;
      return guarded("step.completed", { ...position(ctx, event), usage }, ctx);
    },
    "turn.settled": (event: HookEvent<"turn.settled">, ctx: HookContext) =>
      emit(`turn.${event.data.outcome}`, { turnId: event.data.turnId, ...event.data.error }, ctx),
    "session.ended": (event: HookEvent<"session.ended">, ctx: HookContext) => {
      if (event.data.outcome === "failed") return emit("session.failed", event.data.error ?? {}, ctx);
    },
    "call.requested": (event: HookEvent<"call.requested">, ctx: HookContext) => {
      const { capability, callId, input } = event.data;
      const kind = { tool: "tool-call", agent: "subagent-call", skill: "skill-call", control: "control" } as const;
      return guarded("actions.requested", { ...position(ctx, event), actions: [{ kind: kind[capability.kind], toolName: capability.name, callId, input }] }, ctx);
    },
    "call.settled": async (event: HookEvent<"call.settled">, ctx: HookContext) => {
      const observed = call(ctx.view, event.data.callId);
      if (!observed) return;
      const kind = { tool: "tool-result", agent: "subagent-result", skill: "skill-result", control: "control" } as const;
      const status = event.data.outcome === "completed" ? "completed" : event.data.outcome === "failed" ? "failed" : event.data.outcome === "rejected" ? "denied" : "cancelled";
      await emit("action.result", {
        ...position(ctx, event), status, error: event.data.error,
        result: { kind: kind[observed.kind], toolName: observed.name, subagentName: observed.name, callId: event.data.callId, output: event.data.output },
      }, ctx);
      if (observed.kind === "agent" && status === "completed") {
        await emit("subagent.completed", { callId: event.data.callId, subagentName: observed.name,
          output: typeof event.data.output === "string" ? event.data.output : JSON.stringify(event.data.output ?? null) }, ctx);
      }
    },
    "context.started": (event: HookEvent<"context.started">, ctx: HookContext) => {
      if (event.data.kind === "compaction") return emit("compaction.requested", { turnId: event.data.turnId ?? ctx.session.turn.id }, ctx);
    },
    "child.opened": (event: HookEvent<"child.opened">, ctx: HookContext) => {
      if ("callId" in event.data.owner) return emit("subagent.called", {
        sessionId: ctx.session.id, childSessionId: event.data.sessionId, callId: event.data.owner.callId, name: event.data.name,
      }, ctx);
    },
  };
}

export function defineSofieLifecycleHook(handlers: SofieLifecycleHandlers) {
  return defineHook({ events: lifecycleHandlers(handlers) });
}
