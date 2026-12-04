import { generateKeyPairSync, sign } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { canonical } from "../engineering/factory-producer-protocol.ts";
import { digest } from "../engineering/contract.ts";
import { QDEV_BASELINE } from "../external-alpha/qualification-accounting.ts";
import { qualificationConversation } from "./conversation-model.ts";
import { ownerMessageRoute } from "./turn-route.ts";
import { qdevJourneyId } from "./custody-profile.ts";
import { journeyBinding, journeyProfile, privateBetaInstallationSchema, stageBindingId } from "./journey-profile.ts";
import { assertPlanBindsProject, deriveOwnerJourney, normalizeOwnerRequest } from "./owner-request.ts";
import { QualificationRoot, QualificationRootRefused } from "./root.ts";
import { verifyVerdict } from "./verdict.ts";

const h = (c: string) => c.repeat(64);
const OWNER = "3f0c8f7e-6a0e-4c1e-9a55-0d4b3a2f1e10";
const installation = { profile: "myeve.private-beta.owner/v1", environment: "myeve-pb-owner-local", repository: "jaydubya818/sofie-dashboards",
  inputCommit: "1".repeat(40), inputTree: "2".repeat(40), outputBranch: "sofie/owner-requests", operatingProfileSha256: h("3"), factoryVersionSha256: h("4"),
  sources: { myeve: "5".repeat(40), factory: "6".repeat(40), relay: "7".repeat(40), missioncontrol: "8".repeat(40) } } as const;
const stage = (n: 1 | 2 | 3 | 4, purposes: Array<"SOFIE" | "CODING" | "FACTORY" | "VERIFIER">) =>
  ({ stage: n, workCeilingMicrousd: 1_300_000, operations: purposes.map((purpose, i) => ({ key: `s${n}-${i}`, purpose, reserveMicrousd: 600_000 })) });
const template = { installation, plan: { slot: "Q1", stages: [stage(1, ["SOFIE", "CODING"]), stage(2, ["CODING"]), stage(3, ["FACTORY"]), stage(4, ["VERIFIER"])] } } as const;
const REQUEST = "Build me a React dashboard showing GitHub repository health and failing CI pipelines.";
const derive = (request: string) => deriveOwnerJourney({ ownerId: OWNER, template: template as never, request });

it("derives a deterministic four-stage plan whose digest binds the request text, project and repository", () => {
  const a = derive(REQUEST), again = derive(`  ${REQUEST}\r\n`), b = derive(REQUEST.replace("React", "Vue"));
  expect(again.planSha256).toBe(a.planSha256);
  expect(a.plan.stages.map(s => s.stage)).toEqual([1, 2, 3, 4]);
  expect(a.plan.binds).toEqual({ profile: "myeve.private-beta.owner/v1", requestSha256: a.requestSha256, repository: installation.repository,
    inputCommit: installation.inputCommit, outputBranch: installation.outputBranch, environment: installation.environment });
  for (const key of ["planSha256", "requestSha256"] as const) expect(b[key]).not.toBe(a[key]);
  expect(b.project.protectedSpecificationSha256).not.toBe(a.project.protectedSpecificationSha256);
  expect(b.binding.projectSha256).not.toBe(a.binding.projectSha256);
  expect(b.policy.cohortId).not.toBe(a.policy.cohortId);
  expect(qdevJourneyId(OWNER, b.project, b.policy, b.plan)).not.toBe(qdevJourneyId(OWNER, a.project, a.policy, a.plan));
  expect(stageBindingId(a.project, a.planSha256, 1)).toBe(`myeve.private-beta.owner/v1:${a.planSha256}:stage:1`);
  // A different repository changes every identity even for the same text.
  const other = deriveOwnerJourney({ ownerId: OWNER, template: { ...template, installation: { ...installation, repository: "jaydubya818/other" } } as never, request: REQUEST });
  expect(other.planSha256).not.toBe(a.planSha256); expect(other.binding.projectSha256).not.toBe(a.binding.projectSha256);
  // No frozen qualification identity leaks into the private-beta profile.
  expect(JSON.stringify([a.plan, a.project, a.policy, journeyProfile(a.project), stageBindingId(a.project, a.planSha256, 3)])).not.toMatch(/qdev-20261029/);
  expect(journeyProfile(a.project)).toMatchObject({ environment: "myeve-pb-owner-local", assurance: "PRIVATE_BETA_LOCAL" });
});

