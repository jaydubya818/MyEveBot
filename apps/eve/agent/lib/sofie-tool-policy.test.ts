import { beforeEach, expect, it, vi } from "vitest";
import { defineTool } from "eve/tools";
import type { ApprovalContext } from "eve/tools/approval";
import { z } from "zod";
import { withSofieToolPolicy } from "./sofie-tool-policy.ts";

const policy = vi.hoisted(() => ({ allow: true, partner: false, routine: false }));
vi.mock("../../lib/agents.ts", () => ({
  effectiveCapability: () => ({ allowed: policy.allow, reason: "Capability revoked" }),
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
