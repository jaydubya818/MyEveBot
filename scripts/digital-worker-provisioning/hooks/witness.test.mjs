// Witness enrollment step (MyEveBot #128 increment 2) on real disposable PostgreSQL. Needs MYEVE_PROVISION_TEST_DATABASE (localhost superuser).
// Run: MYEVE_PROVISION_TEST_DATABASE=postgres://postgres@127.0.0.1:PORT/postgres node --import tsx --test scripts/digital-worker-provisioning/hooks/witness.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { witnessHook } from './witness.mjs';
import { databaseIdentity } from '../postgres.mjs';

const ADMIN = process.env.MYEVE_PROVISION_TEST_DATABASE;
const pg = createRequire(import.meta.url)('pg');
const RW = await import(new URL('../../../packages/capability-enforcement/src/recovery-witness.ts', import.meta.url).href);
const SQL = readFileSync(new URL('../../../docs/capability-control/independent-witness.sql', import.meta.url), 'utf8');
const sha = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const DIGEST = sha('installed-policy-binding'), STALE = sha('prepared-policy-binding');

async function fixture(t) {
  assert.ok(ADMIN && ['127.0.0.1', 'localhost'].includes(new URL(ADMIN).hostname), 'MYEVE_PROVISION_TEST_DATABASE must be localhost');
  const tag = randomUUID().replaceAll('-', '').slice(0, 10), pw = randomUUID(), role = `wt_rt_${tag}`;
  const url = (db, user, pass) => { const u = new URL(ADMIN); u.pathname = '/' + db; if (user) { u.username = user; u.password = pass; } return u.href; };
  const admin = new pg.Client({ connectionString: ADMIN }); await admin.connect();
  const dbs = [`wt_app_${tag}`, `wt_wit_${tag}`, `wt_wit2_${tag}`];
  await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${pw}'`);
  for (const d of dbs) await admin.query(`CREATE DATABASE ${d}`);
  t.after(async () => { await RW.closeRecoveryWitnessDatabases?.(); for (const d of dbs) await admin.query(`DROP DATABASE IF EXISTS ${d} WITH (FORCE)`); await admin.query(`DROP ROLE IF EXISTS ${role}`); await admin.end(); });
  const run = async (db, sql, p) => { const c = new pg.Client({ connectionString: url(db) }); await c.connect(); try { return (await c.query(sql, p)).rows; } finally { await c.end(); } };
  for (const d of dbs.slice(1)) {
    await run(d, SQL);
    await run(d, `GRANT CONNECT ON DATABASE ${d} TO ${role}; GRANT USAGE ON SCHEMA capability_witness TO ${role};
      GRANT EXECUTE ON FUNCTION capability_witness.read_head(text,text,text,text,text,text,text), capability_witness.advance_head(text,text,text,text,text,text,text,bigint,text,bigint,text) TO ${role}`);
  }
  const ownerId = randomUUID(), scopeOwner = `myeve.hosted:tester-1:${ownerId}`;
  await run(dbs[0], `CREATE SCHEMA capability_control; CREATE TABLE capability_control.owner_state(installation_id text, owner_id text, revision bigint NOT NULL DEFAULT 1, PRIMARY KEY(installation_id,owner_id));
    CREATE TABLE capability_control.recovery_enrollments(installation_id text NOT NULL, owner_id text NOT NULL, epoch text NOT NULL, PRIMARY KEY(installation_id,owner_id),
      FOREIGN KEY(installation_id,owner_id) REFERENCES capability_control.owner_state)`);
  await run(dbs[0], 'INSERT INTO capability_control.owner_state VALUES($1,$2,1)', ['tester-1', scopeOwner]);
  const dir = mkdtempSync(join(tmpdir(), 'wt-')), file = (name, v) => { const p = join(dir, name); writeFileSync(p, v, { mode: 0o600 }); return p; };
  const files = { alphaPolicy: file('policy', '{}'), appDirectUrl: file('appdirect', url(dbs[0])), witnessInstallationDigest: file('wid', DIGEST),
    witnessRuntimeUrl: file('wrt', url(dbs[1], role, pw)), witnessEnrollment: file('weid', 'tester-1-witness-a'), recoveryEpoch: file('epoch', 'witness-tester-1-epoch'),
    witnessQualificationDigest: file('wq', sha('qualification-a')) };
  const authorizedUntil = new Date(Date.now() + 3 * 86400e3).toISOString();
  const config = { manifest: { installationId: 'tester-1', role: 'TESTER', ownerId, projectId: 'prj_fixture', sourceSha: 'a'.repeat(40),
      resources: { appDatabase: databaseIdentity(url(dbs[0])), witnessDatabase: databaseIdentity(url(dbs[1])) } },
    environment: { files }, capability: { organizationId: 'org-fixture', authorizedUntil }, database: { urlFile: file('appadmin', url(dbs[0])) },
    witness: { adminUrlFile: file('wadmin', url(dbs[1])), qualificationFile: file('qual', JSON.stringify({ installationId: 'tester-1', expiresAt: new Date(Date.now() + 86400e3).toISOString() })) } };
  const recovery = { assertRecoveryHead: RW.assertRecoveryHead,
    recoveryHead: async (c, scope, w) => { const rows = (await c.query('SELECT * FROM capability_control.recovery_enrollments ORDER BY 1,2')).rows;
      const [s] = (await c.query('SELECT revision FROM capability_control.owner_state WHERE installation_id=$1 AND owner_id=$2', [scope.installationId, scope.ownerId])).rows;
      return { schema: 'capability-control.recovery-head.v1', ...scope, epoch: w.epoch, revision: Number(s.revision), digest: sha(rows) }; } };
  let policyBinding = { installationDigest: DIGEST };
  const hook = (c = config) => witnessHook(c, { recovery, canonical: async () => { if (policyBinding instanceof Error) throw policyBinding; return policyBinding; } });
  const counts = async (db = dbs[1]) => (await run(db, 'SELECT (SELECT count(*) FROM capability_witness.enrollments)::int e, (SELECT count(*) FROM capability_witness.heads)::int h'))[0];
  const appRows = async () => (await run(dbs[0], 'SELECT epoch FROM capability_control.recovery_enrollments')).map(r => r.epoch);
  return { config, files, file, dbs, run, url, role, pw, hook, counts, appRows, scopeOwner, setBinding: b => { policyBinding = b; } };
}

