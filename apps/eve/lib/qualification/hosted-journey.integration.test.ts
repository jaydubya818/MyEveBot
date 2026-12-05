/**
 * HOSTED PRIVATE BETA, END TO END, OVER A LOCAL FAKE MAILBOX POLLER (synthetic; labelled).
 *  - REAL: PostgreSQL mailbox/build/preview tables (0110), hosted mailbox transport + routes, HostedMacMyAppsPort, HttpVerifierPort over the
 *    mailbox (target verifier), the Mac worker (build upload, loopback verifier staging, preview upload), the in-process verifier service
 *    (createVerifierHandler + ArtifactStagingStore, Ed25519 signer, PRIVATE_BETA_LOCAL), the delivery observer and acceptDelivery.
 *  - FAKE / FIXTURE: the poller loop (implements contract v1 lease -> forward -> respond in-process), MyFactory (a connect-protocol health
 *    fixture, not MyFactory), the static build output (synthetic dist files; the Mac's Docker export is not run), Vercel Blob (in-memory),
 *    the evaluator (always PASS, zero usage), the expected build binding (synthetic; production derives it from the retained V4 admission).
 * No network, no provider, no spend.
 */
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { canonical as myappsCanonical } from "../../../../packages/myapps/src/contracts.ts";
import { StaticArtifactCandidate } from "../../../../packages/myapps/src/static-artifact.ts";
import { digest } from "../engineering/contract.ts";
import { leaseMailboxRequest, mailboxFetch, pollerCredentialSha256, respondMailboxRequest, sha256Hex, type MailboxDb } from "../engineering/factory-mailbox.ts";
import { LiveFactoryAdapter } from "../engineering/factory-live-adapter.ts";
import { createWebSessionToken, WEB_SESSION_COOKIE } from "../web-auth.ts";
import { ArtifactStagingStore } from "./artifact-staging.ts";
import { acceptDelivery } from "./delivery.ts";
import { HostedMacMyAppsPort, readMacBuild } from "./hosted-mac-build.ts";
import { macWorker } from "./hosted-mac-worker.ts";
import { memoryMacJobClaims } from "./hosted-mac-job.ts";
import { stage3ResultFixture } from "./hosted-mac-job-test-fixture.ts";
import { listHostedPreviewResults } from "./hosted-preview.ts";
import { HOSTED_ASSURANCE_LABEL, HOSTED_PROFILE, hostedProfileSchema } from "./hosted-profile.ts";
import { attestStaticBuild } from "./static-build-export.ts";
import { verifyVerdict } from "./verdict.ts";
import { buildVerifierHandoff } from "./verifier-handoff.ts";
import { HttpVerifierPort } from "./verifier-port.ts";
import { createVerifierHandler, ed25519Signer, memoryVerifierStore } from "./verifier-service.ts";

const query = vi.hoisted(() => vi.fn());
vi.mock("../../agent/lib/receipts-db.ts", () => ({ db: () => ({ query }) }));
const blobs = vi.hoisted(() => new Map<string, Uint8Array>());
vi.mock("@vercel/blob", () => ({
  put: async (key: string, bytes: Uint8Array, o: { access: string }) => { if (o.access !== "private") throw new Error("public"); blobs.set(key, Buffer.from(bytes)); return {}; },
  get: async (key: string, o: { access: string }) => { if (o.access !== "private") throw new Error("public"); const b = blobs.get(key); return b ? { statusCode: 200, stream: new Blob([new Uint8Array(b)]).stream() } : null; },
}));

