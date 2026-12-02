import { defineTool, type ToolContext, type ToolDefinition } from "eve/tools";
import type { ApprovalPolicy } from "eve/tools/approval";
import type { gateway } from "ai";

import { effectiveCapability } from "../../lib/agents.ts";
import { CAPABILITY_DEFINITIONS, BROWSER_TOOL_CAPABILITIES } from "../../lib/capability-registry.ts";
import { isPartnerPrincipal, PARTNER_PRIVATE_TOOLS } from "../../lib/private-owner-boundary.ts";
import { executionIdentityFromAuth, resolveExecution } from "../../lib/execution-auth.ts";
import { ownerRuntimeFromAuth } from "../../lib/relay/owner/runtime.ts";
import { routineToolAllowed } from "../../lib/routine-capabilities.ts";
import { resolveSessionAgent } from "./session-settings.ts";

const BUILTIN_CAPABILITIES: Record<string, string> = {
  bash: "terminal.execute", glob: "files.read", grep: "files.read", read_file: "files.read",
  write_file: "files.write", web_fetch: "web.read", web_search: "web.search",
  connection_search: "integration.composio", load_skill: "skill.authored", workflow: "specialist.functional-state",
};


function policyMap(): Record<string, string> {
  const map = { ...BUILTIN_CAPABILITIES };
  for (const capability of CAPABILITY_DEFINITIONS) {
    // Federation owns a step-scoped resolver and repeats this capability check
    // at its Action Gateway boundary; avoid two dynamic resolvers for one name.
    if (["federation.request", "tool.local_computer_task"].includes(capability.id)) continue;
    if (capability.kind === "tool" && capability.source.reference?.startsWith("agent/tools/")) {
      map[capability.source.reference.slice("agent/tools/".length, -3)] = capability.id;
    }
  }
  for (const [tool, capability] of Object.entries(BROWSER_TOOL_CAPABILITIES)) map[`browser__${tool}`] = capability;
  return map;
}

const TOOL_POLICY = policyMap();

export async function sofieToolDenial(toolName: string, session: Pick<ToolContext["session"], "id" | "auth">) {
  if (toolName === "eve__skill") toolName = "load_skill";
  const capabilityId = TOOL_POLICY[toolName];
  if (!capabilityId) return;
  const ownerId = session.auth.current?.principalId;
  if (isPartnerPrincipal(ownerId) && !PARTNER_PRIVATE_TOOLS.has(toolName)) {
    return "Deployment-owner capabilities are private.";
  }
  if (ownerRuntimeFromAuth(session.auth) && !["web_search", "web_fetch", "send_email"].includes(toolName)) {
    return "External Telegram work cannot access private tools.";
  }
  const agent = await resolveSessionAgent({
    ownerId, sessionId: session.id, auth: session.auth,
    primaryFallback: session.auth.current?.attributes.owner === "true",
  });
  const identity = executionIdentityFromAuth(session.auth);
  if (identity) {
    const routine = await resolveExecution(identity);
    if (!agent || routine.agentId !== agent.id || !routine.configuration.manifest?.tools.includes(toolName) ||
        !routineToolAllowed(toolName, capabilityId, routine.configuration.authority.allowedCapabilities)) {
      return "This tool is outside the reviewed Routine tool graph.";
    }
  }
  if (!agent) return;
  const decision = effectiveCapability(agent, capabilityId);
  return decision.allowed ? undefined : decision.reason ?? `Capability unavailable for ${agent.name}.`;
}

export const sofieAgentApproval: ApprovalPolicy = async ({ toolName, session }) => {
  if (toolName !== "workflow") return;
  const reason = await sofieToolDenial(toolName, session);
  if (reason) return { type: "denied", reason };
};

type SofieModel = ReturnType<typeof gateway>;
type ModelOptions = Parameters<SofieModel["doGenerate"]>[0];
type StreamPart = Awaited<ReturnType<SofieModel["doStream"]>>["stream"] extends ReadableStream<infer Part> ? Part : never;
const CATALOG_TOOLS = new Set(["web_search", "eve__skill"]);

// Eve's approval callback does not cover skill loads or provider-run search.
// Filter both before dispatch and reject any unoffered catalog call on return.
export async function scopeSofieCatalog(
  options: ModelOptions, session: Pick<ToolContext["session"], "id" | "auth">,
) {
  const available = new Set<string>();
  const tools = await Promise.all((options.tools ?? []).map(async tool => {
    if (!CATALOG_TOOLS.has(tool.name)) return tool;
    if (await sofieToolDenial(tool.name, session)) return undefined;
    available.add(tool.name);
    return tool;
  }));
  const check = (toolName: string) => {
    if (CATALOG_TOOLS.has(toolName) && !available.has(toolName)) {
      throw new Error("Tool is outside the Sofie capability policy.");
    }
  };
  if (options.toolChoice?.type === "tool") check(options.toolChoice.toolName);
  const scoped = { ...options, tools: options.tools && tools.filter(tool => tool !== undefined) };
  return { options: scoped, check };
}

export function guardSofieCatalogStream(stream: ReadableStream<StreamPart>, check: (toolName: string) => void) {
  return stream.pipeThrough(new TransformStream<StreamPart, StreamPart>({
    transform(part, controller) {
      if (part.type === "tool-call" || part.type === "tool-input-start") check(part.toolName);
      controller.enqueue(part);
    },
  }));
}


// Eve evaluates approvals before executing a tool and again when a parked call resumes.
export function withSofieToolPolicy<TInput, TOutput, T extends ToolDefinition<TInput, TOutput>>(
  name: string, tool: T & ToolDefinition<TInput, TOutput>,
): T {
  if (!TOOL_POLICY[name]) return tool;
  const prior = tool.approval;
  const request: ApprovalPolicy<any> = async ctx => {
    const denial = await sofieToolDenial(name, ctx.session);
    if (denial) return { type: "denied", reason: denial };
    return typeof prior === "function" ? prior(ctx) : prior?.request(ctx);
  };
  return defineTool({
    ...tool,
    approval: typeof prior === "object" ? { ...prior, request } : request,
  }) as T;
}
