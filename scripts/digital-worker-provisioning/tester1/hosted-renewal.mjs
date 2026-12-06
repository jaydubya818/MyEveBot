#!/usr/bin/env node
// Tester 1 hosted access refresh (MyEveBot #128 7465524877): refresh-and-verify ONLY, through the existing renewal path, within the
// approved cutoff. Never: trial approval/window, guided build or chat, Tester 2, new spending, wider permissions, ledger writes.
// Each phase is check-then-act with a journal written BEFORE any irreversible external call; a lost response is recovered by readback.
//   node --import tsx hosted-renewal.mjs plan                (read-only preflight + evidence baseline)
//   node --import tsx hosted-renewal.mjs apply <phase>       witness-store | connect | configure | snapshot | relay | factory | generate |
//                                                            activate | missioncontrol | accounting | witness | publish | capability
//   node --import tsx hosted-renewal.mjs verify              (#130 plan/apply-as-verify, isolation, expiry, zero dispatch, limits, peers)
// Env: MYEVE_RENEWAL_REVISION (next enrollment revision), MYEVE_RENEWAL_CUTOFF=2026-12-21T00:00:00.000Z, MYEVE_RENEWAL_AUTHORITY,
//      MYEVE_INTEGRATION_OPERATOR. Revision 2 (the first renewal) also moves the independently authorized windows to the cutoff and
//      enrolls the ONE authorized replacement witness store; later revisions only re-bind the 7-day MissionControl connection.
import { readFileSync, writeFileSync, existsSync, mkdirSync, copyFileSync, renameSync, statSync } from 'node:fs';
import { createHash, randomBytes, generateKeyPairSync } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { hash, requireThat, validateManifest } from '../workflow.mjs';
import { databaseIdentity, secretFile, connect } from '../postgres.mjs';
import { reviseConfiguration, plannedConnectionExpiry, connectionWindow } from '../renewal.mjs';
import { expiryInventory, dispatchCounts, limitEvidence, peerEvidence } from './renewal-evidence.mjs';

const S = '/Users/jaywest/.myeve-private-beta', T = `${S}/installations/tester-1`, HERE = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
const REV = Number(process.env.MYEVE_RENEWAL_REVISION), CUTOFF = process.env.MYEVE_RENEWAL_CUTOFF, AUTHORITY = process.env.MYEVE_RENEWAL_AUTHORITY;
requireThat(Number.isSafeInteger(REV) && REV >= 2 && CUTOFF === '2026-12-21T00:00:00.000Z' && /^MyEveBot#128 \d+/.test(AUTHORITY ?? ''), 'RENEWAL_INPUTS_REQUIRED');
const R = 'r' + REV, FIRST = REV === 2, DIR = `${T}/renewal-${R}`, ACTIVE = `${T}/provisioning.json`, STAGED = `${DIR}/provisioning.${R}.json`, BEFORE = `${DIR}/provisioning.before.json`;
const SFX = `tester_1_${R}`, MC_STATE = `${T}/mc-state.json`, OWNER_SUB = 'user_sofieowner1', ISSUER = 'https://dear-sunbird-98.clerk.accounts.dev';
mkdirSync(DIR, { recursive: true, mode: 0o700 });
const rj = p => JSON.parse(readFileSync(p, 'utf8')), sha = b => createHash('sha256').update(b).digest('hex');
const put = (p, v) => { const s = typeof v === 'string' ? v : JSON.stringify(v, null, 1) + '\n'; const tmp = p + '.tmp-' + process.pid; writeFileSync(tmp, s, { mode: 0o600 }); renameSync(tmp, p); return p; };
const once = (p, v) => { if (existsSync(p)) { requireThat(readFileSync(p, 'utf8') === (typeof v === 'string' ? v : JSON.stringify(v, null, 1) + '\n'), 'RENEWAL_CUSTODY_CONFLICT_' + p.split('/').pop()); return p; } return put(p, v); };
const JOURNAL = `${DIR}/journal.json`, journal = existsSync(JOURNAL) ? rj(JOURNAL) : { revision: REV, cutoff: CUTOFF, authority: AUTHORITY, phases: {} };
requireThat(journal.revision === REV && journal.cutoff === CUTOFF, 'RENEWAL_JOURNAL_MISMATCH');
const note = (phase, value) => { journal.phases[phase] = { at: new Date().toISOString(), ...value }; put(JOURNAL, journal); console.log(JSON.stringify({ phase, ...value })); return journal.phases[phase]; };
const done = phase => journal.phases[phase];
const sh = (cmd, args, opts = {}) => { const env = { ...process.env, ...opts.env }; delete env.NODE_ENV;
  return execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 << 20, timeout: opts.timeout ?? 180000, ...opts, env, stdio: ['pipe', 'pipe', 'pipe'] }); };
const pg = () => createRequire(import.meta.url)('pg');
async function client(url) { const c = new (pg().Client)({ connectionString: url, connectionTimeoutMillis: 60000 }); await c.connect(); return c; }

// ---- the configuration this renewal starts from is frozen on first run
if (!existsSync(BEFORE)) { const a = rj(ACTIVE); requireThat(a.generation.enrollmentRevision === REV - 1, 'RENEWAL_REVISION_NOT_NEXT'); copyFileSync(ACTIVE, BEFORE); }
const before = rj(BEFORE);
requireThat(before.manifest.installationId === 'tester-1' && before.manifest.role === 'TESTER' && before.generation.enrollmentRevision === REV - 1, 'RENEWAL_BASE_MISMATCH');
journal.beforeBinding ??= hash(before.manifest);
requireThat(journal.beforeBinding === hash(before.manifest), 'RENEWAL_BASE_CHANGED');
// The publication token file is the owner's current Vercel CLI login (tester-config.mjs rule); the CLI rotates it. Never printed.
{ sh('/opt/homebrew/bin/vercel', ['whoami']); const cli = JSON.parse(readFileSync(`${process.env.HOME}/Library/Application Support/com.vercel.cli/auth.json`, 'utf8')).token.trim();
  if (!existsSync(before.publication.tokenFile) || readFileSync(before.publication.tokenFile, 'utf8').trim() !== cli) put(before.publication.tokenFile, cli + '\n'); }

// ---- MissionControl production through the pinned local CLI (same path as mc-tester-setup.mjs)
const MC = before.missioncontrol.repository;
requireThat(sh('git', ['-C', MC, 'rev-parse', 'HEAD']).trim() === before.missioncontrol.sourceSha, 'MC_SOURCE_NOT_PINNED');
const convex = (args, input) => sh(`${MC}/node_modules/.bin/convex`, [...args, '--prod'], { cwd: MC, input, env: { CONVEX_DEPLOYMENT: before.missioncontrol.deployment } });
const connections = () => convex(['data', 'enterpriseAppConnections', '--limit', '1000', '--format', 'jsonLines']).split('\n').filter(Boolean).map(l => JSON.parse(l));
function mcTarget() { requireThat(JSON.parse(convex(['function-spec'])).url === before.missioncontrol.origin, 'CONVEX_TARGET_MISMATCH'); }

