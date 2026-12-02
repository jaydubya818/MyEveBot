import { withSofieToolPolicy } from "../lib/sofie-tool-policy.ts";
import { defineTool } from "eve/tools";
import { click } from "@agent-browser/eve/tools";
import { executeBrowserAction } from "../lib/browser-action.ts";

export default withSofieToolPolicy("browser__click", defineTool({
  ...click,
  async execute(input,ctx) {
    return executeBrowserAction("click",input as Record<string,unknown>,ctx);
  },
}));
