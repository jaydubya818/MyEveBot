import { createHash, createPublicKey } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { z } from "zod";
import type { ExecutionDatabase } from "../execution-types.ts";
import { ARTIFACT_COMMIT_BODY_LIMIT, ARTIFACT_FILE_BODY_LIMIT, ARTIFACT_PATHS, ArtifactStagingStore } from "./artifact-staging.ts";
import { dockerRemoveCleanup, processEvaluator } from "./verifier-runner.ts";
import { createVerifierHandler, ed25519Signer, EvaluatorNotQuiescent, type QuiescentEvaluator } from "./verifier-service.ts";
import { PostgresVerifierStore, VERIFIER_SCHEMA } from "./verifier-store-pg.ts";
import { authenticateRequestBinding, type RequestVerifierPins } from './verifier-request-binding.ts';
import { readRequestVerifierEvidence } from './verifier-request-reader.ts';
import { protectedEvaluatorRegistry } from './protected-evaluator-registry.ts';
import { digest } from '../engineering/contract.ts';
import { ownerEnrollmentSchema } from '../missioncontrol/execution-permit.ts';
import { ownerLocalBundleSchema } from './host-source.ts';
import { hostedProfileSchema } from './hosted-profile.ts';
import { runtimeSchema } from '../engineering/runtime.ts';
import { listenVerifierLoopback } from "./verifier-transport.ts";
import { VERDICT_ASSURANCE } from "./journey-profile.ts";

/**
 * Generic launcher for the independently administered verifier host: the ordinary server glue around the qualified service, runner and durable store.
 *
 *  - DISABLED by default: nothing starts, no database opens and no key is read unless MYEVE_QDEV_VERIFIER_ENABLED=true and a complete profile exists.
 *  - The profile is NON-secret and contains no criteria: the pinned installation digests, SHA-256 digests of the accepted bearer credentials, the NAMES of the
 *    environment variables holding the signer PEM and the verifier-only database URL, and the evaluator command with the SHA-256 of its executable bytes.
 *    The evaluator (criteria, image, anything protected) is the operator's custody; this source only runs it as an owned process group and settles on proven cessation.
 *  - Exact built bytes arrive through the bounded artifact routes into `artifactRoot` BEFORE the handoff (see artifact-staging.ts); a handoff for unstaged bytes is refused.
 *  - The listener is fixed exact IPv4 loopback (see verifier-transport.ts); TLS, domain, tunnel and tester access remain separate protected owner actions.
 *  - The durable store is the verifier's OWN PostgreSQL database. The schema is applied by the operator; the launcher only verifies it (table and immutability
 *    trigger present) and refuses otherwise, so a start never changes a database.
 * Nothing here reserves, charges or grants: the evaluator budget is the charged reserve passed per request by the qdev gate.
 */