// ---- witness store: the ONE authorized replacement database + restricted login (MyEveBot #128 7464059242), mirrors tester-dbs.sh
const W = { db: `capability_witness_${SFX}`, role: `capwit_rt_${SFX}`, pw: `${T}/keys/witness-runtime-${R}.pw`, admin: `${T}/db/witness-${R}-admin-url`, runtime: `${T}/db/witness-${R}-runtime-url`,
  enrollment: `${T}/state/witness-enrollment-id-${R}`, qualification: `${T}/state/witness-qualification-${R}.json`, qualificationDigest: `${T}/state/witness-qualification-digest-${R}` };
const WITNESS_SQL = `${HERE}/../../docs/capability-control/independent-witness.sql`;
const witnessUrl = (user, password, query) => { const u = new URL(readFileSync(`${S}/jay.app-db-url-unpooled`, 'utf8').trim()); u.pathname = '/' + W.db;
  if (user) { requireThat(/^[A-Za-z0-9_-]+$/.test(password), 'WITNESS_PASSWORD_FORMAT'); u.username = user; u.password = password; u.search = query; } return u.href; };
async function witnessStore() {
  requireThat(FIRST, 'WITNESS_REPLACEMENT_IS_AUTHORIZED_ONCE');
  const ownerAdmin = readFileSync(`${S}/jay.app-db-url-unpooled`, 'utf8').trim();
  requireThat(databaseIdentity(ownerAdmin) === before.manifest.resources.witnessDatabase.replace(/\/[^/]+$/, '/neondb'), 'WITNESS_PROJECT_BOUNDARY_CHANGED');
  if (!existsSync(W.pw)) writeFileSync(W.pw, randomBytes(24).toString('base64url') + '\n', { mode: 0o600, flag: 'wx' });
  const pw = readFileSync(W.pw, 'utf8').trim(), sqlSha = sha(readFileSync(WITNESS_SQL));
  requireThat(sqlSha === sha(sh('git', ['-C', HERE + '/../..', 'show', `${before.manifest.sourceSha}:docs/capability-control/independent-witness.sql`])), 'WITNESS_SCHEMA_NOT_RELEASE_PINNED');
  const a = await client(ownerAdmin);
  try {
    if (!(await a.query('SELECT 1 FROM pg_database WHERE datname=$1', [W.db])).rows.length) await a.query(`CREATE DATABASE ${W.db}`);
    if (!(await a.query('SELECT 1 FROM pg_roles WHERE rolname=$1', [W.role])).rows.length)
      await a.query((await a.query("SELECT format('CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT PASSWORD %L',$1::text,$2::text) q", [W.role, pw])).rows[0].q);
    await a.query(`REVOKE CONNECT ON DATABASE ${W.db} FROM PUBLIC`); await a.query(`GRANT CONNECT ON DATABASE ${W.db} TO ${W.role}`);
  } finally { await a.end(); }
  put(W.admin, witnessUrl() + '\n'); put(W.runtime, witnessUrl(W.role, pw, '?sslmode=verify-full') + '\n');
  const w = await client(witnessUrl());
  try {
    if (!(await w.query("SELECT to_regnamespace('capability_witness') n")).rows[0].n) await w.query(readFileSync(WITNESS_SQL, 'utf8'));
    await w.query(`GRANT USAGE ON SCHEMA capability_witness TO ${W.role}`);
    await w.query(`GRANT EXECUTE ON FUNCTION capability_witness.read_head(text,text,text,text,text,text,text), capability_witness.advance_head(text,text,text,text,text,text,text,bigint,text,bigint,text) TO ${W.role}`);
    const [role] = (await w.query(`SELECT rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls,rolinherit,
      has_table_privilege(rolname,'capability_witness.enrollments','SELECT,INSERT,UPDATE,DELETE,TRUNCATE') t1, has_table_privilege(rolname,'capability_witness.heads','SELECT,INSERT,UPDATE,DELETE,TRUNCATE') t2,
      (SELECT count(*) FROM pg_auth_members WHERE member=r.oid)::int memberships FROM pg_roles r WHERE rolname=$1`, [W.role])).rows;
    requireThat(role && !role.rolsuper && !role.rolcreatedb && !role.rolcreaterole && !role.rolreplication && !role.rolbypassrls && !role.rolinherit && !role.t1 && !role.t2 && role.memberships === 0, 'WITNESS_ROLE_NOT_RESTRICTED');
    const counts = (await w.query('SELECT (SELECT count(*) FROM capability_witness.enrollments)::int e,(SELECT count(*) FROM capability_witness.heads)::int h')).rows[0];
    note('witness-store', { database: databaseIdentity(witnessUrl()), role: W.role, schemaSha256: sqlSha, emptyBeforeEnrollment: counts, roleAttributes: role });
  } finally { await w.end(); }
  // Runtime login over verify-full: EXECUTE works and fails closed (no enrollment yet); no table reads.
  const rt = await client(readFileSync(W.runtime, 'utf8').trim());
  try {
    const who = (await rt.query('SELECT current_user u, current_database() d')).rows[0];
    let refused = null; try { await rt.query("SELECT capability_witness.read_head('x','x','x','x','x','x','x')"); } catch (e) { refused = e.message; }
    let tableDenied = false; try { await rt.query('SELECT 1 FROM capability_witness.heads'); } catch (e) { tableDenied = e.code === '42501'; }
    requireThat(who.u === W.role && who.d === W.db && /CAPABILITY_RECOVERY_ENROLLMENT_REQUIRED/.test(refused ?? '') && tableDenied, 'WITNESS_RUNTIME_PATH_UNQUALIFIED');
    note('witness-store-runtime', { user: who.u, database: who.d, readHeadBeforeEnrollment: 'CAPABILITY_RECOVERY_ENROLLMENT_REQUIRED', tableRead: 'denied 42501' });
  } finally { await rt.end(); }
}

