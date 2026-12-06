// Tester 1 policy/witness correction (MyEveBot #128 7464059242, Jay Option A). No secret is printed or written here.
//   MYEVE_SOURCE_APP=<deployed apps/eve> MYEVE_RECEIPT_DIR=<private 0700 dir> node --import tsx <this> <provisioning.json> --plan | --apply | --recover
// Defect: #130 published the Oct 22 PREPARED_NOT_APPLIED policy (253273c2) over the installed one (52349e39), and the witness
// custodian enrollment was never made. Correction, each phase check-then-act against exact expected rows (idempotent resume):
//   1 app DB   INSERT capability_control.recovery_enrollments(tester-1, hosted owner scope, existing epoch)            additive
//   2 witness  first enrollment + head in the EXISTING store, bound to the installed policy; head = app recoveryHead()    additive
//   3 Vercel   exactly 3 production rows (policy, policy sha, witness installation digest), existing types preserved
//   4 Vercel   ONE same-source redeploy of the pinned deployment; intent persisted first; a lost response never redeploys again
//   5 readback runtime-path witness head, restricted-role isolation, policy agreement (accounting = capability), lineage
//   6 custody  corrected #130 inputs written beside the retained originals; originals and rollback backup marked superseded
// --plan and --recover are read-only. Ledger, Tester 2, grants, credentials and the old values are never changed or deleted.
import { existsSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { parseEnv } from 'node:util';
const need = k => { const v = process.env[k]; if (!v) throw Error('ENV_REQUIRED ' + k); return v; };
const APP = need('MYEVE_SOURCE_APP'), OUT = need('MYEVE_RECEIPT_DIR'), [, , configPath, mode] = process.argv;
if (!['--plan', '--apply', '--recover'].includes(mode)) throw Error('USAGE: <provisioning.json> --plan|--apply|--recover');
const pg = createRequire(import.meta.url)('pg');
const G = await import('./guard.mjs');
const { secretFile, databaseIdentity } = await import('../postgres.mjs');
const { vercelClient, deploymentSourceSha } = await import('../hooks/publication.mjs');
const { externalAlphaPolicy } = await import(APP + '/lib/external-alpha/policy.ts');
const { digest } = await import(APP + '/lib/engineering/contract.ts');
const { capabilityConfiguration } = await import(APP + '/lib/capability-control/runtime.ts');
const RW = await import(APP + '/../../packages/capability-enforcement/src/recovery-witness.ts');
const { configuredRecoveryWitness } = RW;

export const PINS = Object.freeze({
  installedPolicySha256: '52349e39bcee2e8e0fe295f053f20537b94827905f98eef7f74db21840b625f3',
  stalePolicySha256: '253273c289e21333923f8ada03119168ad8ee57db1fad6ca1cc5ad8d42e487c7',
  installedCohort: '992acef3-f7f8-405e-8bc0-c9aa4eec56f4',
  custodyPolicyFile: process.env.HOME + '/Myeve/output/mission-control-20261011/limited-beta-prep-20261020/private-identities/policy-slot1.json',
  beforeDeployment: 'dpl_G5DB4tYzyLg18b6q2976YsRpaKzZ', sourceSha: '9fd0a6fe91938a45815aabc43b028a3417e5fde9',
  organizationId: 'myeve-hosted-tester-1', runtimeWitnessRole: 'capwit_rt_tester_1',
  keys: ['MYEVE_EXTERNAL_ALPHA_POLICY', 'MYEVE_EXTERNAL_ALPHA_POLICY_SHA256', 'MYEVE_CAPABILITY_RECOVERY_WITNESS_INSTALLATION_DIGEST'],
});
const sha = x => createHash('sha256').update(typeof x === 'string' ? x : JSON.stringify(x)).digest('hex');
const c = JSON.parse(readFileSync(configPath, 'utf8')), target = G.verifyTester1Config(c), m = c.manifest; // before any connection
const files = c.environment.files, T = c.stateDirectory.replace(/\/state\/provisioning$/, '');
const read = f => readFileSync(f, 'utf8').trim();
const journalFile = `${OUT}/policy-witness-correction-journal.json`, intentFile = `${OUT}/policy-witness-correction-redeploy-intent.json`;
const receiptFile = `${OUT}/policy-witness-correction-receipt.json`;
const journal = existsSync(journalFile) ? JSON.parse(readFileSync(journalFile, 'utf8')) : { phases: {} };
const note = (phase, value) => { journal.phases[phase] = { at: new Date().toISOString(), ...value }; writeFileSync(journalFile, JSON.stringify(journal, null, 2) + '\n', { mode: 0o600 }); };
const req = (ok, code) => { if (!ok) throw Error(code); };

// ---- inputs (custody files; values never printed) ----
const custodyRaw = readFileSync(PINS.custodyPolicyFile, 'utf8').trim();
const custody = JSON.parse(custodyRaw);
req(digest(custody) === PINS.installedPolicySha256, 'CUSTODY_POLICY_DIGEST_MISMATCH');
const stage = Object.fromEntries(JSON.parse(readFileSync(`${T}/state/environment-stage.json`, 'utf8')).map(e => [e.key, e.value]));
const baseEnv = { ...parseEnv(readFileSync(c.existingEnvironmentFile, 'utf8')), ...stage, VERCEL: '1', VERCEL_ENV: 'production', VERCEL_PROJECT_ID: m.projectId };
const witnessEnv = configuredRecoveryWitness(baseEnv); // existing witness identity: URL, enrollment, epoch, qualification digest
req(witnessEnv?.kind === 'postgres' && databaseIdentity(witnessEnv.databaseUrl) === m.resources.witnessDatabase, 'WITNESS_IDENTITY_MISMATCH');
req(witnessEnv.epoch === read(files.recoveryEpoch) && witnessEnv.enrollmentId === read(files.witnessEnrollment)
  && witnessEnv.qualificationDigest === read(files.witnessQualificationDigest), 'WITNESS_CUSTODY_MISMATCH');
req(decodeURIComponent(new URL(witnessEnv.databaseUrl).username) === PINS.runtimeWitnessRole, 'WITNESS_RUNTIME_ROLE_MISMATCH');
const installed = externalAlphaPolicy({ ...baseEnv, MYEVE_EXTERNAL_ALPHA_POLICY: custodyRaw, MYEVE_EXTERNAL_ALPHA_POLICY_SHA256: PINS.installedPolicySha256 });
req(installed && digest(installed) === PINS.installedPolicySha256 && installed.cohortId === PINS.installedCohort && installed.ownerId === m.ownerId, 'INSTALLED_POLICY_INVALID');
const installationDigestFor = p => digest({ schema: 'myeve-hosted-capability-installation/v1', installationId: baseEnv.MYEVE_CAPABILITY_INSTALLATION_ID,
  origin: baseEnv.MYEVE_CAPABILITY_ORIGIN, ownerId: p.ownerId, projectId: p.projectId, policyDigest: digest(p),
  sourceDigest: p.sourceDigest, factoryVersion: p.factoryVersion, mode: baseEnv.MYEVE_MISSIONCONTROL_MODE });
const newInstallationDigest = installationDigestFor(installed);
const corrected = { MYEVE_EXTERNAL_ALPHA_POLICY: custodyRaw, MYEVE_EXTERNAL_ALPHA_POLICY_SHA256: PINS.installedPolicySha256,
  MYEVE_CAPABILITY_RECOVERY_WITNESS_INSTALLATION_DIGEST: newInstallationDigest };
const correctedEnv = { ...baseEnv, ...corrected };
capabilityConfiguration(correctedEnv); // throws unless capability control accepts the installed policy
const witness = configuredRecoveryWitness(correctedEnv);
const capOwner = c.capability?.binding?.ownerScope ?? `myeve.hosted:${m.installationId}:${m.ownerId}`;
const scope = { ownerId: capOwner, organizationId: PINS.organizationId, installationId: baseEnv.MYEVE_CAPABILITY_INSTALLATION_ID };
const expiresAt = JSON.parse(readFileSync(`${T}/state/witness-qualification.json`, 'utf8')).expiresAt;
req(scope.installationId === m.installationId && !Number.isNaN(Date.parse(expiresAt)), 'WITNESS_SCOPE_INPUTS');
const marker = 'myeve-tester1-policy-witness-correction:' + sha(PINS.keys.map(k => [k, sha(corrected[k])]));

// ---- live readers ----
const connect = async url => { const d = new pg.Client({ connectionString: url, connectionTimeoutMillis: 30000 }); await d.connect(); return d; };
const appUrl = G.verifyTester1Url(await secretFile(c.database.urlFile), target);
const witnessAdminUrl = await secretFile(`${T}/db/witness-admin-url`);
req(databaseIdentity(witnessAdminUrl) === m.resources.witnessDatabase, 'WITNESS_ADMIN_TARGET_REQUIRED');
async function appState(d) {
  const [p] = (await d.query('SELECT policy_sha256, policy FROM external_alpha_policy WHERE singleton')).rows;
  const allowances = (await d.query('SELECT DISTINCT policy_sha256 FROM external_alpha_allowance')).rows.map(r => r.policy_sha256);
  const [inst] = (await d.query('SELECT organization_id, active FROM capability_control.installations WHERE id=$1', [scope.installationId])).rows;
  const [owner] = (await d.query('SELECT revision FROM capability_control.owner_state WHERE installation_id=$1 AND owner_id=$2', [scope.installationId, scope.ownerId])).rows;
  const enrollments = (await d.query('SELECT epoch FROM capability_control.recovery_enrollments WHERE installation_id=$1 AND owner_id=$2', [scope.installationId, scope.ownerId])).rows;
  return { policySha256: p?.policy_sha256, policyEqualsCustody: digest(p?.policy) === digest(custody), // canonical digest; jsonb key order differs from the file
    allowancePolicies: allowances, organization: inst?.organization_id, active: inst?.active, ownerRevision: owner ? Number(owner.revision) : null,
    enrollmentEpochs: enrollments.map(r => r.epoch) };
}
const enrollmentRow = () => [witness.enrollmentId, scope.organizationId, scope.installationId, scope.ownerId, witness.epoch,
  PINS.runtimeWitnessRole, witness.qualificationDigest, newInstallationDigest];
async function witnessState(d) {
  const e = (await d.query(`SELECT enrollment_id,organization_id,installation_id,owner_id,epoch,runtime_role::text,qualification_digest,installation_digest,expires_at
    FROM capability_witness.enrollments WHERE installation_id=$1 AND owner_id=$2`, [scope.installationId, scope.ownerId])).rows;
  const h = (await d.query('SELECT revision,digest FROM capability_witness.heads WHERE installation_id=$1 AND owner_id=$2', [scope.installationId, scope.ownerId])).rows;
  const all = (await d.query('SELECT count(*)::int n FROM capability_witness.enrollments')).rows[0].n;
  const [role] = (await d.query(`SELECT rolsuper, rolcreatedb, rolcreaterole, rolbypassrls,
     has_table_privilege(rolname,'capability_witness.enrollments','SELECT,INSERT,UPDATE,DELETE') OR has_table_privilege(rolname,'capability_witness.heads','SELECT,INSERT,UPDATE,DELETE') AS table_rights,
     (SELECT array_agg(datname::text ORDER BY datname) FROM pg_database WHERE has_database_privilege(r.rolname, datname, 'CONNECT') AND NOT datistemplate) AS connectable
     FROM pg_roles r WHERE rolname=$1`, [PINS.runtimeWitnessRole])).rows;
  const fns = (await d.query(`SELECT proname::text FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='capability_witness' AND prosecdef ORDER BY 1`)).rows.map(r => r.proname);
  return { enrollment: e.map(r => ({ ...r, expires_at: r.expires_at.toISOString() })), head: h.map(r => ({ revision: Number(r.revision), digest: r.digest })),
    totalEnrollments: all, runtimeRole: role, definerFunctions: fns };
}
const enrollmentMatches = row => row && JSON.stringify([row.enrollment_id, row.organization_id, row.installation_id, row.owner_id, row.epoch, row.runtime_role,
  row.qualification_digest, row.installation_digest]) === JSON.stringify(enrollmentRow()) && Date.parse(row.expires_at) === Date.parse(expiresAt);
// The #130 custody token now answers 403; the operator's existing Vercel CLI login is passed as a private 0600 file instead.
const pub = { ...c.publication, tokenFile: process.env.MYEVE_VERCEL_TOKEN_FILE ?? c.publication.tokenFile };
const client = vercelClient(pub);
const production = rows => rows.filter(r => (Array.isArray(r.target) ? r.target : [r.target]).includes('production') && !r.gitBranch);
async function envState() {
  const rows = production(await client.list(m.projectId));
  return Object.fromEntries(await Promise.all(PINS.keys.map(async k => {
    const found = rows.filter(r => r.key === k);
    if (found.length !== 1 || found[0].target.length !== 1 || found[0].customEnvironmentIds?.length) return [k, { state: 'AMBIGUOUS', count: found.length }];
    const r = found[0], value = r.type === 'sensitive' ? undefined : (r.decrypted === false ? (await client.get(m.projectId, r.id))?.value : r.value);
    const stale = { MYEVE_EXTERNAL_ALPHA_POLICY: v => v !== undefined && digest(JSON.parse(v)) === PINS.stalePolicySha256,
      MYEVE_EXTERNAL_ALPHA_POLICY_SHA256: v => v === PINS.stalePolicySha256,
      MYEVE_CAPABILITY_RECOVERY_WITNESS_INSTALLATION_DIGEST: v => v === read(files.witnessInstallationDigest) }[k];
    const state = value !== undefined ? (value === corrected[k] ? 'CORRECTED' : stale(value) ? 'STALE' : 'DRIFT')
      : r.comment === marker ? 'CORRECTED' : /^myeve-provisioning:/.test(r.comment ?? '') ? 'STALE' : 'DRIFT';
    return [k, { state, id: r.id, type: r.type, updatedAt: r.updatedAt, valueSha256: value === undefined ? null : sha(value) }];
  })));
}
async function deploymentState() {
  const alias = await client.alias(m.origin); req(alias.projectId === m.projectId, 'VERCEL_ALIAS_PROJECT_MISMATCH');
  const d = await client.deployment(alias.deploymentId);
  return { deploymentId: d.id ?? d.uid, readyState: d.readyState, createdAt: d.createdAt, sourceSha: await deploymentSourceSha(client, d, m.projectId, pub.sourceAttestations) };
}
async function deploymentsSince(ms) {
  const url = new URL('https://api.vercel.com/v6/deployments');
  for (const [k, v] of Object.entries({ projectId: m.projectId, target: 'production', since: String(ms), limit: '10', teamId: pub.teamId })) url.searchParams.set(k, v);
  const r = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30000), headers: { authorization: 'Bearer ' + await secretFile(pub.tokenFile) } });
  req(r.ok, 'VERCEL_OPERATION_UNRESOLVED'); return (await r.json()).deployments.map(x => ({ id: x.uid, state: x.state ?? x.readyState, createdAt: x.created }));
}
async function readbackWitness(head) {
  const out = {};
  try { await RW.assertRecoveryHead(witness, head); out.runtimeHeadMatches = true; } catch (e) { out.runtimeHeadMatches = String(e.message); }
  try { await RW.assertRecoveryHead({ ...witness, installationDigest: read(files.witnessInstallationDigest) }, head); out.staleBindingRefused = false; }
  catch { out.staleBindingRefused = true; }
  const r = await connect(witness.databaseUrl);
  try { await r.query('SELECT 1 FROM capability_witness.enrollments LIMIT 1'); out.runtimeTableReadDenied = false; }
  catch (e) { out.runtimeTableReadDenied = /permission denied/.test(e.message); } finally { await r.end(); }
  await RW.closeRecoveryWitnessDatabases?.();
  return out;
}
async function snapshot() {
  const a = await connect(appUrl), w = await connect(witnessAdminUrl);
  try {
    await a.query('BEGIN READ ONLY'); await w.query('BEGIN READ ONLY');
    const app = await appState(a), wit = await witnessState(w);
    const head = app.enrollmentEpochs.length ? await RW.recoveryHead(a, scope, witness) : null;
    return { app, witness: wit, head, env: await envState(), deployment: await deploymentState() };
  } finally { await a.query('ROLLBACK').catch(() => {}); await w.query('ROLLBACK').catch(() => {}); await a.end(); await w.end(); }
}
const summary = s => ({ expectedEnrollment: Object.fromEntries(['enrollment_id','organization_id','installation_id','owner_id','epoch','runtime_role','qualification_digest','installation_digest'].map((k, i) => [k, enrollmentRow()[i]]).concat([['expires_at', expiresAt]])),
  installationDigest: { stale: read(files.witnessInstallationDigest).slice(0, 16), corrected: newInstallationDigest.slice(0, 16) },
  scope: { ...scope, ownerId: scope.ownerId.replace(m.ownerId, m.ownerId.slice(0, 8) + '…') }, expiresAt,
  app: { ...s.app, policySha256: s.app.policySha256?.slice(0, 16), allowancePolicies: s.app.allowancePolicies.map(x => x.slice(0, 16)) },
  witness: { ...s.witness, enrollment: s.witness.enrollment.map(e => ({ matchesExpected: enrollmentMatches(e) })) },
  head: s.head && { revision: s.head.revision, digest: s.head.digest.slice(0, 16) },
  env: Object.fromEntries(Object.entries(s.env).map(([k, v]) => [k, { state: v.state, type: v.type }])), deployment: s.deployment });