const h = (c: string) => c.repeat(64), sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");
const pem = (k: { publicKey: { export(o: object): string | Buffer } }) => String(k.publicKey.export({ type: "spki", format: "pem" }));
const verifierKey = generateKeyPairSync("ed25519"), issuerKey = generateKeyPairSync("ed25519"), producerKey = generateKeyPairSync("ed25519");
const POLLER = "m".repeat(43), VERIFIER_CREDENTIAL = "verifier-credential-synthetic-0001";
const FACTORY_ORIGIN = "http://127.0.0.1:8792", VERIFIER_ORIGIN = "http://127.0.0.1:8795", HOSTED = "https://sofie.example.com";
const sourceDigest = h("1"), configurationDigest = h("2"), factoryVersion = sha(myappsCanonical({ sourceDigest, configurationDigest }));
const project = { projectSha256: h("5"), sourceSha256: h("6"), protectedSpecificationSha256: h("7"), environment: "myeve-hosted-owner" };
// The stage-3 Factory Result (signed with a throwaway Factory result key the Mac pins) and the expected build binding derived from it.
const stage3 = stage3ResultFixture({issuedAt:new Date(Date.now()-2000).toISOString()});
const candidate = stage3.candidate;
const profileJson = {
  profile: HOSTED_PROFILE, role: "OWNER", ownerId: "jay", installationId: "prj_hosted_owner",
  relayOrigin: "https://relay.example.com", missionControlOrigin: "https://mc.example.com", servedOrigin: HOSTED,
  build: { appId: "myeve-dashboard", lockSha256: h("a"), buildProfileDigest: h("b"), issuer: { keyId: "build-1", purpose: "STATIC_BUILD_PROVENANCE_V1", ownerId: "jay",
    factoryId: "myfactory-local-v4", factoryVersion: stage3.binding.factoryVersion, buildProfileDigest: h("b"), publicKeyPem: pem(issuerKey),
    spkiSha256: sha(issuerKey.publicKey.export({ type: "spki", format: "der" })), notBefore: "2026-01-01T00:00:00.000Z", notAfter: "2099-01-01T00:00:00.000Z", revoked: false } },
  factory: { transport: "MAILBOX", factoryOrigin: FACTORY_ORIGIN, verifierOrigin: VERIFIER_ORIGIN, relayOrigin: "http://127.0.0.1:8797", ownerScope: "myeve.hosted:prj_hosted_owner:jay", spend: "METERED", qualificationMode: "LIVE" },
  verifier: { assurance: "PRIVATE_BETA_LOCAL", label: HOSTED_ASSURANCE_LABEL,
    keys: [{ keyId: "verifier-1", publicKeyPem: pem(verifierKey), activeFrom: "2026-01-01T00:00:00Z", notAfter: "2099-01-01T00:00:00Z" }], producerKeyIds: ["producer-1"], producerPublicKeysPem: [pem(producerKey)] },
  limits: { perWorkMicrousd: 1_300_000, maxWorksPerPerson: 4, automaticIncrease: false },
};
const profile = hostedProfileSchema.parse(profileJson);
// Factory finished inside its window; packaging is deliberately performed AFTER that execution deadline.
const binding = { ...stage3.binding, workId: "33333333-3333-4333-8333-333333333333", deadline:new Date(Date.parse(stage3.manifest.issuedAt)+1000).toISOString() };
const files: Record<string, Buffer> = { "dist/index.html": Buffer.from('<!doctype html><html><body><script type="module" src="/assets/app.js"></script></body></html>'), "dist/assets/app.js": Buffer.from("document.body.textContent='small dashboard'") };
const inventory = { schema: "myeve.dashboard.build-inventory/v1", scope: "BROWSER_BUILD_ONLY", sourceCommit: candidate.commit, sourceTree: candidate.tree, lockSha256: h("a"),
  node: "v24.0.0", files: Object.entries(files).map(([path, b]) => ({ path, bytes: b.length, sha256: sha(b) })), independentVerification: "NOT_ESTABLISHED", signedResult: false, releaseQualified: false };

