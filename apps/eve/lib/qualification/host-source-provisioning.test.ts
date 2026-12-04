import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import type { OwnerRequestRootConfig } from "./root.ts";
import { cohortAccountingUrls, createRuntimeHostSource, derivedRequestBundle, ownerLocalBundleSchema } from "./host-source.ts";

const OWNER = "3f0c8f7e-6a0e-4c1e-9a55-0d4b3a2f1e10";
const installation = { profile: "myeve.private-beta.owner/v1", environment: "myeve-pb-owner-local", repository: "jaydubya818/sofie-dashboards",
  inputCommit: "1".repeat(40), inputTree: "2".repeat(40), outputBranch: "sofie/owner-requests", operatingProfileSha256: "3".repeat(64), factoryVersionSha256: "4".repeat(64),
  sources: { myeve: "5".repeat(40), factory: "6".repeat(40), relay: "7".repeat(40), missioncontrol: "8".repeat(40) } };
const REQUEST = "Build me a small dashboard app that shows three KPI tiles with sample numbers.";
const COHORT = "0f1e2d3c-4b5a-4968-8776-655443322110";

function fixture(accountingUrl: string) {
  const t = JSON.parse(readFileSync(new URL("../../scripts/private-beta/owner-local.host-bundle.template.json", import.meta.url), "utf8"));
  const filled = { ...t, ownerId: OWNER, notAfter: "2099-01-01T00:00:00.000Z", template: { ...t.template, installation },
    relay: { origin: "https://relay.example.test", grant: { ...t.relay.grant, connectionId: "c", repository: installation.repository, baseCommit: installation.inputCommit, outputBranch: installation.outputBranch } } };
  delete filled.assembly;
  const c = filled.credentials as Record<string, string>;
  const env = { MYEVE_QDEV_ENABLED: "true", MYEVE_HOSTED_PROFILE: "{}", MYEVE_QDEV_HOST_BUNDLE: JSON.stringify(filled), [c.accounting]: "a".repeat(64),
    [c.relay]: "relay-credential-synthetic", [c.accountingDatabaseUrl]: accountingUrl, [c.journalDatabaseUrl]: "postgres://127.0.0.1/journal" };
  const d = derivedRequestBundle(ownerLocalBundleSchema.parse(filled), REQUEST);
  return { env: env as unknown as NodeJS.ProcessEnv, d };
}
const status = (state: string) => [{ receipt: { version: 1, checkedAt: "t", slot: "Q1", state, ownWorks: 0, ownReservedMicrousd: 0, paidWorksAllowed: 4,
  expiresAt: "2099-01-01T00:00:00Z", limits: { journeyMicrousd: 5_200_000, perWorkMicrousd: 1_300_000, maxWorks: 4, concurrency: 1 } } }];

/** A synthetic server: the cohort database exists only after the inbox row is seen and `readyAfter` status polls have passed. */
function server(options: { readyAfter?: number; initial?: string } = {}) {
  const urls: string[] = [], inbox: unknown[][] = []; let polls = 0;
  const database = (url: string) => { urls.push(url); return { query: async (sql: string, params?: unknown[]) => {
    if (sql.startsWith("INSERT INTO provision_requests")) { inbox.push(params!); return []; }
    if (sql.includes("qdev_cohort_call")) {
      if (options.initial) return status(options.initial);
      if (!inbox.length || ++polls <= (options.readyAfter ?? 0)) throw Error(`database "x" does not exist`);
      return status("active");
    }
    return [];
  } } as never; };
  return { database, urls, inbox };
}
const confirm = async (env: NodeJS.ProcessEnv, d: { planSha256: string }, s: ReturnType<typeof server>, waitMs = 10_000) => {
  let clock = 0;
  const ports = vi.fn(async () => null);
  const source = createRuntimeHostSource({ env, database: s.database, ports, now: () => clock,
    provisioning: { waitMs, pollMs: 1_000, sleep: async ms => { clock += ms; } } });
  const material = await source.material(OWNER);
  return { result: await (material as unknown as OwnerRequestRootConfig).ownerRequest.derive(REQUEST, d.planSha256), ports };
};

it("a cohort template names one ledger database per request and the operator inbox; a plain URL is the single ledger", () => {
  const t = cohortAccountingUrls("postgres://rt:pw@db.example.test:5432/qdev_accounting_jay__cohort?sslmode=require", COHORT);
  expect(t).toEqual({ accounting: "postgres://rt:pw@db.example.test:5432/qdev_accounting_jay_c0f1e2d3c4b5a49688776655443322110?sslmode=require",
    inbox: "postgres://rt:pw@db.example.test:5432/qdev_accounting_jay__inbox?sslmode=require" });
  expect(cohortAccountingUrls("postgres://rt:pw@db.example.test/qdev_accounting_jay_m", COHORT)).toEqual({ accounting: "postgres://rt:pw@db.example.test/qdev_accounting_jay_m", inbox: null });
  expect(() => cohortAccountingUrls(`postgres://h/${"x".repeat(30)}__cohort`, COHORT)).toThrow("QDEV_ACCOUNTING_TEMPLATE");
});

it("a confirmed request asks the inbox once for its exact cohort and proceeds as soon as the Mac activates it (no redeploy, no env change)", async () => {
  const { env, d } = fixture("postgres://rt:pw@db.example.test/qdev_accounting_jay__cohort"), s = server({ readyAfter: 2 });
  const { ports } = await confirm(env, d, s);
  const cohortHex = d.bundle.policy.cohortId.replace(/-/g, "");
  expect(s.inbox).toEqual([[d.bundle.policy.cohortId, OWNER, d.planSha256, d.request]]);
  expect(s.urls).toContain(`postgres://rt:pw@db.example.test/qdev_accounting_jay_c${cohortHex}`);
  expect(ports).toHaveBeenCalledTimes(1);                                  // the launcher runs only after the cohort is active
});

it("an unprovisioned cohort times out with an owner-safe code and builds nothing; a paused cohort is never re-provisioned", async () => {
  const { env, d } = fixture("postgres://rt:pw@db.example.test/qdev_accounting_jay__cohort");
  const late = await confirm(env, d, server({ readyAfter: 1_000 }), 5_000);
  expect(late.result).toMatchObject({ config: null, refusal: "QDEV_ACCOUNTING_PROVISION_TIMEOUT" });
  expect(late.ports).not.toHaveBeenCalled();
  const paused = server({ initial: "paused" }), p = await confirm(env, d, paused);
  expect(p.result).toMatchObject({ config: null, refusal: "QDEV_ACCOUNTING_INACTIVE" });
  expect(paused.inbox).toEqual([]);
});

it("a single-ledger installation keeps the existing check: no inbox, inactive is refused", async () => {
  const { env, d } = fixture("postgres://rt:pw@db.example.test/qdev_accounting_jay_m"), s = server({ initial: "inactive" });
  const { result } = await confirm(env, d, s);
  expect(result).toMatchObject({ config: null, refusal: "QDEV_ACCOUNTING_INACTIVE" });
  expect(s.inbox).toEqual([]);
});