// ---- preconditions common to all modes ----
const s0 = await snapshot();
req(s0.app.policySha256 === PINS.installedPolicySha256 && s0.app.policyEqualsCustody && s0.app.allowancePolicies.every(p => p === PINS.installedPolicySha256), 'ACCOUNTING_POLICY_NOT_CANONICAL');
req(s0.app.organization === scope.organizationId && s0.app.active === true && s0.app.ownerRevision >= 1, 'CAPABILITY_INSTALLATION_REQUIRED');
req(['advance_head', 'assert_enrollment', 'read_head'].every(f => s0.witness.definerFunctions.includes(f)), 'WITNESS_SCHEMA_REQUIRED');
req(s0.witness.runtimeRole && !s0.witness.runtimeRole.rolsuper && !s0.witness.runtimeRole.rolbypassrls && !s0.witness.runtimeRole.table_rights, 'WITNESS_RUNTIME_ROLE_NOT_RESTRICTED');
req(Object.values(s0.env).every(v => ['STALE', 'CORRECTED'].includes(v.state)), 'ENVIRONMENT_DRIFT');
console.log(JSON.stringify({ mode, before: summary(s0) }, null, 1));
if (mode !== '--apply') process.exit(0);

// ---- apply: phase 1 app enrollment (additive) ----
req(s0.app.enrollmentEpochs.length === 0 || (s0.app.enrollmentEpochs.length === 1 && s0.app.enrollmentEpochs[0] === witness.epoch), 'APP_ENROLLMENT_DRIFT');
if (s0.app.enrollmentEpochs.length === 0) {
  const a = await connect(appUrl);
  try { await a.query('BEGIN'); await a.query('INSERT INTO capability_control.recovery_enrollments(installation_id,owner_id,epoch) VALUES($1,$2,$3)', [scope.installationId, scope.ownerId, witness.epoch]); await a.query('COMMIT'); }
  catch (e) { await a.query('ROLLBACK').catch(() => {}); throw e; } finally { await a.end(); }
}
note('1-app-enrollment', { epoch: witness.epoch });
// ---- phase 2 witness enrollment + head (first and only, existing store) ----
const s1 = await snapshot();
req(s1.head && s1.app.enrollmentEpochs[0] === witness.epoch, 'APP_HEAD_REQUIRED');
if (s1.witness.enrollment.length === 0) {
  req(s1.witness.head.length === 0, 'WITNESS_HEAD_WITHOUT_ENROLLMENT');
  const w = await connect(witnessAdminUrl);
  try {
    await w.query('BEGIN');
    await w.query('INSERT INTO capability_witness.enrollments VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::timestamptz)', [...enrollmentRow(), expiresAt]);
    await w.query('INSERT INTO capability_witness.heads VALUES($1,$2,$3,$4,$5,$6)', [witness.enrollmentId, scope.organizationId, scope.installationId, scope.ownerId, s1.head.revision, s1.head.digest]);
    await w.query('COMMIT');
  } catch (e) { await w.query('ROLLBACK').catch(() => {}); throw e; } finally { await w.end(); }
} else req(s1.witness.enrollment.length === 1 && enrollmentMatches(s1.witness.enrollment[0]), 'WITNESS_ENROLLMENT_DRIFT');
const s2 = await snapshot();
req(s2.witness.head.length === 1 && s2.witness.head[0].revision === s2.head.revision && s2.witness.head[0].digest === s2.head.digest, 'WITNESS_HEAD_DRIFT');
const witnessReadback = await readbackWitness(s2.head);
req(witnessReadback.runtimeHeadMatches === true && witnessReadback.staleBindingRefused && witnessReadback.runtimeTableReadDenied, 'WITNESS_READBACK_FAILED');
note('2-witness-enrollment', { head: { revision: s2.head.revision, digest: s2.head.digest }, witnessReadback });
// ---- phase 3 env rows (types preserved) ----
const upserts = PINS.keys.filter(k => s2.env[k].state === 'STALE').map(k => ({ key: k, value: corrected[k], type: s2.env[k].type, target: ['production'], comment: marker }));
if (upserts.length) await client.upsert(m.projectId, upserts);
const s3env = await envState();
req(PINS.keys.every(k => s3env[k].state === 'CORRECTED' && s3env[k].type === s2.env[k].type), 'ENVIRONMENT_WRITE_READBACK_REQUIRED');
note('3-environment', { rows: Object.fromEntries(PINS.keys.map(k => [k, { type: s3env[k].type, id: s3env[k].id }])) });
// ---- phase 4 one same-source redeploy, lost-response safe ----
let dep = await deploymentState();
if (!existsSync(intentFile)) {
  req(dep.deploymentId === PINS.beforeDeployment && dep.readyState === 'READY' && dep.sourceSha === PINS.sourceSha, 'CURRENT_DEPLOYMENT_PIN');
  writeFileSync(intentFile, JSON.stringify({ before: PINS.beforeDeployment, at: Date.now(), marker }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
  await client.redeploy(PINS.beforeDeployment);
} else {
  const intent = JSON.parse(readFileSync(intentFile, 'utf8'));
  if (dep.deploymentId === intent.before) {
    const since = await deploymentsSince(intent.at);
    throw Error(since.length ? 'REDEPLOY_IN_FLIGHT: rerun --apply after it settles; no second redeploy' : 'REDEPLOY_UNRESOLVED: no deployment after intent; operator decision required, nothing redeployed');
  }
}
dep = await deploymentState();
req(dep.deploymentId !== PINS.beforeDeployment && dep.readyState === 'READY' && dep.sourceSha === PINS.sourceSha, 'REDEPLOY_READBACK_REQUIRED');
note('4-redeploy', { deployment: dep });
// ---- phase 5 custody: supersede, never overwrite ----
const stamp = '20261206';
const alphaFile = `${T}/state/alpha-policy.installed-${stamp}.json`, digestFile = `${T}/state/witness-installation-digest.installed-${stamp}`;
if (!existsSync(alphaFile)) writeFileSync(alphaFile, custodyRaw + '\n', { mode: 0o600, flag: 'wx' });
if (!existsSync(digestFile)) writeFileSync(digestFile, newInstallationDigest + '\n', { mode: 0o600, flag: 'wx' });
const backupConfig = configPath.replace(/\.json$/, `.before-correction-${stamp}.json`);
if (!existsSync(backupConfig)) copyFileSync(configPath, backupConfig);
const next = JSON.parse(readFileSync(configPath, 'utf8'));
next.environment.files.alphaPolicy = alphaFile; next.environment.files.witnessInstallationDigest = digestFile;
writeFileSync(configPath, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
const superseded = `${T}/state/SUPERSEDED-${stamp}.json`;
if (!existsSync(superseded)) writeFileSync(superseded, JSON.stringify({ reason: 'MyEveBot #128 7463830464: Oct 22 PREPARED_NOT_APPLIED policy published by #130',
  retainedNotUsed: { 'existing.env': PINS.keys.slice(0, 2), 'state/alpha-policy.json': 'stale 253273c2', 'state/witness-installation-digest': 'stale',
    'state/provisioning/tester-1.environment-before.json': 'MYEVE_EXTERNAL_ALPHA_POLICY(_SHA256) entries hold the stale value; never republish them' },
  supersededBy: { alphaPolicy: alphaFile, witnessInstallationDigest: digestFile, receipt: receiptFile } }, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
const after = await snapshot();
writeFileSync(receiptFile, JSON.stringify({ state: 'APPLIED', at: new Date().toISOString(), pins: PINS, scope, expiresAt, newInstallationDigest, marker,
  before: summary(s0), after: summary(after), witnessReadback, phases: journal.phases }, null, 2) + '\n', { mode: 0o600 });
console.log(JSON.stringify({ state: 'APPLIED', after: summary(after), witnessReadback }, null, 1));