it("refuses empty, oversized and control-character requests, the frozen environment and a protected branch", () => {
  for (const bad of ["", "short", "x".repeat(2001), "Build\u0000 me a thing please"]) expect(normalizeOwnerRequest(bad)).toBeNull();
  expect(() => derive("   ")).toThrow(/QDEV_OWNER_REQUEST_INVALID/);
  expect(privateBetaInstallationSchema.safeParse({ ...installation, environment: "myeve-qdev-20261029" }).success).toBe(false);
  expect(privateBetaInstallationSchema.safeParse({ ...installation, outputBranch: "main" }).success).toBe(false);
  expect(privateBetaInstallationSchema.safeParse({ ...installation, inputCommit: "0".repeat(40) }).success).toBe(false);
});

it("binds plan and project both ways and keeps the frozen qdev formulas unchanged", () => {
  const a = derive(REQUEST), b = derive(REQUEST + " With dark mode.");
  expect(() => assertPlanBindsProject(a.plan, a.project)).not.toThrow();
  expect(() => assertPlanBindsProject(b.plan, a.project)).toThrow(/QDEV_PLAN_REQUEST_BINDING/);
  const { binds: _binds, ...unbound } = a.plan;
  expect(() => assertPlanBindsProject(unbound as never, a.project)).toThrow(/QDEV_PLAN_PROFILE_MISMATCH/);
  const qdev = { ...QDEV_BASELINE, operatingProfileSha256: h("1"), factoryVersionSha256: h("2"), protectedSpecificationSha256: h("3"),
    sources: { myeve: "a".repeat(40), factory: "b".repeat(40), relay: "c".repeat(40), missioncontrol: "d".repeat(40) } };
  expect(() => assertPlanBindsProject(a.plan, qdev as never)).toThrow(/QDEV_PLAN_PROFILE_MISMATCH/);
  expect(stageBindingId(qdev as never, a.planSha256, 2)).toBe("qdev-20261029-01:stage:2");
  expect(journeyProfile(qdev as never)).toMatchObject({ id: "qdev-20261029-01", environment: "myeve-qdev-20261029", assurance: "INDEPENDENT" });
  expect(journeyBinding(qdev as never).projectSha256).toMatch(/^[a-f0-9]{64}$/);
});

it("a verdict's signed assurance must be exactly the one the profile accepts; a local verifier never passes as independent", () => {
  const pair = generateKeyPairSync("ed25519"), key = { keyId: "local-verifier", publicKeyPem: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
    activeFrom: "2020-01-01T00:00:00Z", notAfter: "2099-01-01T00:00:00Z" };
  const a = derive(REQUEST);
  const body = { schema: "myeve.qualification-verdict/v1", assurance: "PRIVATE_BETA_LOCAL", verifierKeyId: key.keyId, ...a.binding,
    protectedSpecificationSha256: a.project.protectedSpecificationSha256, candidateCommit: "9".repeat(40), candidateTree: "8".repeat(40), buildArtifactSha256: h("7"),
    outcome: "PASS", issuedAt: "2026-11-03T00:00:00.000Z" } as const;
  const signed = (v: object) => ({ verdict: v as never, signatureBase64: sign(null, Buffer.from(canonical(v)), pair.privateKey).toString("base64") });
  const expected = { ...a.binding, protectedSpecificationSha256: a.project.protectedSpecificationSha256, candidateCommit: body.candidateCommit, candidateTree: body.candidateTree, buildArtifactSha256: body.buildArtifactSha256 };
  const run = (v: object, assurance: unknown) => verifyVerdict({ signed: signed(v), verifierKeys: [key], producerKeyIds: [], producerPublicKeysPem: [], expected: { ...expected, assurance } as never });
  expect(run(body, "PRIVATE_BETA_LOCAL").assurance).toBe("PRIVATE_BETA_LOCAL");
  expect(() => run(body, "INDEPENDENT")).toThrow(/QDEV_VERDICT_ASSURANCE/);
  expect(() => run({ ...body, assurance: "INDEPENDENT" }, "PRIVATE_BETA_LOCAL")).toThrow(/QDEV_VERDICT_ASSURANCE/);
  expect(() => run(body, undefined)).toThrow(/QDEV_VERDICT_ASSURANCE_UNSPECIFIED/);
  const { assurance: _a, ...unlabelled } = body;
  expect(() => run(unlabelled, "PRIVATE_BETA_LOCAL")).toThrow(/QDEV_VERDICT_INVALID/);
  // Relabelling after signing breaks the signature: assurance is signed.
  expect(() => verifyVerdict({ signed: { ...signed(body), verdict: { ...body, assurance: "INDEPENDENT" } as never }, verifierKeys: [key], producerKeyIds: [], producerPublicKeysPem: [],
    expected: { ...expected, assurance: "INDEPENDENT" } })).toThrow(/QDEV_VERDICT_SIGNATURE/);
  expect(() => run({ ...body, outcome: "FAIL" }, "PRIVATE_BETA_LOCAL")).toThrow(/QDEV_VERDICT_FAIL/);
});