// ---- MissionControl connect: the existing 7-day PRIVATE_BETA_SOFIE renewal (mc-tester-setup.mjs --connect), as the same owner principal
async function connectPhase() {
  if (done('connect')) return done('connect');
  mcTarget();
  const st = rj(MC_STATE), ids = st.ids, mine = c => c.ownerId === ids.ownerOperatorId && c.projectId === ids.projectId;
  requireThat(ids.connectionId === before.manifest.resources.mcConnection, 'MC_STATE_CONNECTION_MISMATCH');
  const intent = done('connect-intent');
  if (intent) {
    // A lost response: adopt only the exact connection this intent requested; otherwise nothing happened and the intent is retried.
    const found = connections().filter(c => mine(c) && c.expiresAt === intent.expiresAt && c._id !== ids.connectionId);
    requireThat(found.length <= 1, 'MC_CONNECT_AMBIGUOUS');
    if (found.length) return record(found[0]);
    requireThat(Date.now() < intent.expiresAt - 6 * 24 * 3600e3, 'MC_CONNECT_INTENT_STALE');
  }
  const extra = connections().filter(c => mine(c) && c._id !== ids.connectionId && !c.revokedAt && c.expiresAt > Date.now());
  requireThat(extra.length === 0, 'MC_UNEXPECTED_TESTER_CONNECTION');
  const expiresAt = intent?.expiresAt ?? plannedConnectionExpiry(Date.now(), CUTOFF);
  if (!intent) note('connect-intent', { expiresAt, expiresAtIso: new Date(expiresAt).toISOString() });
  const identity = JSON.stringify({ subject: OWNER_SUB, issuer: ISSUER, tokenIdentifier: `${ISSUER}|${OWNER_SUB}` });
  const out = convex(['run', 'sofieEnterprise:connect', JSON.stringify({ projectId: ids.projectId, ownerMemberId: ids.ownerMemberId, owningTeamId: ids.teamId, expiresAt, kind: 'PRIVATE_BETA_SOFIE' }),
    '--identity', identity]).trim();
  const r = JSON.parse(out.slice(out.search(/[{[]/)));
  requireThat(/^[a-z0-9]{32}$/.test(r.connectionId ?? ''), 'MC_CONNECT_RESULT_UNPARSEABLE');
  return record(connections().find(c => c._id === r.connectionId));
  function record(c) {
    requireThat(c && mine(c) && c.keyId === before.missioncontrol.connectionKeyId && !c.revokedAt && c.installedEnrollment === undefined && c.ownerMemberId === ids.ownerMemberId &&
      c.owningTeamId === ids.teamId && c.tenantId === before.generation.enrollmentTemplate.tenantId, 'MC_CONNECTION_READBACK_MISMATCH');
    if (!existsSync(`${DIR}/mc-state.before.json`)) copyFileSync(MC_STATE, `${DIR}/mc-state.before.json`);
    const next = { ...st, previousConnections: [...(st.previousConnections ?? []), { connectionId: ids.connectionId, connectionExpiresAt: ids.connectionExpiresAt, enrollmentRevision: REV - 1 }],
      ids: { ...ids, connectionId: c._id, connectionExpiresAt: c.expiresAt }, updatedAt: new Date().toISOString() };
    put(MC_STATE, JSON.stringify(next, null, 1));
    return note('connect', { connectionId: c._id, expiresAt: c.expiresAt, expiresAtIso: new Date(c.expiresAt).toISOString(), keyId: c.keyId, previous: ids.connectionId });
  }
}

// ---- configuration revision (local custody only; re-run after relay/factory/generate to complete it; the manifest is fixed on first run)
const P = { generated: Object.fromEntries(['profile', 'bundle', 'runtime', 'enrollment', 'mcLease', 'pins', 'factoryPublic'].map(k => [k, `${T}/generated-${R}/${k === 'mcLease' ? 'mc-lease' : k === 'factoryPublic' ? 'factory-public' : k}.json`])),
  verifierProfile: `${T}/verifier/profile-${R}.json`, verifierPins: `${T}/verifier/request-verifier-pins-${R}.json`, priceCard: `${T}/price-card-${R}.json`,
  stateDirectory: `${T}/state/provisioning-${R}`, snapshot: `${T}/snapshot-130-${R}`, restoreUrl: `${T}/db/restore-app-url-${R}`, previousEnv: `${DIR}/environment-before.env` };
const GEN = FIRST ? 2 : before.relay.workloadGeneration;
const RELAY = { generation: GEN, workloadKeyFile: `${T}/keys/relay-workload-g${GEN}.ed25519.pem`, bootstrapSecretFile: `${T}/keys/relay-bootstrap-secret-g${GEN}`,
  bootstrapRecordFile: `${T}/relay/bootstrap-g${GEN}.json`, stateFile: `${T}/relay/state-${R}.json`, enrollmentFile: `${T}/relay/enrollment-${R}.json`,
  mcLeaseTemplateFile: `${T}/relay/mc-lease-template-${R}.json`, tokenFile: `${T}/relay/workload-token-${R}` };
if (!FIRST) Object.assign(RELAY, { workloadKeyFile: before.relay.workloadKeyFile, bootstrapSecretFile: before.relay.bootstrapSecretFile, bootstrapRecordFile: before.relay.bootstrapRecordFile });
const envValue = v => { const s = String(v); // same dotenv literal rules as tester-config.mjs (parseEnv round trip)
  if (!/[\r\n]/.test(s)) { if (!s.includes("'")) return `'${s}'`; requireThat(!s.includes('`'), 'ENV_VALUE_NOT_LITERAL_SAFE'); return '`' + s + '`'; }
  requireThat(!/[\r"\\]/.test(s), 'ENV_VALUE_NOT_LITERAL_SAFE'); return `"${s.replace(/\n/g, '\\n')}"`; };
async function configurePhase() {
  const c1 = done('connect'); requireThat(c1, 'RENEWAL_CONNECT_REQUIRED');
  const now = done('configure-fixed')?.now ?? Date.now();
  const { environmentConfiguration } = await import('../configuration.mjs');
  if (!done('configure-fixed')) {
    // Previous environment = exactly what the current deployment was built from (custody for publication's backup of protected rows).
    const entries = await environmentConfiguration(before.manifest, before.environment.files);
    put(P.previousEnv, entries.map(e => `${e.key}=${envValue(e.value)}`).join('\n') + '\n');
    const roundTrip = (await import('node:util')).parseEnv(readFileSync(P.previousEnv, 'utf8'));
    requireThat(entries.every(e => roundTrip[e.key] === e.value) && Object.keys(roundTrip).length === entries.length, 'PREVIOUS_ENVIRONMENT_CUSTODY_ROUND_TRIP');
    const { vercelClient } = await import('../hooks/publication.mjs'), alias = await vercelClient(before.publication).alias(before.manifest.origin);
    requireThat(alias.projectId === before.manifest.projectId, 'VERCEL_ALIAS_PROJECT_MISMATCH');
    const a = await connect(before.database.urlFile, before.manifest.resources.appDatabase);
    let doc; try { doc = (await a.query('SELECT revision,document FROM missioncontrol_owner_enrollments WHERE owner_id=$1 AND installation_id=$2', [before.manifest.ownerId, 'tester-1'])).rows[0]; }
    finally { await a.end(); }
    requireThat(doc && Number(doc.revision) === REV - 1 && hash(doc.document) === hash(rj(before.environment.files.enrollment)), 'APP_ENROLLMENT_NOT_CURRENT');
    note('configure-fixed', { now, rollbackDeploymentId: alias.deploymentId, previousEnrollmentDigest: hash(doc.document), previousEnvironmentEntries: entries.length,
      previousEnvironmentDigest: hash(entries) });
  }
  const fixed = done('configure-fixed');
  // Independent material (first renewal only): same prices/model with a new validity; the next Relay workload's own key and bootstrap secret.
  let priceCard = null, witness = null;
  if (FIRST) {
    const old = rj(before.generation.priceCardFile), host = rj(before.mac.hostFile).provider.price;
    const { validUntil: _a, revision: _b, ...same } = old, { validUntil: _c, revision: _d, ...hostSame } = host;
    requireThat(hash(same) === hash(hostSame), 'PRICE_CARD_HOST_MISMATCH');
    once(P.priceCard, { ...old, revision: 'openai-gpt54mini-20261206-published', validUntil: CUTOFF.replace('.000Z', 'Z') });
    priceCard = { file: P.priceCard, revision: rj(P.priceCard).revision, validUntil: rj(P.priceCard).validUntil };
    if (!existsSync(RELAY.workloadKeyFile)) writeFileSync(RELAY.workloadKeyFile, generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
    if (!existsSync(RELAY.bootstrapSecretFile)) writeFileSync(RELAY.bootstrapSecretFile, randomBytes(32).toString('base64url') + '\n', { mode: 0o600, flag: 'wx' });
    requireThat(done('witness-store-runtime'), 'RENEWAL_WITNESS_STORE_REQUIRED');
    const q = rj(before.witness.qualificationFile);
    once(W.qualification, { ...q, store: { ...q.store, identity: databaseIdentity(witnessUrl()) }, role: q.role.replace('capwit_rt_tester_1 ', `${W.role} `),
      expiresAt: CUTOFF, authority: AUTHORITY, replaces: { identity: before.manifest.resources.witnessDatabase, enrollmentId: (await secretFile(before.environment.files.witnessEnrollment)),
        reason: 'immutable enrollment expires 2026-12-12T21:38:18Z; one authorized replacement store (MyEveBot #128 7464059242), same epoch' } });
    once(W.enrollment, 'tester-1-capability-witness-20261206\n');
    once(W.qualificationDigest, hash(readFileSync(W.qualification)) + '\n');
    witness = { identity: databaseIdentity(witnessUrl()), adminUrlFile: W.admin, runtimeUrlFile: W.runtime, runtimeRole: W.role, enrollmentFile: W.enrollment,
      qualificationFile: W.qualification, qualificationDigestFile: W.qualificationDigest };
  }
  const facts = rj(`${T}/factory/material/host-facts.json`).factory;
  requireThat(facts.sourceDigest === before.generation.qualification.spendReview.sourceDigest, 'FACTORY_SOURCE_CHANGED');
  mkdirSync(`${T}/generated-${R}`, { recursive: true, mode: 0o700 }); mkdirSync(P.stateDirectory, { recursive: true, mode: 0o700 });
  const pub = rj(before.generation.factoryPublicFile);
  put(P.generated.factoryPublic, { ...pub, factory: { factoryId: facts.factoryId, factoryVersion: facts.factoryVersion, sourceDigest: facts.sourceDigest, configurationDigest: facts.configurationDigest },
    enrollment: { ...pub.enrollment, connectionId: c1.connectionId }, priceRevision: priceCard?.revision ?? pub.priceRevision });
  const relayOut = existsSync(RELAY.enrollmentFile) && existsSync(RELAY.mcLeaseTemplateFile) ? { enrollment: rj(RELAY.enrollmentFile), mcLeaseTemplate: rj(RELAY.mcLeaseTemplateFile) } : {};
  const staged = reviseConfiguration(before, { revision: REV, now, cutoff: CUTOFF, connection: { id: c1.connectionId, expiresAt: c1.expiresAt },
    rollbackDeploymentId: fixed.rollbackDeploymentId, stateDirectory: P.stateDirectory, previousEnvironmentFile: P.previousEnv, previousEnrollmentDigest: fixed.previousEnrollmentDigest,
    snapshot: { directory: P.snapshot, identity: `127.0.0.1:55441/restore_tester_1_app_${R}`, urlFile: P.restoreUrl },
    generated: P.generated, verifierProfileFile: P.verifierProfile, factoryPublicFile: P.generated.factoryPublic, independent: FIRST, priceCard,
    factory: { factoryVersion: facts.factoryVersion }, relay: { ...RELAY, ...relayOut }, witness, resultPins: done('generate')?.resultPins });
  validateManifest(staged.manifest, staged.registry);
  journal.stagedBinding ??= hash(staged.manifest);
  requireThat(journal.stagedBinding === hash(staged.manifest), 'RENEWAL_STAGED_BINDING_CHANGED');
  put(STAGED, staged);
  return note('configure', { binding: hash(staged.manifest), relayComplete: !!relayOut.enrollment, factoryVersion: facts.factoryVersion,
    configurationDigest: facts.configurationDigest, resultPins: !!done('generate'), stagedSha256: sha(readFileSync(STAGED)) });
}

const staged = () => { requireThat(existsSync(STAGED), 'RENEWAL_CONFIGURE_REQUIRED'); const s = rj(STAGED); requireThat(hash(s.manifest) === journal.stagedBinding, 'RENEWAL_STAGED_BINDING_CHANGED'); return s; };
const hooksFor = async config => (await import('../hooks/index.mjs')).createInstallationHooks(config);

// ---- pre-renewal snapshot under the new binding (#130 snapshot adapter: dump + restore proof into an isolated, empty local database)
async function snapshotPhase() {
  const s = staged(), restore = `postgres://postgres@127.0.0.1:55441/restore_tester_1_app_${R}`;
  const local = await client('postgres://postgres@127.0.0.1:55441/postgres');
  try { if (!(await local.query('SELECT 1 FROM pg_database WHERE datname=$1', [`restore_tester_1_app_${R}`])).rows.length) await local.query(`CREATE DATABASE restore_tester_1_app_${R}`); }
  finally { await local.end(); }
  put(P.restoreUrl, restore + '\n');
  const { snapshotAdapter } = await import('../postgres.mjs'), hooks = await hooksFor(s);
  const adapter = snapshotAdapter({ ...s.snapshot, quiescent: hooks.quiescent }), binding = hash(s.manifest), ctx = { binding, manifest: s.manifest, idempotencyKey: hash(['tester-1', binding, 'snapshot']) };
  if ((await adapter.inspect(ctx)).status !== 'MATCH') await adapter.apply(ctx);
  const r = await adapter.inspect(ctx); requireThat(r.status === 'MATCH', 'SNAPSHOT_READBACK_REQUIRED');
  const receipt = rj(`${s.snapshot.directory}/snapshot.json`);
  return note('snapshot', { binding, archives: receipt.archives.map(a => ({ databaseIdentity: a.databaseIdentity, sha256: a.sha256, historyDigest: a.historyDigest })) });
}

// ---- Relay: same account/agent/client/task; Passport re-issued to the window; next workload generation (first renewal) or re-bound enrollment
async function relayPhase() {
  const s = staged(), node = s.mac.node;
  sh(node, ['--import', 'tsx', `${HERE}/hooks/relay-seed.mjs`, STAGED], { cwd: s.relay.repository, timeout: 180000 });
  const state = rj(s.relay.stateFile), enrollment = rj(s.relay.enrollmentFile), token = await secretFile(s.environment.files.relayToken);
  const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
  requireThat(enrollment.connectionId === s.manifest.resources.mcConnection && enrollment.workloadId === state.workloadId && claims.sub === state.workloadId &&
    claims.exp * 1000 === Date.parse(s.relay.authorizedUntil) && enrollment.expiresAt === Date.parse(s.relay.authorizedUntil), 'RELAY_RENEWAL_READBACK_MISMATCH');
  const c = await connect(s.relay.databaseUrlFile, s.relay.databaseIdentity);
  let passports, workloads;
  try {
    passports = (await c.query('SELECT status,expires_at,revoked_at FROM agent_passports WHERE account_id=$1 AND agent_id=$2 ORDER BY expires_at', [state.accountId, state.agentId])).rows;
    workloads = (await c.query('SELECT id,status,expires_at,revoked_at FROM workloads WHERE account_id=$1 ORDER BY expires_at', [state.accountId])).rows;
  } finally { await c.end(); }
  return note('relay', { workloadId: state.workloadId, workloadExpiresAt: new Date(Date.parse(state.workloadExpiresAt)).toISOString(), tokenExp: new Date(claims.exp * 1000).toISOString(),
    passports: passports.map(p => ({ status: p.status, expiresAt: new Date(p.expires_at).toISOString(), revoked: !!p.revoked_at })),
    workloads: workloads.map(w => ({ id: w.id, status: w.status, expiresAt: new Date(w.expires_at).toISOString(), revoked: !!w.revoked_at })) });
}

// ---- Factory price validity (first renewal): same published prices, validity to the cutoff, then the existing host restarts and re-publishes its facts
const launchd = label => `gui/${process.getuid()}/${label}`;
async function waitFor(check, code, ms = 90000) { const end = Date.now() + ms; for (;;) { try { const v = await check(); if (v) return v; } catch {} requireThat(Date.now() < end, code); await new Promise(r => setTimeout(r, 2000)); } }
async function factoryPhase() {
  requireThat(FIRST, 'FACTORY_PRICE_RENEWED_ONCE');
  const s = staged(), file = s.mac.hostFile, host = rj(file), card = rj(P.priceCard);
  if (!existsSync(`${DIR}/host.before.json`)) copyFileSync(file, `${DIR}/host.before.json`);
  const hostBefore = rj(`${DIR}/host.before.json`), { price: _p, ...providerSame } = hostBefore.provider, { price: _q, ...providerNow } = host.provider;
  const { validUntil: _a, revision: _b, ...p0 } = hostBefore.provider.price, { validUntil: _c, revision: _d, ...p1 } = card;
  requireThat(hash(p0) === hash(p1) && hash(providerSame) === hash(providerNow) && hash({ ...host, provider: null }) === hash({ ...hostBefore, provider: null }), 'FACTORY_HOST_RENEWAL_SCOPE');
  const factsFile = `${T}/factory/material/host-facts.json`;
  if (hash(host.provider.price) !== hash(card)) put(file, { ...host, provider: { ...host.provider, price: card } });
  // The running host re-publishes its facts at start; restart until the facts are newer than the config they describe (idempotent).
  if (statSync(factsFile).mtimeMs < statSync(file).mtimeMs) sh('launchctl', ['kickstart', '-k', launchd('com.myeve.pb.factory-host.tester-1')]);
  await waitFor(async () => (await (await fetch('http://127.0.0.1:8793/api/health')).json()).status === 'ok' && statSync(factsFile).mtimeMs >= statSync(file).mtimeMs,
    'FACTORY_RESTART_READBACK_REQUIRED');
  // The price card is published in the host facts (provider.price); it is not part of the Factory configuration digest.
  // The host re-writes its facts 0644; installation custody (secretFile readers) requires 0600.
  (await import('node:fs')).chmodSync(factsFile, 0o600);
  const published = rj(factsFile), facts = published.factory, old = before.generation.qualification.spendReview;
  requireThat(facts.sourceDigest === old.sourceDigest && hash(published.provider?.price) === hash(card), 'FACTORY_RESTART_FACTS_UNEXPECTED');
  return note('factory', { price: { revision: card.revision, validUntil: card.validUntil }, sourceDigest: facts.sourceDigest, configurationDigest: facts.configurationDigest,
    factoryVersion: facts.factoryVersion, previousFactoryVersion: old.factoryVersion });
}

// ---- generated artifacts (hooks/generation.mjs, one fixed revision) -> verifier v2 profile/pins (tester-config.mjs rule) -> result pins
async function generatePhase() {
  const s = staged();
  requireThat(s.generation.relayEnrollment.workloadId === rj(s.relay.stateFile).workloadId && (!FIRST || done('factory')), 'RENEWAL_GENERATE_PREREQUISITES');
  const { ensureArtifacts, generateArtifacts } = await import('../hooks/generation.mjs');
  await ensureArtifacts(s);
  const gen = await generateArtifacts(s), facts = rj(`${T}/factory/material/host-facts.json`).factory;
  once(P.verifierPins, { enrollment: gen.enrollment, bundle: gen.bundle, engineering: gen.runtime.engineering, hosted: gen.profile, resultKeys: gen.runtime.connection.keys });
  const profile = rj(before.mac.verifier.profileFile);
  for (const cmd of Object.values(profile.requestBinding.commands)) for (const f of cmd.files) requireThat(sha(readFileSync(f.path)) === f.sha256, 'VERIFIER_PROTECTED_FILE_CHANGED');
  requireThat(sha(readFileSync(profile.requestBinding.registryFile)) === profile.requestBinding.registrySha256 && sha(readFileSync(profile.evaluator.command)) === profile.evaluator.sha256, 'VERIFIER_PROTECTED_FILE_CHANGED');
  once(P.verifierProfile, { ...profile, notAfter: s.generation.authorizedUntil,
    requestBinding: { ...profile.requestBinding, pinsFile: P.verifierPins, pinsSha256: sha(readFileSync(P.verifierPins)) } });
  const verifierPolicySha256 = sha(JSON.stringify(rj(P.verifierProfile)));
  const resultPins = { sourceDigest: facts.sourceDigest, configurationDigest: facts.configurationDigest, profileHash: gen.pins.profileHash, verifierPolicySha256 };
  note('generate', { resultPins, enrollmentRevision: gen.enrollment.revision, enrollmentExpiresAt: new Date(gen.enrollment.expiresAt).toISOString(), bundleNotAfter: gen.bundle.notAfter,
    configurationHash: gen.pins.configurationHash, executionContractSha256: gen.pins.executionContractSha256 });
  return configurePhase(); // fold the result pins into the staged revision (manifest unchanged)
}

// ---- activate: the staged revision becomes the installation's configuration; Relay/verifier services restart on it (same launch arguments)
async function activatePhase() {
  const s = staged();
  requireThat(done('generate') && hash(s.missioncontrol.resultPins.verifierPolicySha256) === hash(done('generate').resultPins.verifierPolicySha256), 'RENEWAL_ACTIVATE_PREREQUISITES');
  const active = rj(ACTIVE);
  if (hash(active) !== hash(s)) { requireThat(hash(active) === hash(before), 'ACTIVE_CONFIGURATION_DRIFT'); put(ACTIVE, JSON.stringify(s, null, 1) + '\n'); }
  const since = Date.now();
  sh('launchctl', ['kickstart', '-k', launchd('com.myeve.pb.relay.tester-1')]);
  await waitFor(async () => (await (await fetch('http://127.0.0.1:8798/api/health')).json()).installation === 'tester-1', 'RELAY_RESTART_READBACK_REQUIRED');
  const fence = await (await fetch('http://127.0.0.1:8798/owner-local/admin/fence', { method: 'POST', signal: AbortSignal.timeout(60000) })).json();
  requireThat(fence.fenced === true, 'RELAY_FENCE_ACK_REQUIRED');
  sh('launchctl', ['kickstart', '-k', launchd('com.myeve.pb.verifier.tester-1')]);
  const log = `${T}/logs/com.myeve.pb.verifier.tester-1.log`;
  const listening = await waitFor(async () => { if (statSync(log).mtimeMs < since) return null;
    const line = readFileSync(log, 'utf8').trim().split('\n').reverse().find(l => l.includes('"listening"')); const j = line && JSON.parse(line);
    return j?.profileSha256 === s.missioncontrol.resultPins.verifierPolicySha256 ? j : null; }, 'VERIFIER_RESTART_READBACK_REQUIRED');
  return note('activate', { activeSha256: sha(readFileSync(ACTIVE)), relayFenced: true, verifierProfileSha256: listening.profileSha256 });
}

// ---- MissionControl: shared-map entries for the new connection, enrollment install (revision+1), app enrollment (canonical revision+1 guard)
async function missionControlPhase() {
  requireThat(done('activate'), 'RENEWAL_ACTIVATE_REQUIRED');
  const { missionControlHook } = await import('../hooks/missioncontrol.mjs'), s = rj(ACTIVE), mc = missionControlHook(s);
  if ((await mc.inspect()).status !== 'MATCH') await mc.ensure();
  const r = await mc.inspect(); requireThat(r.status === 'MATCH', 'MC_READBACK_REQUIRED');
  return note('missioncontrol', r.evidence);
}

// ---- accounting registration: same owner, credential, source binding and caps; validity to the cutoff (owner-register.mjs renewal rule)
async function accountingPhase() {
  requireThat(FIRST && done('missioncontrol'), 'RENEWAL_ACCOUNTING_PREREQUISITES');
  const s = rj(ACTIVE), { accountingAdapter } = await import('../postgres.mjs'), hooks = await hooksFor(s);
  const source = (await hooks.deriveProbeRequests(s.manifest))[0].project.sourceSha256, old = before.accounting;
  const c = await connect(s.accounting.urlFile, s.manifest.resources.accountingDatabase);
  try {
    await c.query('BEGIN');
    const [row] = (await c.query('SELECT * FROM qdev_owner WHERE owner_id=$1 FOR UPDATE', [s.accounting.accountingOwnerId])).rows;
    requireThat(row && !row.revoked_at && Number(row.per_work_ceiling_microusd) === s.manifest.limits.perWorkMicrousd && Number(row.max_works) === s.manifest.limits.maxWorks &&
      row.credential_sha256 === sha(await secretFile(s.accounting.credentialFile)), 'ACCOUNTING_REGISTRATION_SCOPE');
    if (new Date(row.valid_until).toISOString() !== s.accounting.validUntil || row.source_sha256 !== source) {
      requireThat(new Date(row.valid_until).toISOString() === old.validUntil || new Date(row.valid_until).toISOString() === s.accounting.validUntil, 'ACCOUNTING_REGISTRATION_DRIFT');
      note('accounting-change', { previousValidUntil: new Date(row.valid_until).toISOString(), previousSourceSha256: row.source_sha256, sourceSha256: source });
      await c.query('UPDATE qdev_owner SET valid_until=$2, source_sha256=$3 WHERE owner_id=$1', [s.accounting.accountingOwnerId, s.accounting.validUntil, source]);
    }
    await c.query('COMMIT');
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { await c.end(); }
  const a = accountingAdapter({ ...s.accounting, sourceSha256: source }), binding = hash(s.manifest);
  const r = await a.inspect({ binding, manifest: s.manifest }); requireThat(r.status === 'MATCH', 'ACCOUNTING_READBACK_REQUIRED');
  return note('accounting', { validUntil: s.accounting.validUntil, sourceSha256: source, evidenceDigest: r.evidenceDigest });
}

// ---- capability evidence re-date: the exact rows (owner_state locked) and the head they produce; predicted in a rolled-back
// transaction, committed only after the deployment that reads the replacement witness is live (seconds of fail-closed, never fail-open).
const CAP_TABLES = ['evidence', 'platform_owner_bindings', 'relay_agent_evidence'];
const RW = () => import(new URL('../../../packages/capability-enforcement/src/recovery-witness.ts', import.meta.url).href);
async function capabilityTx(s, commit) {
  const scope = { ownerId: `myeve.hosted:tester-1:${s.manifest.ownerId}`, organizationId: s.capability.organizationId, installationId: 'tester-1' };
  const epoch = (await secretFile(s.environment.files.recoveryEpoch)), F = s.capability.evidence.expiresAt, OLD = before.capability.evidence.expiresAt;
  const c = await connect(s.database.urlFile, s.manifest.resources.appDatabase), { recoveryHead } = await RW();
  try {
    await c.query('BEGIN');
    await c.query("SELECT set_config('myeve.capability_owner',$1,true),set_config('myeve.capability_installation',$2,true)", [scope.ownerId, scope.installationId]);
    await c.query('SELECT revision FROM capability_control.owner_state WHERE installation_id=$1 AND owner_id=$2 FOR UPDATE', [scope.installationId, scope.ownerId]);
    const rows = {};
    for (const t of CAP_TABLES) rows[t] = (await c.query(`SELECT expires_at FROM capability_control.${t} WHERE installation_id=$1 AND owner_id=$2`, [scope.installationId, scope.ownerId])).rows
      .map(r => new Date(r.expires_at).toISOString());
    const head0 = await recoveryHead(c, scope, { epoch });
    const already = CAP_TABLES.every(t => rows[t].length === 1 && rows[t][0] === F);
    requireThat(already || CAP_TABLES.every(t => rows[t].length === 1 && rows[t][0] === OLD), 'CAPABILITY_EVIDENCE_DRIFT');
    if (!already) for (const t of CAP_TABLES) {
      const n = (await c.query(`UPDATE capability_control.${t} SET expires_at=$3 WHERE installation_id=$1 AND owner_id=$2 AND expires_at=$4`, [scope.installationId, scope.ownerId, F, OLD])).rowCount;
      requireThat(n === 1, 'CAPABILITY_EVIDENCE_DRIFT');
    }
    const head1 = await recoveryHead(c, scope, { epoch });
    if (commit) { requireThat(hash(head1) === hash(commit), 'CAPABILITY_HEAD_NOT_AS_SEEDED'); await c.query('COMMIT'); }
    else await c.query('ROLLBACK');
    return { rows, already, head0, head1 };
  } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; } finally { await c.end(); }
}

// ---- witness: continuity from the old store (its own runtime login, current app state) immediately before seeding the ONE replacement store
async function witnessPhase() {
  requireThat(FIRST && done('accounting'), 'RENEWAL_WITNESS_PREREQUISITES');
  const s = rj(ACTIVE), { witnessHook } = await import('../hooks/witness.mjs');
  if (!done('witness')) {
    const old = await witnessHook(before).inspect();
    requireThat(old.status === 'MATCH', 'OLD_WITNESS_CONTINUITY_REQUIRED');
    const plan = await capabilityTx(s, null);
    requireThat(!plan.already && hash(plan.head0) === hash(old.evidence.head) && plan.head1.revision === plan.head0.revision && plan.head1.epoch === plan.head0.epoch, 'WITNESS_CONTINUITY_MISMATCH');
    note('witness-continuity', { oldStore: before.manifest.resources.witnessDatabase, oldEnrollmentExpiresAt: old.evidence.expiresAt, head: plan.head0, plannedHead: plan.head1,
      previousExpiresAt: plan.rows, rollback: `restore expires_at=${before.capability.evidence.expiresAt} on ${CAP_TABLES.join(',')} -> head digest ${plan.head0.digest}` });
  }
  const planned = done('witness-continuity').plannedHead;
  await witnessHook(s).ensure({ head: planned });
  const w = await client(await secretFile(s.witness.adminUrlFile));
  let enrollment, head;
  try {
    [enrollment] = (await w.query('SELECT enrollment_id,epoch,runtime_role::text,qualification_digest,installation_digest,expires_at FROM capability_witness.enrollments')).rows;
    [head] = (await w.query('SELECT revision::int,digest FROM capability_witness.heads')).rows;
  } finally { await w.end(); }
  requireThat(head.revision === planned.revision && head.digest === planned.digest && new Date(enrollment.expires_at).toISOString() === CUTOFF, 'WITNESS_SEED_READBACK_MISMATCH');
  return note('witness', { store: s.manifest.resources.witnessDatabase, enrollment: { ...enrollment, expires_at: new Date(enrollment.expires_at).toISOString() }, head });
}

// ---- publication: changed production rows (types preserved) + ONE same-source redeploy; intent persisted first (#130 publication hook)
async function publishPhase() {
  requireThat(done('missioncontrol') && (done('witness') || !FIRST), 'RENEWAL_PUBLISH_PREREQUISITES');
  const s = rj(ACTIVE), { environmentConfiguration } = await import('../configuration.mjs'), { publicationHooks } = await import('../hooks/publication.mjs');
  const entries = await environmentConfiguration(s.manifest, s.environment.files), { parseEnv } = await import('node:util');
  const was = parseEnv(readFileSync(P.previousEnv, 'utf8'));
  const changed = entries.filter(e => was[e.key] !== e.value).map(e => e.key), removed = Object.keys(was).filter(k => !entries.some(e => e.key === k));
  requireThat(removed.length === 0, 'ENVIRONMENT_ROW_REMOVAL_REFUSED');
  note('publish-plan', { changed, unchanged: entries.length - changed.length });
  await publicationHooks(s).publishEnvironment({ entries });
  const d = rj(`${s.stateDirectory}/tester-1.environment-deployment.json`);
  requireThat(d.state === 'READY' && d.binding === hash(s.manifest), 'PUBLICATION_READBACK_REQUIRED');
  return note('publish', { deploymentId: d.deploymentId, previousDeploymentId: done('configure-fixed').rollbackDeploymentId, changed });
}

// ---- commit the re-date the replacement witness already holds; then both the witness and capability steps read back MATCH
async function capabilityPhase() {
  requireThat(done('publish') && done('witness'), 'RENEWAL_CAPABILITY_PREREQUISITES');
  const s = rj(ACTIVE), planned = done('witness-continuity').plannedHead, r = await capabilityTx(s, planned);
  requireThat(hash(r.already ? r.head0 : r.head1) === hash(planned), 'CAPABILITY_HEAD_NOT_AS_SEEDED');
  const hooks = await hooksFor(s), m = await hooks.missioncontrol.inspect();
  requireThat(m.status === 'MATCH', 'CAPABILITY_WITNESS_READBACK_REQUIRED');
  return note('capability', { expiresAt: s.capability.evidence.expiresAt, head: planned, readback: { missioncontrol: !!m.evidence.missioncontrol, capability: !!m.evidence.capability, witness: m.evidence.witness } });
}

// ---- read-only preflight / baseline, and the final verification against it
async function evidence(config, extraStores = []) {
  const stores = [{ identity: config.manifest.resources.witnessDatabase, adminUrlFile: config.witness.adminUrlFile }, ...extraStores];
  return { expiry: await expiryInventory(config, { witnessStores: stores }), dispatch: await dispatchCounts(config), limits: limitEvidence(config), peers: await peerEvidence(config, MC_STATE) };
}
async function deploymentState(config) {
  const { vercelClient, deploymentSourceSha } = await import('../hooks/publication.mjs'), v = vercelClient(config.publication);
  const alias = await v.alias(config.manifest.origin), d = await v.deployment(alias.deploymentId);
  const source = await deploymentSourceSha(v, d, config.manifest.projectId, config.publication.sourceAttestations ?? {});
  const health = await (await fetch(config.manifest.origin + '/eve/v1/health', { signal: AbortSignal.timeout(20000) })).json();
  return { deploymentId: alias.deploymentId, readyState: d.readyState, sourceSha: source, health: health.status };
}
async function planPhase() {
  const hooks = await hooksFor(before), state = rj(`${before.stateDirectory}/tester-1.json`);
  requireThat(state.binding === hash(before.manifest) && state.status === 'CONFIGURED', 'CURRENT_PROVISIONING_STATE_REQUIRED');
  requireThat(!existsSync(`${S}/locks/digital-worker-provisioning.lock`), 'INTEGRATION_LOCK_HELD');
  requireThat(await hooks.quiescent() === true, 'ACTIVE_OR_UNKNOWN_WORK_HELD');
  const { witnessHook } = await import('../hooks/witness.mjs'), w = await witnessHook(before).inspect();
  const dep = await deploymentState(before);
  requireThat(dep.sourceSha === before.manifest.sourceSha && dep.readyState === 'READY', 'CURRENT_DEPLOYMENT_SOURCE_MISMATCH');
  mcTarget();
  const tester = connections().filter(c => c.ownerId === rj(MC_STATE).ids.ownerOperatorId).map(c => ({ id: c._id, expiresAt: new Date(c.expiresAt).toISOString(), revoked: !!c.revokedAt,
    enrollmentRevision: c.installedEnrollment?.revision ?? null }));
  const relayFileMatches = hash(rj(before.relay.enrollmentFile)) === hash(before.generation.relayEnrollment);
  const planned = plannedConnectionExpiry(Date.now(), CUTOFF);
  return note('plan', { binding: hash(before.manifest), deployment: dep, witnessContinuity: { status: w.status, head: w.evidence?.head, expiresAt: w.evidence?.expiresAt },
    missionControlConnections: tester, relayEnrollmentFileMatchesConfig: relayFileMatches,
    plannedWindows: { connection: new Date(planned).toISOString(), cutoff: CUTOFF, timeGate: 'a connection ending at the cutoff can be issued from 2026-12-14T00:00:00Z (7-day cap)' },
    ...(await evidence(before)) });
}
async function verifyPhase() {
  const s = rj(ACTIVE);
  requireThat(hash(s.manifest) === journal.stagedBinding && (done('capability') || !FIRST) && done('publish'), 'RENEWAL_VERIFY_PREREQUISITES');
  // Every #130 step's own read-only inspect under the new binding (the same adapters `--plan/--verify` use), reported per step.
  const { createAdapters } = await import(s.adapterModule), adapters = await createAdapters(s), { steps } = await import('../workflow.mjs'), binding = hash(s.manifest);
  const inspected = {};
  for (const step of steps) {
    try { const r = await adapters[step].inspect({ manifest: s.manifest, binding, state: null, idempotencyKey: hash(['tester-1', binding, step]) });
      inspected[step] = r.status === 'MATCH' && r.binding === binding ? 'MATCH' : r.status; }
    catch (e) { inspected[step] = /^[A-Z][A-Z0-9_]+$/.test(e.message) ? e.message : 'UNRESOLVED'; }
  }
  const pendingSteps = Object.entries(inspected).filter(([, v]) => v !== 'MATCH');
  note('verify-inspected', { binding, inspected });
  // The only reading this renewal may not satisfy by itself: readiness reuses the owner's shared provider probe (< 1 h old, no provider call).
  requireThat(pendingSteps.every(([k, v]) => k === 'readiness' && v === 'EXISTING_SHARED_PROVIDER_PROBE_REQUIRED'), 'WORKFLOW_VERIFY_INCOMPLETE');
  let workflow = null;
  if (!pendingSteps.length) { // records the new binding's #130 state (plan mode: inspect only, no step applies)
    const r = spawnSync(s.mac.node, ['--import', 'tsx', `${HERE}/cli.mjs`, '--plan', 'tester-1', ACTIVE], { cwd: `${HERE}/../..`, encoding: 'utf8', timeout: 600000,
      env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'NODE_ENV')), MYEVE_INTEGRATION_OPERATOR: process.env.MYEVE_INTEGRATION_OPERATOR } });
    workflow = JSON.parse((r.stdout.trim() || r.stderr.trim()).split('\n').pop());
    requireThat(workflow.status === 'PLANNED' && workflow.pending.length === 0 && workflow.completed.length === 10, 'WORKFLOW_VERIFY_INCOMPLETE');
  }
  requireThat(await adapters.isolation(s.manifest) === true, 'LIVE_ISOLATION_REQUIRED');
  const denials = await witnessDenials(s);
  const old = { identity: before.manifest.resources.witnessDatabase, adminUrlFile: before.witness.adminUrlFile };
  const after = await evidence(s, FIRST ? [old] : []), base = done('plan');
  const sameDispatch = hash(after.dispatch) === hash(base.dispatch), sameLimits = hash(after.limits) === hash(base.limits), samePeers = hash(after.peers) === hash(base.peers);
  requireThat(sameDispatch && sameLimits && samePeers, 'RENEWAL_SCOPE_EVIDENCE_CHANGED');
  const dep = await deploymentState(s);
  requireThat(dep.deploymentId === done('publish').deploymentId && dep.sourceSha === s.manifest.sourceSha && dep.health === 'ready', 'RENEWAL_DEPLOYMENT_READBACK_REQUIRED');
  const keys = publicKeyFingerprints(s), keysBefore = publicKeyFingerprints(before);
  return note('verify', { inspected, workflow, isolation: true, witnessDenials: denials, deployment: dep, ...after, publicKeys: keys,
    unchanged: { dispatch: sameDispatch, limits: sameLimits, peers: samePeers, publicKeys: hash(keys) === hash(keysBefore) } });
}
/** Public service keys only (fingerprints): the renewal must re-date windows without rotating any key. */
function publicKeyFingerprints(config) {
  const f = config.environment.files, profile = rj(f.profile), enrollment = rj(f.enrollment), runtime = rj(f.runtime), lease = rj(f.mcLease);
  return { buildIssuer: profile.build.issuer.spkiSha256, verifier: profile.verifier.keys.map(k => k.keyId + ':' + sha(k.publicKeyPem).slice(0, 16)),
    factoryResult: runtime.connection.keys.map(k => k.keyId + ':' + sha(k.publicKey).slice(0, 16)), permit: enrollment.permitKeys.map(k => k.keyId.slice(0, 16)),
    relayPermit: lease.relayKey.keyId + ':' + hash(lease.relayKey.jwk).slice(0, 16), confirmation: config.missioncontrol.confirmationInstallation.keys.map(k => k.keyId.slice(0, 16)),
    capabilityDestinations: config.capability.destinations.map(d => d.key_id) };
}
/** The replacement witness login connects only to its own store: refused by the old store, every app and every other database of its project. */
async function witnessDenials(s) {
  if (!FIRST) return null;
  const own = new URL(readFileSync(s.environment.files.witnessRuntimeUrl, 'utf8').trim()), out = {};
  const ownerAdmin = await client(readFileSync(`${S}/jay.app-db-url-unpooled`, 'utf8').trim());
  let names; try { names = (await ownerAdmin.query('SELECT datname FROM pg_database WHERE NOT datistemplate ORDER BY 1')).rows.map(r => r.datname); } finally { await ownerAdmin.end(); }
  const targets = names.filter(n => n !== W.db).map(n => ['owner-project:' + n, (() => { const u = new URL(own.href); u.pathname = '/' + n; return u.href; })()]);
  for (const [name, file] of [['tester-1-app', s.database.urlFile], ['tester-2-app', `${S}/installations/tester-2/app-db-url-unpooled`]]) {
    const u = new URL(readFileSync(file, 'utf8').trim()); u.username = own.username; u.password = own.password; targets.push([name, u.href]);
  }
  for (const [name, url] of targets) {
    const c = new (pg().Client)({ connectionString: url, connectionTimeoutMillis: 60000 });
    try { await c.connect(); out[name] = 'CONNECTED'; } catch (e) { out[name] = e.code ?? 'ERROR'; } finally { await c.end().catch(() => {}); }
  }
  const unexpected = Object.entries(out).filter(([k, v]) => v === 'CONNECTED' && k !== 'owner-project:postgres');
  requireThat(unexpected.length === 0 && Object.entries(out).every(([k, v]) => v === 'CONNECTED' || ['42501', '28P01', '28000', '3D000'].includes(v)), 'WITNESS_LOGIN_NOT_ISOLATED');
  return out;
}

// ---- dispatcher: apply phases hold the shared #130 provisioning lock (owner renewal and provisioning HOLD while it is held)
const PHASES = { 'witness-store': witnessStore, connect: connectPhase, configure: configurePhase, snapshot: snapshotPhase, relay: relayPhase, factory: factoryPhase,
  generate: generatePhase, activate: activatePhase, missioncontrol: missionControlPhase, accounting: accountingPhase, witness: witnessPhase, publish: publishPhase, capability: capabilityPhase };
const LOCK = `${S}/locks/digital-worker-provisioning.lock`;
const [mode, phase] = process.argv.slice(2);
try {
  requireThat(process.env.MYEVE_INTEGRATION_OPERATOR === before.manifest.integrationOwner, 'SOLE_INTEGRATION_OWNER_REQUIRED');
  if (mode === 'plan') await planPhase();
  else if (mode === 'verify') await verifyPhase();
  else {
    requireThat(mode === 'apply' && PHASES[phase], 'USAGE');
    writeFileSync(LOCK, JSON.stringify({ pid: process.pid, host: 'local', installationId: 'tester-1', renewal: R, phase, at: new Date().toISOString() }), { mode: 0o600, flag: 'wx' });
    try { await PHASES[phase](); } finally { (await import('node:fs')).unlinkSync(LOCK); }
  }
} catch (e) {
  const where = String(e?.stack ?? '').split('\n').filter(l => /^\s+at /.test(l)).slice(0, 4).map(l => l.trim().replace(/\(.*\/([^/]+:\d+:\d+)\)/, '($1)'));
  console.error(JSON.stringify({ status: 'BLOCKED', code: /^[A-Z][A-Z0-9_]{1,100}$/.test(e?.message ?? '') ? e.message : 'RENEWAL_OPERATION_UNRESOLVED', pgCode: e?.code, where }));
  process.exitCode = 1;
}
