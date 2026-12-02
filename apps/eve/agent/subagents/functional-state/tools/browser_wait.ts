import { browserDefinitions } from "../../../lib/browser-definitions.ts";
import { qaBrowserTool } from "../../../lib/qa-browser-tool.ts";

export default qaBrowserTool(browserDefinitions.wait_for, "Functional & State");
