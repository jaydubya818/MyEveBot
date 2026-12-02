import { beforeEach, describe, expect, it, vi } from "vitest";
import { defineTool } from "eve/tools";
import type { ApprovalContext } from "eve/tools/approval";
import { z } from "zod";
import { guardSofieCatalogStream, scopeSofieCatalog, sofieAgentApproval, withSofieToolPolicy } from "./sofie-tool-policy.ts";

const policy = vi.hoisted(() => ({ allow: true, partner: false, routine: false, denied: new Set<string>() }));
vi.mock("../../lib/agents.ts", () => ({
  effectiveCapability: (_agent: unknown, capability: string) => ({ allowed: policy.allow && !policy.denied.has(capability), reason: "Capability revoked" }),
}));
vi.mock("./session-settings.ts", () => ({ resolveSessionAgent: () => ({ id: "sofie" }) }));
vi.mock("../../lib/private-owner-boundary.ts", () => ({
  isPartnerPrincipal: () => policy.partner, PARTNER_PRIVATE_TOOLS: new Set(),
}));
vi.mock("../../lib/execution-auth.ts", () => ({
  executionIdentityFromAuth: () => policy.routine ? {} : null,
  resolveExecution: () => ({ agentId: "sofie", configuration: { manifest: { tools: [] } } }),
}));

const ctx = {
  session: { id: "fixture-session", auth: { current: { principalId: "fixture-owner", attributes: { owner: "true" } } } },
} as unknown as ApprovalContext<Record<string, never>>;

beforeEach(() => Object.assign(policy, { allow: true, partner: false, routine: false }));

it("preserves the tool's approval and rechecks the active grant before a resumed call", async () => {
  const approval = vi.fn(() => "user-approval" as const);
  const tool = withSofieToolPolicy("read_file", defineTool({
    description: "Read a fixture file", inputSchema: z.object({}), execute: () => ({}), approval,
  }));
  if (typeof tool.approval !== "function") throw new Error("Expected approval callback");
  expect(await tool.approval(ctx)).toBe("user-approval");
  policy.allow = false;
  expect(await tool.approval(ctx)).toEqual({ type: "denied", reason: "Capability revoked" });
  expect(approval).toHaveBeenCalledTimes(1);
});

it.each(["partner", "routine"] as const)("denies a %s caller before the original approval", async kind => {
  policy[kind] = true;
  const approval = vi.fn();
  const tool = withSofieToolPolicy("read_file", defineTool({
    description: "Read a fixture file", inputSchema: z.object({}), execute: () => ({}), approval,
  }));
  if (typeof tool.approval !== "function") throw new Error("Expected approval callback");
  expect(await tool.approval(ctx)).toMatchObject({ type: "denied" });
  expect(approval).not.toHaveBeenCalled();
});

const principal = { principalId: "test-owner", principalType: "user", authenticator: "myeve-web-session",
  attributes: { owner: "true" } };
const session = { id: "test-session", auth: { current: principal, initiator: principal } };
const options = {
  prompt: [],
  tools: [
    { type: "provider", id: "gateway.web_search", name: "web_search", args: {} },
    { type: "function", name: "eve__skill", inputSchema: { type: "object" } },
    { type: "function", name: "remember", inputSchema: { type: "object" } },
  ],
} satisfies Parameters<typeof scopeSofieCatalog>[0];

describe("Eve 1.0 tool policy", () => {
  it("keeps permitted search and authored skills in the model catalog", async () => {
    const result = await scopeSofieCatalog(options, session);
    expect(result.options.tools).toEqual(options.tools);
    expect(() => result.check("eve__skill")).not.toThrow();
  });

  it("withholds disabled tools and refuses both forced and unsolicited catalog calls", async () => {
    policy.denied.add("web.search").add("skill.authored");
    const result = await scopeSofieCatalog(options, session);
    expect(result.options.tools).toEqual([options.tools[2]]);
    expect(() => result.check("eve__skill")).toThrow("capability policy");
    await expect(scopeSofieCatalog({
      ...options, toolChoice: { type: "tool", toolName: "web_search" },
    }, session)).rejects.toThrow("capability policy");
    const intercepted = guardSofieCatalogStream(new ReadableStream({
      start(controller) {
        controller.enqueue({ type: "tool-input-start", id: "search", toolName: "web_search" });
        controller.close();
      },
    }), result.check);
    await expect(intercepted.getReader().read()).rejects.toThrow("capability policy");
  });

  it("applies the active agent's permission to built-in workflow execution", async () => {
    policy.denied.add("tool.workflow");
    await expect(sofieAgentApproval({ ...ctx, toolName: "workflow", session: { ...ctx.session, ...session } }))
      .resolves.toMatchObject({ type: "denied" });
  });
});
