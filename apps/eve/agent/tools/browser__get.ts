import { withSofieToolPolicy } from "../lib/sofie-tool-policy.ts";
import { defineTool } from "eve/tools";
import { browserDefinitions } from "../lib/browser-definitions.ts";
import { executeBrowserAction } from "../lib/browser-action.ts";

export default withSofieToolPolicy("browser__get", defineTool({
  ...browserDefinitions.get,
  async execute(input,ctx) {
    return executeBrowserAction("get",input as Record<string,unknown>,ctx);
  },
}));
