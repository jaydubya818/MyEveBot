import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

import { BROWSER_TOOL_CAPABILITIES, CAPABILITY_DEFINITIONS } from "../lib/capability-registry.ts";

const eveRoot = path.resolve(import.meta.dirname, "..");
const toolDirectory = path.join(eveRoot, "agent", "tools");
const authoredTools = (await readdir(toolDirectory))
  .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
  .map((name) => `agent/tools/${name}`)
  .sort();
const registeredTools = CAPABILITY_DEFINITIONS.filter(
  (capability) => capability.source.reference?.startsWith("agent/tools/"),
).map((capability) => capability.source.reference!).sort();

// Browser wrappers retain their existing browser.* capability identities.
const governedBrowserTools = Object.entries(BROWSER_TOOL_CAPABILITIES)
  .filter(([, id]) => CAPABILITY_DEFINITIONS.some(capability => capability.id === id))
  .map(([name]) => `agent/tools/browser__${name}.ts`);
const unregistered = authoredTools.filter((file) => !registeredTools.includes(file) && !governedBrowserTools.includes(file));
const missing = (await Promise.all(unregistered.map(async (file) => {
  const source = await readFile(path.join(eveRoot, file), "utf8");
  // A standalone framework disable marker exposes no callable capability.
  return /^import \{ disableTool \} from "eve\/tools";\s*export default disableTool\(\);\s*$/.test(source) ? null : file;
}))).filter((file) => file !== null);
const stale = registeredTools.filter((file) => !authoredTools.includes(file));
const duplicateIds = CAPABILITY_DEFINITIONS.map((capability) => capability.id).filter(
  (id, index, all) => all.indexOf(id) !== index,
);

if (missing.length > 0) {
  console.error("Authored tools missing capability definitions:");
  missing.forEach((file) => console.error(`  - ${file}`));
}
if (stale.length > 0) {
  console.error("Capability definitions reference missing tools:");
  stale.forEach((file) => console.error(`  - ${file}`));
}
if (duplicateIds.length > 0) {
  console.error(`Duplicate capability ids: ${[...new Set(duplicateIds)].join(", ")}`);
}
if (missing.length > 0 || stale.length > 0 || duplicateIds.length > 0) process.exit(1);

console.log(
  `capability registry ok: ${CAPABILITY_DEFINITIONS.length} definitions, ${authoredTools.length} authored tools`,
);