// ---- Owner-request conversation ----
const tools = [{ type: "function", name: "qualification_journey", inputSchema: { type: "object", properties: {} } }];
const userMsg = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
const assistantMsg = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] });
const opts = (prompt: unknown[]) => ({ prompt, tools }) as any;
const textOf = (r: any) => r.content.map((p: any) => p.text ?? "").join("");
function conversation(hosted = false) {
  const derivation = (text: string) => { const d = derive(text); return { request: d.request, requestSha256: d.requestSha256, planSha256: d.planSha256,
    repository: installation.repository, environment: installation.environment, cohortId: d.policy.cohortId }; };
  return qualificationConversation({ ownerId: OWNER, revalidate: async () => true, ownerRequest: { derive: derivation }, deliveryUrl: "https://owner.example.test/app", ...(hosted ? { hosted } : {}) })
    .model({ sessionId: "s", stepKey: "s:0" });
}
afterEach(() => vi.unstubAllGlobals());

it("an owner request is only proposed (full plan digest, local assurance); a matching confirmation selects the journey tool with exactly that request", async () => {
  const fetch = vi.fn(() => { throw Error("PROVIDER_REACHED"); }); vi.stubGlobal("fetch", fetch);
  const model = conversation(), d = derive(REQUEST);
  const proposal = await model.doGenerate(opts([userMsg(REQUEST)]));
  expect(proposal.content.every((p: any) => p.type === "text")).toBe(true);
  const proposed = textOf(proposal);
  expect(proposed).toContain(`[plan ${d.planSha256}]`); expect(proposed).toContain(`confirm ${d.planSha256.slice(0, 12)}`);
  expect(proposed).toContain("PRIVATE_BETA_LOCAL"); expect(proposed).toContain("Nothing has started");
  const history = [userMsg(REQUEST), assistantMsg(proposed), userMsg(`confirm ${d.planSha256.slice(0, 12).toUpperCase()}`)];
  const started = await model.doGenerate(opts(history));
  expect(started.content).toEqual([{ type: "tool-call", toolName: "qualification_journey", toolCallId: expect.stringMatching(/^qdev-[a-f0-9]{32}$/),
    input: JSON.stringify({ request: d.request, planSha256: d.planSha256 }) }]);
  const call = { role: "assistant", content: [started.content[0]] };
  const value = { status: "COMPLETED_UNCLAIMED", readiness: "NOT_CLAIMED", authority: "NONE", stages: [1, 2, 3, 4].map(stage => ({ stage })),
    verdictSha256: h("a"), deliverySha256: h("b"), assurance: "PRIVATE_BETA_LOCAL" };
  const out = (v: unknown) => ({ role: "tool", content: [{ type: "tool-result", toolCallId: started.content[0].toolCallId, toolName: "qualification_journey", output: { type: "json", value: v } }] });
  const done = textOf(await model.doGenerate(opts([...history, call, out(value)])));
  expect(done).toContain("The confirmed request completed all four stages.");
  expect(done).toContain("NOT independent custody"); expect(done).not.toContain("Independent verdict");
  expect(done).toContain("[Open the delivered application](https://owner.example.test/app)");
  // An owner-local result that claims independent custody, or any unlabelled completion, is never presented as verified.
  expect(textOf(await model.doGenerate(opts([...history, call, out({ ...value, assurance: "INDEPENDENT" })])))).toMatch(/could not be verified/);
  const { assurance: _x, ...unlabelled } = value;
  expect(textOf(await model.doGenerate(opts([...history, call, out(unlabelled)])))).toMatch(/could not be verified/);
  // Halts are reported, never as a PASS.
  expect(textOf(await model.doGenerate(opts([...history, call, out({ status: "HALTED", readiness: "NOT_CLAIMED", authority: "NONE", stages: [], haltedAt: 1, code: "QDEV_FENCED" })]))))
    .toContain("The confirmed request stopped at stage 1 (QDEV_FENCED)");
  // A tampered call (different request text) is refused.
  const forged = { role: "assistant", content: [{ ...started.content[0], input: JSON.stringify({ request: REQUEST + "!", planSha256: d.planSha256 }) }] };
  expect(textOf(await model.doGenerate(opts([...history, forged, out(value)])))).toMatch(/could not be verified/);
  expect(fetch).not.toHaveBeenCalled();
  expect(proposal.usage.outputTokens.total).toBe(0);
});