const hex = (n: number) => z.string().regex(new RegExp("^[a-f0-9]{" + n + "}$"));
const envName = z.string().regex(/^[A-Z][A-Z0-9_]{2,63}$/);
const absolute = z.string().min(2).max(1024).refine(value => isAbsolute(value) && !value.includes("\0") && !value.split("/").includes(".."), "absolute path without traversal");
const fixedVerifierHostProfileSchema = z.object({
  version: z.literal(1),
  notAfter: z.string().datetime(),
  /**
   * Signed into every verdict. This launcher listens only on loopback, so the default and the private-beta value is PRIVATE_BETA_LOCAL. INDEPENDENT is
   * accepted only together with a named custody administrator other than the installation owner and the digest of their custody attestation.
   */
  assurance: z.enum(VERDICT_ASSURANCE).default("PRIVATE_BETA_LOCAL"),
  independentCustody: z.object({ administratorId: z.string().min(1).max(255), attestationSha256: hex(64) }).strict().optional(),
  listenPort: z.number().int().min(1024).max(65535),
  expected: z.object({ projectSha256: hex(64), sourceSha256: hex(64), protectedSpecificationSha256: hex(64) }).strict(),
  credentialSha256: z.array(hex(64)).min(1).max(4),
  signer: z.object({ keyId: z.string().min(1).max(120), pemEnv: envName }).strict(),
  databaseUrlEnv: envName,
  /** The verifier host's own private directory for staged exact artifact bytes (created 0700 when absent; never served or published). */
  artifactRoot: absolute,
  evaluator: z.object({
    command: absolute, sha256: hex(64), args: z.array(z.string().max(512)).max(32), cwd: absolute.optional(), envNames: z.array(envName).max(16),
    /** Declared, never inferred: an unpaid evaluator must report exactly zero usage. */
    paid: z.boolean(), deadlineMs: z.number().int().min(1).max(600_000), graceMs: z.number().int().min(1).max(60_000).optional(),
    /** Named container removed (docker rm -f) before cessation is claimed. */
    containerName: z.string().regex(/^[a-z0-9][a-z0-9_.-]{5,63}$/).optional(),
  }).strict(),
}).strict().refine(p => (p.assurance === "INDEPENDENT") === (p.independentCustody !== undefined), { message: "INDEPENDENT assurance requires (only) a named independent custody attestation" });
const commandSchema = z.object({ command: absolute, sha256: hex(64), args: z.array(z.string().max(512)).max(32), cwd: absolute.optional(),
  envNames: z.array(envName).max(16), files: z.array(z.object({ path: absolute, sha256: hex(64) }).strict()).max(20).optional() }).strict();
const requestVerifierHostProfileSchema = z.object({ ...fixedVerifierHostProfileSchema.shape,
  version: z.literal(2), expected: z.never().optional(), assurance: z.literal('PRIVATE_BETA_LOCAL'), independentCustody: z.never().optional(),
  requestBinding: z.object({ pinsFile: absolute, pinsSha256: hex(64), databaseUrlEnv: envName, registryFile: absolute, registrySha256: hex(64),
    commands: z.record(z.string(), commandSchema) }).strict(),
}).strict().refine(p => p.evaluator.paid === false && p.requestBinding.databaseUrlEnv !== p.databaseUrlEnv,
  'Request-aware evidence uses protected unpaid evaluators and separate app/verifier database credentials');
export const verifierHostProfileSchema = z.union([fixedVerifierHostProfileSchema, requestVerifierHostProfileSchema]);
export type VerifierHostProfile = z.infer<typeof verifierHostProfileSchema>;

export class VerifierHostRefused extends Error { constructor(readonly code: string) { super(code); } }
export type VerifierHostDeps = {
  env?: NodeJS.ProcessEnv; now?: () => number;
  /** Opens the verifier-only database from the runtime-supplied URL. */
  database(url: string): ExecutionDatabase;
  /** Test seam only; production uses the profile's process evaluator. */
  evaluator?: QuiescentEvaluator;
};
/** `clean` is true only when every evaluation that was running has been observed to cease (or none ran). Otherwise cessation is UNPROVEN and the durable record stays RUNNING/non-quiescent. */
export type VerifierHostHandle = { origin: string; profileSha256: string; close(): Promise<{ clean: boolean }> };
const GUARD_BODY = /AS \$\$([\s\S]*?)\$\$;/.exec(VERIFIER_SCHEMA)![1].trim();
const DRAIN_BOUND_MS = 60_000;

const MAX_BODY = 8_192;