const connection = process.env.MAILBOX_TEST_DATABASE_URL;
describe.skipIf(!connection)("hosted private beta end to end over a local fake mailbox poller (synthetic)", () => {
  let pool: pg.Pool, stagingRoot: string, stop = false, poller: Promise<void>;
  const db: MailboxDb = { query: async (sql, params) => (await pool.query(sql, params as unknown[])).rows };
  const forwarded: string[] = [];
  beforeAll(async () => {
    if (new URL(connection!).hostname !== "127.0.0.1") throw new Error("Use a disposable local fixture database.");
    pool = new pg.Pool({ connectionString: connection, options: "-c search_path=hosted_e2e_fixture", max: 8 });
    await pool.query("DROP SCHEMA IF EXISTS hosted_e2e_fixture CASCADE; CREATE SCHEMA hosted_e2e_fixture");
    await pool.query(await readFile(new URL("../../migrations/0110_hosted_factory_mailbox.sql", import.meta.url), "utf8"));
    await pool.query("INSERT INTO factory_mailbox_pollers(installation_id,owner_id,credential_sha256) VALUES($1,$2,$3)", [profile.installationId, profile.ownerId, pollerCredentialSha256(POLLER)]);
    await pool.query("CREATE TABLE engineering_work(id uuid, scope_id text, scope_kind text, title text)");
    await pool.query("INSERT INTO engineering_work(id,scope_id,scope_kind,title) VALUES($1,$2,'personal','Verified dashboard')", [binding.workId, profile.ownerId]);
    query.mockImplementation(async (sql: string, params: unknown[]) => (await pool.query(sql, params)).rows);
    vi.stubEnv("MYEVE_HOSTED_PROFILE", JSON.stringify(profileJson)); vi.stubEnv("MYEVE_OWNER_ID", "jay"); vi.stubEnv("DATABASE_URL", connection!);
    vi.stubEnv("MYEVE_SESSION_SECRET", "synthetic fixture session secret at least 32 chars");
    vi.stubEnv("MYEVE_ACCESS_PASSWORD", "only for the disposable hosted fixture");
    vi.stubEnv("MYEVE_ENGINEERING_MODE", "dogfood");
    stagingRoot = await mkdtemp(join(tmpdir(), "hosted-e2e-staging-"));
  });
  afterAll(async () => {
    stop = true; await poller;
    vi.unstubAllEnvs();
    if (stagingRoot) await rm(stagingRoot, { recursive: true, force: true });
    if (pool) { await pool.query("DROP SCHEMA hosted_e2e_fixture CASCADE"); await pool.end(); }
  });

  it("hosted Sofie -> mailbox -> Mac Factory (metered) and Mac verifier; Mac-side build and preview; hosted records and serves the private preview", async () => {
    // --- Mac side: the REAL verifier service on its own loopback (in process here) and a MyFactory connect-protocol FIXTURE.
    const verifier = createVerifierHandler({ credentialSha256: [sha(VERIFIER_CREDENTIAL)], expected: project, assurance: "PRIVATE_BETA_LOCAL", paid: false,
      evaluator: { run: async () => ({ outcome: "PASS", usedMicrousd: 0 }) }, signer: ed25519Signer("verifier-1", String(verifierKey.privateKey.export({ type: "pkcs8", format: "pem" }))),
      store: memoryVerifierStore(), artifacts: new ArtifactStagingStore({ root: stagingRoot }), evaluationDeadlineMs: 10_000 });
    const factoryFixture = async (request: Request) => new URL(request.url).pathname === "/api/connect/v1/actions"
      ? Response.json({ controls: ["factory.prepare", "factory.dispatch", "factory.observe", "factory.stop"], execution: { mode: "LIVE", spendEnforced: true } })
      : new Response(null, { status: 404 });
    // --- FAKE poller (contract v1): lease once, forward unchanged to the target's ONE pinned loopback origin, post the reply.
    const binding_ = { installationId: profile.installationId, ownerId: profile.ownerId };
    poller = (async () => {
      while (!stop) {
        const envelope = await leaseMailboxRequest(db, binding_, { waitMs: 200, pollMs: 10 });
        if (!envelope) continue;
        forwarded.push(`${envelope.target} ${envelope.method} ${envelope.path}`);
        const origin = envelope.target === "factory" ? FACTORY_ORIGIN : VERIFIER_ORIGIN, handler = envelope.target === "factory" ? factoryFixture : verifier;
        const body = Buffer.from(envelope.body, "base64");
        const response = await handler(new Request(origin + envelope.path, { method: envelope.method, headers: envelope.headers, ...(body.length ? { body } : {}) }));
        const out = Buffer.from(await response.arrayBuffer()), headers: Record<string, string> = {};
        response.headers.forEach((v, k) => { headers[k] = v; });
        await respondMailboxRequest(db, binding_, { id: envelope.id, leaseId: envelope.leaseId, requestBodySha256: envelope.bodySha256, status: response.status,
          headers, body: out.toString("base64"), bodySha256: sha256Hex(out), bodyEncoding: "base64" });
      }
    })();

    // 1. Hosted -> mailbox -> Factory: the metered LIVE route answers the existing health check.
    const h1 = (c: string) => c.repeat(64);
    const factoryConnection = { origin: FACTORY_ORIGIN, token: h1("a"), factoryId: "myfactory-local-v4", sourceDigest, configurationDigest, factoryVersion: digest({ sourceDigest, configurationDigest }),
      repositoryPath: "/Users/owner/repo", keys: [{ factoryId: "myfactory-local-v4", keyId: "k", publicKey: "pem", activeFrom: "2026-01-01T00:00:00Z", notAfter: "2099-01-01T00:00:00Z" }],
      spendContract: { version: "WORK_LEDGER_V2", sourceDigest },
      qualification: { scopeId: profile.factory.ownerScope, profileHash: h1("3"), evidenceRef: "ev", qualifiedAt: "2026-01-01T00:00:00Z", expiresAt: "2099-01-01T00:00:00Z", mode: "LIVE", spendEnforced: true } } as never;
    expect(await new LiveFactoryAdapter(factoryConnection, mailboxFetch(db, binding_, "factory", FACTORY_ORIGIN, { pollMs: 10 })).healthy()).toBe(true);

    // 2. Keep the original confirmation waiting while the Mac job is still pending.
    const port = new HostedMacMyAppsPort({ db, profile, blob: { put: async (k, b) => { blobs.set(k, Buffer.from(b)); }, get: async k => blobs.get(k) ?? null },
      retained: async () => { throw new Error("unused: synthetic binding"); }, bindingFor: async () => binding, project, stageResult: async () => stage3.signed, pollIntervalMs: 10 });
    const retaining = port.retainBuild(candidate).catch(error => ({ error: error.code }));
    await vi.waitFor(async () => expect(await readMacBuild(db, profile, candidate)).toMatchObject({ state: "REQUESTED" }));

    // 3. Mac worker: build (synthetic output, real claim signed with the Mac-only issuer key), stage to the local verifier, upload to hosted routes.
    const routes = await hostedRoutes();
    const claims = memoryMacJobClaims();
    const worker = macWorker({
      trust: { installationId: profile.installationId, ownerId: profile.ownerId, resultKeys: [stage3.resultKey], lockSha256: h("a"), buildProfileDigest: h("b") }, claims,
      hosted: { origin: HOSTED, credential: POLLER, fetch: routes }, verifier: { origin: VERIFIER_ORIGIN, credential: VERIFIER_CREDENTIAL, fetch: (async (input, init) => verifier(new Request(String(input), init))) as typeof fetch },
      build: async request => {
        const pins = { sourceCommit: request.candidate.commit, sourceTree: request.candidate.tree, lockSha256: h("a") };
        const load = async (path: string) => files[path];
        const artifact = await StaticArtifactCandidate.retain(inventory, pins, load);
        const claim = await attestStaticBuild({ binding: request.binding, artifact, keyId: "build-1", builtAt: new Date().toISOString(), sign: m => sign(null, Buffer.from(m), issuerKey.privateKey) });
        return { inventory, lockSha256: h("a"), claim, load };
      } });
    expect(await worker.once()).toEqual([{ candidate: `${candidate.commit}.${candidate.tree}`, step: "BUILT_AND_STAGED" }]);
    const retained = await retaining;
    expect(retained).toMatchObject({ buildArtifactSha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
    const { buildArtifactSha256 } = retained as { buildArtifactSha256: string };
    expect(buildArtifactSha256).toMatch(/^[a-f0-9]{64}$/);

    // 4. Hosted -> mailbox -> Mac verifier: handoff + evaluation + verdict (only digest-only calls cross the mailbox; bytes stayed on the Mac).
    const verifierPort = new HttpVerifierPort({ enabled: true, origin: VERIFIER_ORIGIN, credential: () => VERIFIER_CREDENTIAL, fetch: mailboxFetch(db, binding_, "verifier", VERIFIER_ORIGIN, { pollMs: 10 }) });
    const full = { ...candidate, buildArtifactSha256 };
    const handoff = buildVerifierHandoff({ project: { protectedSpecificationSha256: project.protectedSpecificationSha256 } as never, binding: project, candidate: full });
    expect(await verifierPort.submit(handoff, 100_000)).toMatchObject({ known: true });
    const verdict = verifyVerdict({ signed: await verifierPort.fetchVerdict(full), verifierKeys: profile.verifier.keys, producerKeyIds: ["producer-1"],
      producerPublicKeysPem: [pem(producerKey), pem(issuerKey)], expected: { assurance: "PRIVATE_BETA_LOCAL", projectSha256: project.projectSha256, sourceSha256: project.sourceSha256, protectedSpecificationSha256: project.protectedSpecificationSha256, candidateCommit: candidate.commit, candidateTree: candidate.tree, buildArtifactSha256 } });
    expect(verdict.outcome).toBe("PASS");
    expect(forwarded.filter(f => f.startsWith("verifier")).map(f => f.split(" ")[2])).toEqual(["/qdev/v1/handoff", "/qdev/v1/evaluate", "/qdev/v1/verdict"]);

    // 5. Mac worker: PASS -> private preview upload (bytes already in the private store). 6. Hosted observes the served private preview.
    expect(await listHostedPreviewResults(db, profile)).toEqual([]);
    const observing = port.observe(candidate).catch(error => ({ error: error.code }));
    expect(await worker.once()).toEqual([{ candidate: `${candidate.commit}.${candidate.tree}`, step: "PREVIEW_READY" }]);
    const delivery = acceptDelivery({ observation: await observing, verdict, projectSha256: project.projectSha256, sourceSha256: project.sourceSha256,
      environment: project.environment, baselineCommit: binding.inputCommit });
    expect(delivery.delivery).toMatchObject({ servedBytesSha256: buildArtifactSha256, priorRevision: { kind: "ABSENT" } });
    expect(await listHostedPreviewResults(db, profile)).toEqual([{
      id: buildArtifactSha256, workId: binding.workId, title: "Verified dashboard",
      verifiedAt: expect.any(String), previewPath: `/api/previews/v1/${buildArtifactSha256}`,
    }]);
    expect(await listHostedPreviewResults(db, { ...profile, ownerId: "another-owner" })).toEqual([]);
    expect(await listHostedPreviewResults(db, { ...profile, installationId: "another-installation" })).toEqual([]);
    const [result] = await listHostedPreviewResults(db, profile);
    const { GET: openPreview } = await import("../../app/api/previews/v1/[artifact]/route");
    const { GET: readPreview } = await import("../../app/api/previews/v1/[artifact]/g/[grant]/[[...path]]/route");
    const resultLink = HOSTED + result.previewPath;
    const context = { params: Promise.resolve({ artifact: result.id }) };
    expect((await openPreview(new Request(resultLink), context)).status).toBe(401);
    const redirect = await openPreview(new Request(resultLink, {
      headers: { cookie: `${WEB_SESSION_COOKIE}=${createWebSessionToken()}` },
    }), context);
    expect(redirect.status).toBe(303);
    const location = redirect.headers.get("location")!;
    const grant = location.split("/")[6];
    const html = await readPreview(new Request(HOSTED + location), {
      params: Promise.resolve({ artifact: result.id, grant, path: ["index.html"] }),
    });
    expect(html.status).toBe(200);
    expect(await html.text()).toContain(`/api/previews/v1/${result.id}/g/${grant}/assets/app.js`);
    const script = await readPreview(new Request(`${HOSTED}/api/previews/v1/${result.id}/g/${grant}/assets/app.js`), {
      params: Promise.resolve({ artifact: result.id, grant, path: ["assets", "app.js"] }),
    });
    expect(script.status).toBe(200);
    expect(await script.text()).toBe(files["dist/assets/app.js"].toString());

    const browserFixture = process.env.SOFIE_RESULTS_BROWSER_FIXTURE;
    if (browserFixture) {
      const origin = new URL(browserFixture);
      if (origin.protocol !== "http:" || origin.hostname !== "127.0.0.1" || origin.pathname !== "/") {
        throw new Error("Results browser fixture must be a disposable loopback Sofie server.");
      }
      const { chromium } = await import("@playwright/test");
      const browser = await chromium.launch({ channel: "chrome", headless: true });
      try {
        const browserContext = await browser.newContext({ baseURL: origin.origin });
        const page = await browserContext.newPage();
        const observations: string[] = [];
        browserContext.on("response", response => {
          const url = new URL(response.url());
          if (url.pathname.startsWith("/api/previews/")) observations.push(`${url.origin} ${response.status()} ${url.pathname.endsWith(".js") ? "asset" : "document"}`);
        });
        browserContext.on("requestfailed", request => {
          const url = new URL(request.url());
          if (url.pathname.startsWith("/api/previews/")) observations.push(`${url.origin} ${request.failure()?.errorText}`);
        });
        await page.goto("/login?returnTo=%2Fresults");
        await page.getByLabel("Your access password").fill("isolated-eve-browser-fixture");
        // Results uses the actual Sofie UI and the record the journey just wrote.
        await browserContext.route("**/api/beta/results**", async route => {
          await route.fulfill({ json: { results: [], hostedPreviews: [result] } });
        });
        await browserContext.route("**/api/previews/v1/**", async route => {
          const url = new URL(route.request().url());
          if (url.origin !== origin.origin && url.origin !== HOSTED) return route.abort();
          const [_api, _previews, _v1, artifact, _g, grant, ...path] = url.pathname.split("/").slice(1);
          const requested = new Request(HOSTED + url.pathname, {
            headers: grant ? { origin: route.request().headers()["origin"] ?? "null" } : { cookie: `${WEB_SESSION_COOKIE}=${createWebSessionToken()}` },
          });
          const response = grant
            ? await readPreview(requested, { params: Promise.resolve({ artifact, grant, path }) })
            : await openPreview(requested, { params: Promise.resolve({ artifact }) });
          const headers = Object.fromEntries(response.headers);
          // Serve the grant on its signed fixture origin so the real CSP and
          // opaque-origin module request are exercised in Chromium.
          if (response.status === 303 && headers.location) headers.location = new URL(headers.location, HOSTED).href;
          await route.fulfill({
            status: response.status, headers,
            body: Buffer.from(await response.arrayBuffer()),
          });
        });
        await page.getByRole("button", { name: "Open Ava", exact: true }).click();
        await page.waitForURL(url => url.pathname === "/results");
        await page.getByText("Verified private preview", { exact: true }).waitFor();
        const opened = browserContext.waitForEvent("page");
        await page.getByRole("link", { name: "Open preview", exact: true }).click();
        const preview = await opened;
        try {
          await preview.getByText("small dashboard", { exact: true }).waitFor({ timeout: 10000 });
        } catch (error) {
          throw new Error(`Fixture preview did not render. ${observations.join(", ")}. Browser origin: ${new URL(preview.url()).origin}`, { cause: error });
        }
        expect(new URL(preview.url()).pathname).toMatch(new RegExp(`^/api/previews/v1/${result.id}/g/`));
      } finally {
        await browser.close();
      }
    }
    expect(await worker.once()).toEqual([]);
    expect(forwarded.every(f => !f.includes("/artifact/"))).toBe(true);
  });
});

/** Dispatches the Mac worker's HTTPS calls to the real hosted route handlers (in process). */
async function hostedRoutes(): Promise<typeof fetch> {
  const builds = await import("../../app/api/factory-mailbox/v1/builds/route");
  const buildFile = await import("../../app/api/factory-mailbox/v1/builds/[candidate]/files/[...path]/route");
  const buildDone = await import("../../app/api/factory-mailbox/v1/builds/[candidate]/complete/route");
  const previews = await import("../../app/api/factory-mailbox/v1/previews/route");
  const previewFile = await import("../../app/api/factory-mailbox/v1/previews/[artifact]/files/[...path]/route");
  const previewDone = await import("../../app/api/factory-mailbox/v1/previews/[artifact]/complete/route");
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input)), request = new Request(url, init), p = url.pathname.split("/").filter(Boolean).slice(3);
    const params = <T>(v: T) => ({ params: Promise.resolve(v) });
    if (p[0] === "builds" && p.length === 1) return request.method === "GET" ? builds.GET(request) : builds.POST(request);
    if (p[0] === "builds" && p[2] === "files") return buildFile.PUT(request, params({ candidate: p[1], path: p.slice(3).map(decodeURIComponent) }));
    if (p[0] === "builds" && p[2] === "complete") return buildDone.POST(request, params({ candidate: p[1] }));
    if (p[0] === "previews" && p.length === 1) return previews.POST(request);
    if (p[0] === "previews" && p[2] === "files") return previewFile.PUT(request, params({ artifact: p[1], path: p.slice(3).map(decodeURIComponent) }));
    if (p[0] === "previews" && p[2] === "complete") return previewDone.POST(request, params({ artifact: p[1] }));
    return new Response(null, { status: 404 });
  }) as typeof fetch;
}