it("a confirmation that does not match the immediately preceding proposal starts nothing", async () => {
  const model = conversation(), d = derive(REQUEST), other = derive(REQUEST + " Add dark mode.");
  const proposed = textOf(await model.doGenerate(opts([userMsg(REQUEST)])));
  const cases = [
    [userMsg(`confirm ${d.planSha256.slice(0, 12)}`)],                                                                  // no proposal at all
    [userMsg(REQUEST), assistantMsg(proposed), userMsg(`confirm ${other.planSha256.slice(0, 12)}`)],                    // wrong code
    [userMsg(REQUEST + " Add dark mode."), assistantMsg(proposed), userMsg(`confirm ${d.planSha256.slice(0, 12)}`)],    // request edited under the proposal
    [userMsg(REQUEST), assistantMsg(proposed.replace(d.planSha256, other.planSha256)), userMsg(`confirm ${other.planSha256.slice(0, 12)}`)], // forged proposal
    [userMsg(REQUEST), assistantMsg(proposed), userMsg("something else"), assistantMsg(proposed), userMsg(`confirm ${d.planSha256.slice(0, 12)}`)], // stale
  ];
  for (const prompt of cases) {
    const r = await model.doGenerate(opts(prompt));
    expect(r.content.every((p: any) => p.type === "text")).toBe(true);
  }
  expect(textOf(await model.doGenerate(opts(cases[1])))).toMatch(/does not match/);
  expect(textOf(await model.doGenerate(opts([userMsg("status")])))).toMatch(/Nothing was started/);
  expect(textOf(await model.doGenerate(opts([userMsg("hi")])))).toMatch(/Nothing was started/);
});

