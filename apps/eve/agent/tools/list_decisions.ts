import { withSofieToolPolicy } from "../lib/sofie-tool-policy.ts";
import { assertExternalAlphaTool } from "../../lib/external-alpha/tool-authority.ts";
import { defineTool } from "eve/tools";
import { z } from "zod";
import { listKnowledge } from "../../lib/knowledge.ts";
import { taskOwnerFromAuth } from "../../lib/task-runs.ts";

export default withSofieToolPolicy("list_decisions", defineTool({
  description:
    "List durable decisions, including status, rationale, reopen conditions, Goal linkage, and supersession references.",
  inputSchema: z.object({
    status: z.enum(["active", "superseded", "reopened", "reversed"]).optional(),
    goalId: z.string().min(1).optional(),
    limit: z.number().int().min(1).max(100).default(50),
  }),
  async execute(input, ctx) {
    await assertExternalAlphaTool(ctx, "list_decisions");
    return listKnowledge(taskOwnerFromAuth(ctx.session.auth), {
      ...input,
      kind: "decision",
    });
  },
}));
