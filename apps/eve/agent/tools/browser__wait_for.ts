import { withSofieToolPolicy } from "../lib/sofie-tool-policy.ts";
import { defineTool } from "eve/tools";
import { browserDefinitions } from "../lib/browser-definitions.ts";
import { executeBrowserAction } from "../lib/browser-action.ts";

export default withSofieToolPolicy("browser__wait_for", defineTool({
  ...browserDefinitions.wait_for,
  async execute(input,ctx) {
    return executeBrowserAction("wait_for",input as Record<string,unknown>,ctx);
  },
}));
