import { withSofieToolPolicy } from "../lib/sofie-tool-policy.ts";
import { defineTool } from "eve/tools";
import { read } from "@agent-browser/eve/tools";
import { executeBrowserAction } from "../lib/browser-action.ts";

export default withSofieToolPolicy("browser__read", defineTool({
  ...read,
  async execute(input,ctx) {
    return executeBrowserAction("read",input as Record<string,unknown>,ctx);
  },
}));
