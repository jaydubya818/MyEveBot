import { withSofieToolPolicy } from "../lib/sofie-tool-policy.ts";
import { defineTool } from "eve/tools";
import { z } from "zod";
import { ownerOnly } from "../lib/owner-gate";
import { denyUnqualifiedExecutor } from "../lib/unqualified-executor.ts";

export default withSofieToolPolicy("delete_skill", defineTool({
  approval: ownerOnly,
  description:
    "Delete one of the user's saved skills by name. Use when the user asks to remove a skill or a saved procedure is obsolete.",
  inputSchema: z.object({
    name: z.string().min(1).max(50).describe("The name of the skill to delete"),
  }),
  async execute({ name }, gatewayContext) {
    return denyUnqualifiedExecutor(gatewayContext, "tool.delete_skill");
  },
}));