it.each(["hello - what model is this?", "hello", "what model is this?", "what do you remember about me?", "remember that I like green tea", "how do I build an app?", "thanks", "why did you make a plan?",
  "yes", "go ahead", "Make the app icon blue", "build the app", "Generate a game plan for Q1", "Please create a site visit checklist", "make a calculator joke", "create a dashboard? no wait, just tell me the weather"])(
  "defence in depth: %j is never derived into a plan, in a new conversation or after an earlier proposal", async (text) => {
    const model = conversation();
    const proposed = textOf(await model.doGenerate(opts([userMsg(REQUEST)])));
    expect(proposed).toMatch(/\[plan [a-f0-9]{64}\]/);                                                                   // control: an explicit build request is proposed
    for (const prompt of [[userMsg(text)], [userMsg(REQUEST), assistantMsg(proposed), userMsg(text)]]) {
      const r = await model.doGenerate(opts(prompt));
      expect(r.content.every((p: any) => p.type === "text")).toBe(true);
      expect(textOf(r)).not.toMatch(/\[plan |reply: confirm|Request digest/);
      expect(textOf(r)).toMatch(/Nothing was started/);
    }
  });

it("the owner-request conversation serves chat through the shared message router; a frozen conversation does not", async () => {
  const routed = qualificationConversation({ ownerId: OWNER, revalidate: async () => true, ownerRequest: { derive: () => null } });
  expect(routed.route).toBe(ownerMessageRoute);
  expect(routed.route!("hello - what model is this?")).toBe("CHAT");
  expect(routed.route!(REQUEST)).toBe("JOURNEY");
  expect(qualificationConversation({ ownerId: OWNER, revalidate: async () => true, approvedRequest: REQUEST }).route).toBeUndefined();
});

it("the web channel's Client context marker between the proposal and the confirmation is skipped as metadata, never treated as the owner's turn", async () => {
  const model = conversation(), d = derive(REQUEST);
  const marker = userMsg('Client context:\n{"eveWebModel":"anthropic/claude-sonnet-5","webThreadId":"t-1","clientTime":"Nov 3, 2026, 1:16 p.m. PST"}');
  // Exactly the prompt shape the real web UI sends on the second owner turn.
  const proposed = textOf(await model.doGenerate(opts([marker, userMsg(REQUEST), marker])));
  expect(proposed).toContain(`[plan ${d.planSha256}]`);
  const started = await model.doGenerate(opts([{ role: "system", content: "s" }, userMsg(REQUEST), assistantMsg(proposed), marker, userMsg(`confirm ${d.planSha256.slice(0, 12)}`), marker]));
  expect(started.content).toEqual([expect.objectContaining({ type: "tool-call", input: JSON.stringify({ request: d.request, planSha256: d.planSha256 }) })]);
  // Only a well-formed marker is metadata: a malformed one, or a marker mixed with owner text, still breaks adjacency.
  for (const between of [userMsg("Client context:\nnot json"), { role: "user", content: [marker.content[0], { type: "text", text: "and also" }] }]) {
    const r = await model.doGenerate(opts([userMsg(REQUEST), assistantMsg(proposed), between, userMsg(`confirm ${d.planSha256.slice(0, 12)}`)]));
    expect(textOf(r)).toMatch(/does not match/);
  }
  // A marker is never proposed as a request.
  expect(textOf(await model.doGenerate(opts([marker])))).not.toContain("[plan ");
});

it("the conversation needs exactly one of approvedRequest and ownerRequest", () => {
  const revalidate = async () => true;
  expect(() => qualificationConversation({ ownerId: OWNER, revalidate } as never)).toThrow(/QDEV_CONVERSATION_CONFIGURATION/);
  expect(() => qualificationConversation({ ownerId: OWNER, revalidate, approvedRequest: "x", ownerRequest: { derive: () => null } })).toThrow(/QDEV_CONVERSATION_CONFIGURATION/);
});

// ---- Root ----
it("the root runs an owner-request installation only for a confirmed request whose plan digest it re-derives", async () => {
  const d = derive(REQUEST), deriveConfig = vi.fn(async (request: string, expected: string) => ({ planSha256: derive(request).planSha256, config: null }));
  const host = { enabled: () => true, config: async (ownerId: string) => ({ ownerId, ownerRequest: { derive: deriveConfig } }) };
  const root = new QualificationRoot(host as never), owner = { ownerId: OWNER, kind: "human" };
  const code = (p: Promise<unknown>, c: string) => expect(p).rejects.toSatisfy((e: unknown) => e instanceof QualificationRootRefused && e.code === c);
  await code(root.run(owner), "QDEV_ROOT_REQUEST_REQUIRED");
  await code(root.run(owner, {}), "QDEV_ROOT_REQUEST_REQUIRED");
  await code(root.run(owner, { request: REQUEST }), "QDEV_ROOT_REQUEST_INVALID");
  await code(root.run(owner, { request: REQUEST, planSha256: d.planSha256, extra: 1 }), "QDEV_ROOT_REQUEST_INVALID");
  await code(root.run(owner, { request: REQUEST, planSha256: derive(REQUEST + " v2").planSha256 }), "QDEV_ROOT_REQUEST_MISMATCH");
  await code(root.run({ ownerId: OWNER, kind: "human", guest: true }, { request: REQUEST, planSha256: d.planSha256 }), "QDEV_ROOT_PRINCIPAL");
  const frozen = new QualificationRoot({ enabled: () => true, config: async (ownerId: string) => ({ ownerId }) } as never);
  await code(frozen.run(owner, { request: REQUEST, planSha256: d.planSha256 }), "QDEV_ROOT_REQUEST_UNEXPECTED");
  expect(deriveConfig).toHaveBeenCalledTimes(1);
  expect(deriveConfig.mock.calls[0][1]).toBe(derive(REQUEST + " v2").planSha256);
  // The confirmed digest with no buildable configuration is UNCONFIGURED, never run.
  await code(root.run(owner, { request: REQUEST, planSha256: d.planSha256 }), "QDEV_ROOT_UNCONFIGURED");
  expect(digest(d.plan)).toBe(d.planSha256);
});

it("the committed owner-local bundle template parses once its placeholders are filled, and carries no secret value", async () => {
  const { readFileSync } = await import("node:fs");
  const { ownerLocalBundleSchema } = await import("./host-source.ts");
  const raw = readFileSync(new URL("../../scripts/private-beta/owner-local.host-bundle.template.json", import.meta.url), "utf8");
  expect(raw).not.toMatch(/BEGIN [A-Z ]*PRIVATE KEY|postgres:\/\/|Bearer /);
  const t = JSON.parse(raw);
  const filled = { ...t, ownerId: OWNER, notAfter: "2099-01-01T00:00:00.000Z", assembly: undefined,
    template: { ...t.template, installation: { ...installation } },
    relay: { origin: "https://relay.example.test", grant: { ...t.relay.grant, connectionId: "c", repository: installation.repository, baseCommit: installation.inputCommit, outputBranch: installation.outputBranch } } };
  delete filled.assembly;
  const parsed = ownerLocalBundleSchema.parse(filled);
  expect(parsed.template.plan.stages).toHaveLength(4);
  expect(ownerLocalBundleSchema.safeParse({ ...filled, testers: [] }).success).toBe(false);
  expect(ownerLocalBundleSchema.safeParse({ ...filled, installation: "tester" }).success).toBe(false);
});

it("the serving launcher serves an owner-local bundle only for one named confirmed request, as exactly that request's derivation", async () => {
  const { readFileSync } = await import("node:fs");
  const { servingBundleFrom } = await import("./static-serving.ts");
  const t = JSON.parse(readFileSync(new URL("../../scripts/private-beta/owner-local.host-bundle.template.json", import.meta.url), "utf8"));
  const filled = { ...t, ownerId: OWNER, notAfter: "2099-01-01T00:00:00.000Z", template: { ...t.template, installation: { ...installation } },
    relay: { origin: "https://relay.example.test", grant: { ...t.relay.grant, connectionId: "c", repository: installation.repository, baseCommit: installation.inputCommit, outputBranch: installation.outputBranch } } };
  delete filled.assembly;
  const raw = JSON.stringify(filled);
  expect(servingBundleFrom(raw, undefined)).toBeNull();                 // no confirmed request named: nothing to serve
  expect(servingBundleFrom("{not json", REQUEST)).toBeNull();
  expect(servingBundleFrom(JSON.stringify({ ...filled, testers: [] }), REQUEST)).toBeNull();
  const served = servingBundleFrom(raw, REQUEST)!, d = derive(REQUEST);
  expect(served.version).toBe(1);
  expect(journeyBinding(served.project)).toEqual(journeyBinding(d.project));
  expect(served.conversation.approvedRequest).toBe(d.request);
});

it("a hosted installation presents the verdict with the hosted private-beta verifier label and its private preview link", async () => {
  const model = conversation(true), d = derive(REQUEST);
  const proposed = textOf(await model.doGenerate(opts([userMsg(REQUEST)])));
  expect(proposed).toContain("hosted installation");
  const history = [userMsg(REQUEST), assistantMsg(proposed), userMsg(`confirm ${d.planSha256.slice(0, 12)}`)];
  const started = await model.doGenerate(opts(history));
  const call = { role: "assistant", content: [started.content[0]] };
  const value = { status: "COMPLETED_UNCLAIMED", readiness: "NOT_CLAIMED", authority: "NONE", stages: [1, 2, 3, 4].map(stage => ({ stage })),
    verdictSha256: h("a"), deliverySha256: h("b"), assurance: "PRIVATE_BETA_LOCAL" };
  const done = textOf(await model.doGenerate(opts([...history, call, { role: "tool", content: [{ type: "tool-result", toolCallId: (started.content[0] as any).toolCallId,
    toolName: "qualification_journey", output: { type: "json", value } }] }])));
  expect(done).toContain(`Private-beta verifier (automated checks on the owner's machine, not independent custody): ${h("a")}.`);
  expect(done).not.toContain("on this machine");
});

it("production wiring (review P2): the host source labels a hosted deployment from its own environment, never from a caller flag", async () => {
  const { readFileSync } = await import("node:fs");
  const { createRuntimeHostSource } = await import("./host-source.ts");
  const t = JSON.parse(readFileSync(new URL("../../scripts/private-beta/owner-local.host-bundle.template.json", import.meta.url), "utf8"));
  const filled = { ...t, ownerId: OWNER, notAfter: "2099-01-01T00:00:00.000Z", template: { ...t.template, installation: { ...installation } },
    relay: { origin: "https://relay.example.test", grant: { ...t.relay.grant, connectionId: "c", repository: installation.repository, baseCommit: installation.inputCommit, outputBranch: installation.outputBranch } } };
  delete filled.assembly;
  const c = filled.credentials as Record<string, string>, raw = JSON.stringify(filled);
  const env = { MYEVE_QDEV_ENABLED: "true", MYEVE_QDEV_HOST_BUNDLE: raw, [c.accounting]: "a".repeat(64), [c.relay]: "relay-credential-synthetic",
    [c.accountingDatabaseUrl]: "postgres://127.0.0.1/accounting", [c.journalDatabaseUrl]: "postgres://127.0.0.1/journal" };
  for (const [extra, expected, absent] of [[{}, "owner-local installation", "hosted installation"],
    [{ MYEVE_HOSTED_PROFILE: "{}" }, "hosted installation", "owner-local installation"]] as const) {
    const source = createRuntimeHostSource({ env: { ...env, ...extra } as unknown as NodeJS.ProcessEnv, database: () => ({ query: async () => [] }) as never });
    const material = await source.material(OWNER);
    const proposed = textOf(await material!.conversation.model({ sessionId: "s", stepKey: "s:0" }).doGenerate(opts([userMsg(REQUEST)])));
    expect(proposed).toContain(expected);
    expect(proposed).not.toContain(absent);
  }
});

it("a refused per-request build surfaces its owner-safe code through the root (never a bare UNCONFIGURED), and is not cached", async () => {
  const { readFileSync } = await import("node:fs");
  const { createRuntimeHostSource, derivedRequestBundle, ownerLocalBundleSchema } = await import("./host-source.ts");
  const { assembleQualificationHost } = await import("./host-bootstrap.ts");
  const t = JSON.parse(readFileSync(new URL("../../scripts/private-beta/owner-local.host-bundle.template.json", import.meta.url), "utf8"));
  const filled = { ...t, ownerId: OWNER, notAfter: "2099-01-01T00:00:00.000Z", template: { ...t.template, installation: { ...installation } },
    relay: { origin: "https://relay.example.test", grant: { ...t.relay.grant, connectionId: "c", repository: installation.repository, baseCommit: installation.inputCommit, outputBranch: installation.outputBranch } } };
  delete filled.assembly;
  const c = filled.credentials as Record<string, string>;
  const env = { MYEVE_QDEV_ENABLED: "true", MYEVE_QDEV_HOST_BUNDLE: JSON.stringify(filled), [c.accounting]: "a".repeat(64), [c.relay]: "relay-credential-synthetic",
    [c.accountingDatabaseUrl]: "postgres://127.0.0.1/accounting", [c.journalDatabaseUrl]: "postgres://127.0.0.1/journal" };
  const ports = vi.fn(async () => { throw Object.assign(new Error("x"), { code: "HOSTED_CONFIRMATION_PROPOSE:[Request ID: 1] Server Error" }); });
  const host = assembleQualificationHost(createRuntimeHostSource({ env: env as unknown as NodeJS.ProcessEnv, database: () => ({ query: async () => [] }) as never, ports }));
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const d = derivedRequestBundle(ownerLocalBundleSchema.parse(filled), REQUEST), run = () => new QualificationRoot(host).run({ ownerId: OWNER, kind: "human" }, { request: REQUEST, planSha256: d.planSha256 }).catch(e => e);
  for (const attempt of [1, 2]) {
    const refused = await run();
    expect([refused.code, refused.message], String(attempt)).toEqual(["QDEV_ROOT_UNCONFIGURED", "QDEV_ROOT_UNCONFIGURED:HOSTED_CONFIRMATION_PROPOSE"]);
  }
  expect(ports).toHaveBeenCalledTimes(2);
  error.mockRestore();
});

it("owner-opened cohorts: a hosted confirmation opens exactly its own cohort before the status gate, only when the installation enables it", async () => {
  const { readFileSync } = await import("node:fs");
  const { createRuntimeHostSource, derivedRequestBundle, ownerLocalBundleSchema } = await import("./host-source.ts");
  const { assembleQualificationHost } = await import("./host-bootstrap.ts");
  const t = JSON.parse(readFileSync(new URL("../../scripts/private-beta/owner-local.host-bundle.template.json", import.meta.url), "utf8"));
  const filled = { ...t, ownerId: OWNER, notAfter: "2099-01-01T00:00:00.000Z", template: { ...t.template, installation: { ...installation } },
    relay: { origin: "https://relay.example.test", grant: { ...t.relay.grant, connectionId: "c", repository: installation.repository, baseCommit: installation.inputCommit, outputBranch: installation.outputBranch } } };
  delete filled.assembly;
  const c = filled.credentials as Record<string, string>;
  const env = { MYEVE_QDEV_ENABLED: "true", MYEVE_HOSTED_PROFILE: "{}", MYEVE_QDEV_HOST_BUNDLE: JSON.stringify(filled), [c.accounting]: "a".repeat(64), [c.relay]: "relay-credential-synthetic",
    [c.accountingDatabaseUrl]: "postgres://127.0.0.1/accounting", [c.journalDatabaseUrl]: "postgres://127.0.0.1/journal" };
  const d = derivedRequestBundle(ownerLocalBundleSchema.parse(filled), REQUEST), cohortId = d.bundle.policy.cohortId;
  const status = { version: 1, checkedAt: "2026-12-04T00:00:00Z", slot: "Q1", state: "active", ownWorks: 0, ownReservedMicrousd: 0, paidWorksAllowed: 4, expiresAt: "2099-01-01T00:00:00Z",
    limits: { journeyMicrousd: 5_200_000, perWorkMicrousd: 1_300_000, maxWorks: 4, concurrency: 1 } };
  for (const [flag, openReply, expected] of [
    ["true", { cohortId, opened: true }, ["qdev_owner_open", "qdev_cohort_call"]],
    [undefined, null, ["qdev_cohort_call"]],
    ["true", "QDEV_OWNER_BUSY", ["qdev_owner_open"]],
  ] as const) {
    const seen: Array<{ fn: string; payload: Record<string, unknown> }> = [];
    const database = () => ({ query: async (sql: string, params: unknown[]) => {
      const fn = /SELECT (qdev_\w+)\(/.exec(sql)![1]!, payload = JSON.parse(String(params[0]));
      seen.push({ fn, payload });
      if (fn === "qdev_owner_open" && typeof openReply === "string") throw Error(openReply);
      return [{ receipt: fn === "qdev_owner_open" ? openReply : status }];
    } }) as never;
    const ports = vi.fn(async () => null);
    const host = assembleQualificationHost(createRuntimeHostSource({ env: { ...env, ...(flag ? { MYEVE_QDEV_OWNER_COHORTS: flag } : {}) } as unknown as NodeJS.ProcessEnv, database, ports }));
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const refused = await new QualificationRoot(host).run({ ownerId: OWNER, kind: "human" }, { request: REQUEST, planSha256: d.planSha256 }).catch(e => e);
    error.mockRestore();
    expect(seen.map(s => s.fn), String(flag)).toEqual(expected);
    if (flag) expect(seen[0]!.payload).toMatchObject({ cohortId, journeyCeilingMicrousd: deriveOwnerJourney({ ownerId: OWNER, template: filled.template, request: REQUEST }).plan.stages.reduce((n, s) => n + s.workCeilingMicrousd, 0), maxWorks: 4,
      projectSha256: journeyBinding(d.bundle.project).projectSha256, sourceSha256: journeyBinding(d.bundle.project).sourceSha256 });
    if (typeof openReply === "string") expect(String(refused.message)).toContain("QDEV_OWNER_BUSY");
    else expect(ports).toHaveBeenCalledTimes(1);
  }
});
