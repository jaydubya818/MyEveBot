import { defineSofieLifecycleHook, type SofieLifecycleHandlers } from "../lib/eve-lifecycle.ts";

import { recordComputerActionRequested, recordComputerActionResult } from "../../lib/computer-sessions.ts";
import { agentForSession } from "../lib/session-settings.ts";

function ownerId(ctx: { session: { auth: { current: { principalId?: string } | null } } }): string | null {
  return ctx.session.auth.current?.principalId?.trim() || null;
}

export const lifecycle = {
    async "actions.requested"(event, ctx) {
      const owner = ownerId(ctx);
      if (!owner) return;
      const agent = await agentForSession(ctx.session.id, owner);
      if (!agent) return;
      for (const action of event.data.actions) {
        if (action.kind !== "tool-call") continue;
        await recordComputerActionRequested({
          ownerId: owner, agentId: agent.id, runtimeSessionId: ctx.session.id, callId: action.callId,
          toolName: action.toolName, toolInput: action.input && typeof action.input === "object" && !Array.isArray(action.input) ? action.input as Record<string, unknown> : {},
        });
      }
    },
    async "action.result"(event, ctx) {
      const owner = ownerId(ctx);
      const result = event.data.result;
      if (!owner || result.kind !== "tool-result") return;
      const agent = await agentForSession(ctx.session.id, owner);
      if (!agent) return;
      await recordComputerActionResult({
        ownerId: owner, agentId: agent.id, runtimeSessionId: ctx.session.id, callId: result.callId,
        toolName: result.toolName, status: event.data.status === "denied" ? "rejected" : event.data.status === "cancelled" ? "failed" : event.data.status, output: result.output,
        errorCode: event.data.error?.code, errorMessage: event.data.error?.message,
      });
    },
} satisfies SofieLifecycleHandlers;

export default defineSofieLifecycleHook(lifecycle);