test('enrolls once from the canonical binding, reads back through the runtime path, and re-apply is a no-op', async t => {
  const f = await fixture(t);
  assert.equal((await f.hook().inspect()).status, 'MISSING');
  await f.hook().ensure();
  const r = await f.hook().inspect();
  assert.equal(r.status, 'MATCH'); assert.equal(r.evidence.installationDigest, DIGEST); assert.equal(r.authorityExpanded, false);
  await f.hook().ensure();
  assert.deepEqual([await f.counts(), await f.appRows()], [{ e: 1, h: 1 }, ['witness-tester-1-epoch']]);
});
test('Tester 1 defect: a stale (non-canonical) policy is refused before ANY app or witness write', async t => {
  const f = await fixture(t);
  f.setBinding(Object.assign(new Error('TESTER_POLICY_NOT_INSTALLED_POLICY'), { code: 'TESTER_POLICY_NOT_INSTALLED_POLICY' }));
  await assert.rejects(f.hook().ensure(), /TESTER_POLICY_NOT_INSTALLED_POLICY/);
  assert.deepEqual([await f.counts(), await f.appRows()], [{ e: 0, h: 0 }, []]);
});
test('resumes after an interruption between the app enrollment and the witness enrollment', async t => {
  const f = await fixture(t);
  await f.run(f.dbs[0], 'INSERT INTO capability_control.recovery_enrollments VALUES($1,$2,$3)', ['tester-1', f.scopeOwner, 'witness-tester-1-epoch']);
  assert.equal((await f.hook().inspect()).status, 'MISSING');
  await f.hook().ensure();
  assert.equal((await f.hook().inspect()).status, 'MATCH');
});
test('an existing enrollment bound to another policy is DRIFT: nothing is written and nothing is overwritten', async t => {
  const f = await fixture(t);
  await f.run(f.dbs[1], "INSERT INTO capability_witness.enrollments VALUES($1,$2,$3,$4,$5,$6,$7,$8,now()+interval '1 day')",
    ['tester-1-witness-a', 'org-fixture', 'tester-1', f.scopeOwner, 'witness-tester-1-epoch', f.role, sha('qualification-a'), STALE]);
  await assert.rejects(f.hook().ensure(), /WITNESS_ENROLLMENT_DRIFT/);
  assert.deepEqual(await f.appRows(), []);
  assert.equal((await f.run(f.dbs[1], 'SELECT installation_digest FROM capability_witness.enrollments'))[0].installation_digest, STALE);
});
test('renewal/replacement: a manifest revision naming a new store enrolls there with a later expiry; the old store is untouched', async t => {
  const f = await fixture(t);
  await f.hook().ensure();
  const old = await f.run(f.dbs[1], 'SELECT * FROM capability_witness.enrollments');
  const renewed = structuredClone(f.config);
  renewed.manifest.resources.witnessDatabase = databaseIdentity(f.url(f.dbs[2]));
  renewed.environment.files = { ...f.files, witnessRuntimeUrl: f.file('wrt2', f.url(f.dbs[2], f.role, f.pw)), witnessEnrollment: f.file('weid2', 'tester-1-witness-b'),
    witnessQualificationDigest: f.file('wq2', sha('qualification-b')) };
  renewed.capability.authorizedUntil = new Date(Date.now() + 10 * 86400e3).toISOString();
  renewed.witness = { adminUrlFile: f.file('wadmin2', f.url(f.dbs[2])), qualificationFile: f.file('qual2', JSON.stringify({ installationId: 'tester-1', expiresAt: new Date(Date.now() + 9 * 86400e3).toISOString() })) };
  await f.hook(renewed).ensure();
  assert.equal((await f.hook(renewed).inspect()).status, 'MATCH');
  assert.deepEqual(await f.counts(f.dbs[2]), { e: 1, h: 1 });
  assert.deepEqual(await f.run(f.dbs[1], 'SELECT * FROM capability_witness.enrollments'), old);
  assert.deepEqual(await f.appRows(), ['witness-tester-1-epoch']); // same epoch: the app enrollment row is unchanged
});
test('refuses an expired or over-authorized qualification and an over-privileged runtime role', async t => {
  const f = await fixture(t);
  writeFileSync(f.config.witness.qualificationFile, JSON.stringify({ installationId: 'tester-1', expiresAt: new Date(Date.now() - 1000).toISOString() }));
  await assert.rejects(f.hook().ensure(), /WITNESS_QUALIFICATION_NOT_CURRENT/);
  writeFileSync(f.config.witness.qualificationFile, JSON.stringify({ installationId: 'tester-1', expiresAt: new Date(Date.now() + 5 * 86400e3).toISOString() }));
  await assert.rejects(f.hook().ensure(), /WITNESS_QUALIFICATION_NOT_CURRENT/);
  writeFileSync(f.config.witness.qualificationFile, JSON.stringify({ installationId: 'tester-1', expiresAt: new Date(Date.now() + 86400e3).toISOString() }));
  await f.run(f.dbs[1], `GRANT SELECT ON capability_witness.enrollments TO ${f.role}`);
  await assert.rejects(f.hook().ensure(), /WITNESS_RUNTIME_ROLE_NOT_RESTRICTED/);
  assert.deepEqual([await f.counts(), await f.appRows()], [{ e: 0, h: 0 }, []]);
});
test('renewal with a planned head: the one replacement store is seeded with the exact head of the not-yet-committed re-date', async t => {
  const f = await fixture(t);
  await f.run(f.dbs[0], 'CREATE TABLE capability_control.evidence(installation_id text, owner_id text, expires_at timestamptz)');
  await f.run(f.dbs[0], "INSERT INTO capability_control.evidence VALUES('tester-1',$1,'2026-12-12T21:38:18Z')", [f.scopeOwner]);
  const recovery = { assertRecoveryHead: RW.assertRecoveryHead,
    recoveryHead: async (c, scope, w) => { const rows = (await c.query('SELECT epoch FROM capability_control.recovery_enrollments ORDER BY 1')).rows,
      ev = (await c.query('SELECT expires_at FROM capability_control.evidence')).rows.map(r => r.expires_at.toISOString());
      const [s] = (await c.query('SELECT revision FROM capability_control.owner_state WHERE installation_id=$1 AND owner_id=$2', [scope.installationId, scope.ownerId])).rows;
      return { schema: 'capability-control.recovery-head.v1', ...scope, epoch: w.epoch, revision: Number(s.revision), digest: sha([rows, ev]) }; } };
  const hook = c => witnessHook(c, { recovery, canonical: async () => ({ installationDigest: DIGEST }) });
  await hook(f.config).ensure();
  const before = (await hook(f.config).inspect()).evidence.head;
  const renewed = structuredClone(f.config);
  renewed.manifest.resources.witnessDatabase = databaseIdentity(f.url(f.dbs[2]));
  renewed.environment.files = { ...f.files, witnessRuntimeUrl: f.file('wrt2', f.url(f.dbs[2], f.role, f.pw)), witnessEnrollment: f.file('weid2', 'tester-1-witness-b'),
    witnessQualificationDigest: f.file('wq2', sha('qualification-b')) };
  renewed.capability.authorizedUntil = new Date(Date.now() + 10 * 86400e3).toISOString();
  renewed.witness = { adminUrlFile: f.file('wadmin2', f.url(f.dbs[2])), qualificationFile: f.file('qual2', JSON.stringify({ installationId: 'tester-1', expiresAt: renewed.capability.authorizedUntil })) };
  // Predict inside a rolled-back transaction, exactly as the renewal does.
  const c = new pg.Client({ connectionString: f.url(f.dbs[0]) }); await c.connect();
  const scope = { ownerId: f.scopeOwner, organizationId: 'org-fixture', installationId: 'tester-1' }, w = { epoch: 'witness-tester-1-epoch' };
  let planned;
  try { await c.query('BEGIN'); await c.query("UPDATE capability_control.evidence SET expires_at='2026-12-21T00:00:00Z'"); planned = await recovery.recoveryHead(c, scope, w); await c.query('ROLLBACK'); }
  finally { await c.end(); }
  assert.notEqual(planned.digest, before.digest); assert.equal(planned.revision, before.revision);
  await assert.rejects(hook(renewed).ensure({ head: { ...planned, epoch: 'other' } }), /WITNESS_PLANNED_HEAD_INVALID/);
  await assert.rejects(hook(renewed).ensure({ head: { ...planned, revision: planned.revision + 1 } }), /WITNESS_PLANNED_HEAD_INVALID/);
  assert.deepEqual(await f.counts(f.dbs[2]), { e: 0, h: 0 });
  await hook(renewed).ensure({ head: planned });
  assert.deepEqual((await f.run(f.dbs[2], 'SELECT revision::int r, digest FROM capability_witness.heads'))[0], { r: planned.revision, digest: planned.digest });
  await assert.rejects(hook(renewed).inspect(), /WITNESS_DRIFT/); // the app has not been re-dated yet: fail closed
  await hook(renewed).ensure({ head: planned }); // resume is a no-op
  await f.run(f.dbs[0], "UPDATE capability_control.evidence SET expires_at='2026-12-21T00:00:00Z'");
  assert.equal((await hook(renewed).inspect()).status, 'MATCH');
  await assert.rejects(hook(f.config).inspect(), /WITNESS_DRIFT/); // the retained old store still holds the old head, unchanged
  await hook(renewed).ensure(); // after the re-date a plain resume is a read-only no-op
  assert.deepEqual(await f.counts(f.dbs[2]), { e: 1, h: 1 });
});
