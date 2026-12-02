import { withSofieToolPolicy } from "../lib/sofie-tool-policy.ts";
import { defineTool } from "eve/tools";
import { z } from "zod";
import { ActionGateway } from "../../lib/action-gateway.ts";
import { toolActionRequest } from "../lib/action-context.ts";
import { ownerOnly } from "../lib/owner-gate.ts";
import { factoryAdapter } from "../lib/myfactory.ts";

export default withSofieToolPolicy("get_factory_work_order", defineTool({
  approval: ownerOnly, availableInSubagents: false,
  inputSchema: z.object({ requestId: z.string().uuid() }).strict(),
  description: "Read a MyFactory handoff by request ID. Verify the local host's signed receipt and return its actual WorkOrder ID, state, and link. A not_found status means the authenticated provider lookup found no request; do not claim intake. For an existing request, no receipt means awaiting local intake. Queued means received, not executed. This never creates a new request.",
  async execute(input, ctx) {
    const action = await toolActionRequest(ctx, { capabilityId: "tool.get_factory_work_order", actionClass: "read", parameters: input });
    return new ActionGateway().execute(action, factoryAdapter("read"), ctx.abortSignal);
  },
}));
