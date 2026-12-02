import { withSofieToolPolicy } from "../lib/sofie-tool-policy.ts";
import { defineTool } from "eve/tools";
import { browserDefinitions } from "../lib/browser-definitions.ts";
import { executeBrowserAction } from "../lib/browser-action.ts";

export default withSofieToolPolicy("browser__press_key", defineTool({
  ...browserDefinitions.press_key,
  async execute(input,ctx) {
    return executeBrowserAction("press_key",input as Record<string,unknown>,ctx);
  },
}));
