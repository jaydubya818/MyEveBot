import { withSofieToolPolicy } from "../lib/sofie-tool-policy.ts";
import { defineTool } from "eve/tools";
import { browserDefinitions } from "../lib/browser-definitions.ts";
import { executeBrowserAction } from "../lib/browser-action.ts";

export default withSofieToolPolicy("browser__screenshot", defineTool<Record<string, unknown>, Awaited<ReturnType<NonNullable<typeof browserDefinitions.screenshot.toModelOutput>>> extends never ? never : Exclude<Awaited<ReturnType<typeof browserDefinitions.screenshot.execute>>, AsyncIterable<unknown>>>({
  ...browserDefinitions.screenshot,
  async execute(input,ctx) {
    return executeBrowserAction("screenshot",input as Record<string,unknown>,ctx);
  },
}));