/** Returns null (nothing started, nothing opened) unless explicitly enabled. Enabled-but-incomplete or unverifiable inputs throw VerifierHostRefused. */
export async function startVerifierHost(deps: VerifierHostDeps): Promise<VerifierHostHandle | null> {
  const env = deps.env ?? process.env, now = deps.now ?? Date.now;
  if (env.MYEVE_QDEV_VERIFIER_ENABLED !== "true") return null;
  const raw = env.MYEVE_QDEV_VERIFIER_PROFILE;
  if (!raw || raw.length > 20_000) throw new VerifierHostRefused("QDEV_VERIFIER_HOST_PROFILE");
  let profile: VerifierHostProfile;
  try { profile = verifierHostProfileSchema.parse(JSON.parse(raw)); } catch { throw new VerifierHostRefused("QDEV_VERIFIER_HOST_PROFILE"); }
  const notAfter = Date.parse(profile.notAfter);
  if (notAfter <= now()) throw new VerifierHostRefused("QDEV_VERIFIER_HOST_EXPIRED");

  if (!deps.evaluator) {
    // Source/digest binding: the exact executable bytes are pinned by the profile. Protected criteria stay inside that executable's custody.
    let bytes: Buffer;
    try { if (!lstatSync(profile.evaluator.command).isFile()) throw new Error("not a regular file"); bytes = readFileSync(profile.evaluator.command); }
    catch { throw new VerifierHostRefused("QDEV_VERIFIER_HOST_EVALUATOR"); }
    if (createHash("sha256").update(bytes).digest("hex") !== profile.evaluator.sha256) throw new VerifierHostRefused("QDEV_VERIFIER_HOST_EVALUATOR_DIGEST");
  }
  const pem = env[profile.signer.pemEnv], databaseUrl = env[profile.databaseUrlEnv];
  if (!pem) throw new VerifierHostRefused("QDEV_VERIFIER_HOST_SIGNER");
  let signer: ReturnType<typeof ed25519Signer>;
  try { signer = ed25519Signer(profile.signer.keyId, pem); } catch { throw new VerifierHostRefused("QDEV_VERIFIER_HOST_SIGNER"); }
  let url: URL;
  try { url = new URL(databaseUrl ?? ""); if (!/^postgres(ql)?:$/.test(url.protocol)) throw new Error("scheme"); } catch { throw new VerifierHostRefused("QDEV_VERIFIER_HOST_DATABASE"); }

  let artifacts: ArtifactStagingStore;
  try { artifacts = new ArtifactStagingStore({ root: profile.artifactRoot }); } catch { throw new VerifierHostRefused("QDEV_VERIFIER_HOST_ARTIFACT_ROOT"); }

  const database = deps.database(url.href);
  try {
    // Exact public target relation, the one intended guard function (by schema and body), enabled on origin writes, BEFORE ROW UPDATE|DELETE, and nothing else.
    const triggers = await database.query(
      `SELECT t.tgname, t.tgenabled, t.tgtype, pn.nspname AS function_schema, p.proname AS function_name, p.prosrc AS function_body
         FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_proc p ON p.oid = t.tgfoid JOIN pg_namespace pn ON pn.oid = p.pronamespace
        WHERE n.nspname = 'public' AND c.relname = 'qdev_verifier_candidate' AND c.relkind = 'r' AND NOT t.tgisinternal`, []) as Array<Record<string, unknown>>;
    const guard = triggers[0];
    if (triggers.length !== 1 || !guard || guard.tgname !== "qdev_verifier_guard" || !["O", "A"].includes(String(guard.tgenabled)) || Number(guard.tgtype) !== 27
      || guard.function_schema !== "public" || guard.function_name !== "qdev_verifier_guard" || String(guard.function_body).trim() !== GUARD_BODY) throw new Error("schema");
  } catch { throw new VerifierHostRefused("QDEV_VERIFIER_HOST_SCHEMA"); }
  if (profile.version === 2) {
    try {
      const guards = await database.query(`SELECT t.tgname,t.tgtype,t.tgenabled,p.prosrc,p.proname,pn.nspname AS function_schema FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
        JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_proc p ON p.oid=t.tgfoid JOIN pg_namespace pn ON pn.oid=p.pronamespace
        WHERE n.nspname='public' AND c.relname='qdev_verifier_authorization' AND c.relkind='r' AND NOT t.tgisinternal`);
      const guard = guards[0];
      if (guards.length !== 1 || !guard || guard.tgname !== 'qdev_verifier_authorization_immutable' || guard.function_schema !== 'public' ||
        guard.proname !== 'qdev_verifier_authorization_immutable' || Number(guard.tgtype) !== 27 || !['O','A'].includes(String(guard.tgenabled)) ||
        String(guard.prosrc).trim() !== "BEGIN RAISE EXCEPTION 'QDEV_VERIFIER_AUTHORIZATION_IMMUTABLE'; END") throw Error('guard');
      const constraints = await database.query(`SELECT c.contype,array_agg(a.attname::text ORDER BY k.n) columns FROM pg_constraint c
        JOIN pg_class t ON t.oid=c.conrelid JOIN pg_namespace n ON n.oid=t.relnamespace
        CROSS JOIN LATERAL unnest(c.conkey) WITH ORDINALITY k(attnum,n) JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum=k.attnum
        WHERE n.nspname='public' AND t.relname='qdev_verifier_authorization' AND c.contype IN ('p','u') GROUP BY c.oid,c.contype`);
      if (!constraints.some(c => c.contype === 'p' && JSON.stringify(c.columns) === '["permit_sha256","candidate_commit"]') ||
        !constraints.some(c => c.contype === 'u' && JSON.stringify(c.columns) === '["candidate_key"]')) throw Error('uniqueness');
      await database.query('SELECT candidate_key,permit_sha256,candidate_commit,document FROM qdev_verifier_authorization LIMIT 0');
    } catch { throw new VerifierHostRefused('QDEV_VERIFIER_REQUEST_SCHEMA'); }
  }

  const base = deps.evaluator ?? processEvaluator({
    command: profile.evaluator.command, args: profile.evaluator.args, cwd: profile.evaluator.cwd,
    env: Object.fromEntries(profile.evaluator.envNames.flatMap(name => env[name] === undefined ? [] : [[name, env[name]!]])),
    ...(profile.evaluator.containerName ? { cleanup: dockerRemoveCleanup(profile.evaluator.containerName) } : {}),
  });
  // Track every started evaluation so shutdown can prove it ceased (or report that it could not be proven).
  const runs = new Set<Promise<void>>();
  let unproven = false;
  const track = (target: QuiescentEvaluator): QuiescentEvaluator => ({ run(input, context) {
    const started = target.run(input, context);
    const watch: Promise<void> = started.then(() => undefined, error => { if (error instanceof EvaluatorNotQuiescent) unproven = true; }).finally(() => runs.delete(watch));
    runs.add(watch);
    return started;
  } });
  const evaluator = track(base);
  let resolveRequest: Parameters<typeof createVerifierHandler>[0]['resolveRequest'];
  if (profile.version === 2) {
    const config = profile.requestBinding;
    let pins: RequestVerifierPins;
    try {
      const meta = lstatSync(config.pinsFile), bytes = readFileSync(config.pinsFile);
      if (!meta.isFile() || (meta.mode & 0o077) !== 0 || createHash('sha256').update(bytes).digest('hex') !== config.pinsSha256) throw Error('pin');
      const rawPins = JSON.parse(bytes.toString('utf8'));
      pins = { enrollment: ownerEnrollmentSchema.parse(rawPins.enrollment), bundle: ownerLocalBundleSchema.parse(rawPins.bundle),
        engineering: runtimeSchema.parse(rawPins.engineering), hosted: hostedProfileSchema.parse(rawPins.hosted), resultKeys: rawPins.resultKeys };
      if (!Array.isArray(pins.resultKeys) || !pins.resultKeys.length ||
        (pins.hosted.role === 'TESTER' && !/^tester-[12]$/.test(pins.hosted.installationId)) || Date.parse(profile.notAfter) > pins.enrollment.expiresAt ||
        Date.parse(profile.notAfter) > Date.parse(pins.bundle.notAfter)) throw Error('window');
      const publicBytes = (key: string) => createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('hex');
      const signingPublic = publicBytes(pem), signingKeys = pins.hosted.verifier.keys.filter(k => k.keyId === profile.signer.keyId);
      if (signingKeys.length !== 1 || publicBytes(signingKeys[0].publicKeyPem) !== signingPublic || signingKeys[0].revokedAt ||
        Date.parse(signingKeys[0].activeFrom) > now() || Date.parse(signingKeys[0].notAfter) < notAfter ||
        pins.hosted.verifier.producerKeyIds.includes(profile.signer.keyId) || pins.hosted.verifier.producerPublicKeysPem.some(k => publicBytes(k) === signingPublic)) throw Error('signer');
    } catch { throw new VerifierHostRefused('QDEV_VERIFIER_REQUEST_PINS'); }
    const commands = Object.fromEntries(Object.entries(config.commands).map(([id, c]) => [id, { ...c,
      env: Object.fromEntries(c.envNames.flatMap(name => env[name] === undefined ? [] : [[name, env[name]!]])) }]));
    const registry = protectedEvaluatorRegistry({ file: config.registryFile, sha256: config.registrySha256, commands });
    const appUrl = env[config.databaseUrlEnv];
    try {
      const identity = (value: string) => { const u = new URL(value); return `${u.hostname.replace(/-pooler(?=\.[^.]+\.aws\.neon\.tech$)/, '')}:${u.port || 5432}${u.pathname}`; };
      if (!appUrl || !/^postgres(?:ql)?:$/.test(new URL(appUrl).protocol) || identity(appUrl) === identity(url.href)) throw Error('database');
    } catch { throw new VerifierHostRefused('QDEV_VERIFIER_REQUEST_DATABASE'); }
    resolveRequest = async (candidate, phase, prior, artifact) => {
      const { default: pg } = await import('pg');
      const client = new pg.Client({ connectionString: appUrl, connectionTimeoutMillis: 10000, statement_timeout: 15000 });
      await client.connect();
      try {
        await client.query('BEGIN READ ONLY');
        const evidence = await readRequestVerifierEvidence({ query: async (sql, params) => (await client.query(sql, params)).rows }, pins, candidate, prior?.permitSha256);
        const authenticated = await authenticateRequestBinding(pins, evidence, candidate, phase, artifact, now());
        const selected = registry.select(authenticated.requestSha256, authenticated.expected.protectedSpecificationSha256);
        const authorization = { ...authenticated, criteria: selected.criteria, evaluatorId: selected.id, registrySha256: registry.digest,
          evaluatorSha256: digest({ registry: registry.digest, id: selected.id, specification: selected.specificationSha256, command: config.commands[selected.id] }) };
        return { authorization, evaluator: track(selected.evaluator) };
      } finally { await client.query('ROLLBACK').catch(() => {}); await client.end(); }
    };
  }
  const shutdown = new AbortController();
  const handler = createVerifierHandler({
    credentialSha256: profile.credentialSha256, ...(resolveRequest ? { resolveRequest } : { expected: profile.expected }), evaluator, assurance: profile.assurance, paid: profile.evaluator.paid, signer,
    store: new PostgresVerifierStore(database), artifacts, evaluationDeadlineMs: profile.evaluator.deadlineMs, quiescenceGraceMs: profile.evaluator.graceMs, now, shutdown: shutdown.signal,
  });
  // The profile's expiry applies to every request, not only the start.
  const guarded = async (request: Request) => now() >= notAfter ? Response.json({ error: "QDEV_VERIFIER_EXPIRED" }, { status: 503, headers: { "cache-control": "no-store" } }) : handler(request);
  const listening = await listenVerifierLoopback(guarded, { port: profile.listenPort,
    maxBodyBytes: path => path === ARTIFACT_PATHS.file ? ARTIFACT_FILE_BODY_LIMIT : path === ARTIFACT_PATHS.commit ? ARTIFACT_COMMIT_BODY_LIMIT : MAX_BODY });
  let closing: Promise<{ clean: boolean }> | undefined;
  /** Stop accepting, abort every running evaluation like an expired deadline, wait for each handler call (even for disconnected clients) and each owned evaluator to cease. */
  const close = () => closing ??= (async () => {
    shutdown.abort();
    await listening.close();
    if (runs.size) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([Promise.allSettled([...runs]), new Promise<void>(resolve => { timer = setTimeout(resolve, DRAIN_BOUND_MS); })]);
      clearTimeout(timer);
    }
    return { clean: !unproven && runs.size === 0 };
  })();
  return { origin: listening.origin, profileSha256: createHash("sha256").update(raw).digest("hex"), close };
}
