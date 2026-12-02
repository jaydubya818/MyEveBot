import { withSofieToolPolicy } from "../lib/sofie-tool-policy.ts";
import { defineTool } from "eve/tools";
import { browserDefinitions } from "../lib/browser-definitions.ts";
import { executeBrowserAction } from "../lib/browser-action.ts";

export default withSofieToolPolicy("browser__select_option", defineTool({
  ...browserDefinitions.select_option,
  async execute(input,ctx) {
    return executeBrowserAction("select_option",input as Record<string,unknown>,ctx);
  },
}));
