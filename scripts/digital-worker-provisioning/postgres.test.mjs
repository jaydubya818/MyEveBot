import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID, randomBytes } from 'node:crypto';
import pg from 'pg';
import { hash } from './workflow.mjs';
import { databaseIdentity, accountingAdapter, snapshotAdapter, fingerprint, ledgerProbe } from './postgres.mjs';
import { qdevAccountingOwnerId } from '../../apps/eve/lib/qualification/qdev-owner.ts';
import { databaseIsolation } from './operator.mjs';
import { capabilityHook } from './hooks/capability.mjs';
import { capabilityRegistry } from '../../packages/capability-control/src/index.ts';
import { reconcileAppEnrollment } from './hooks/missioncontrol.mjs';
import { splitSqlStatements } from '../../apps/eve/scripts/migration-sql.ts';

const url = process.env.MYEVE_PROVISION_TEST_DATABASE;
assert(url, 'Set MYEVE_PROVISION_TEST_DATABASE to a dedicated disposable localhost /postgres database');
const endpoint = new URL(url);
assert(['127.0.0.1', 'localhost'].includes(endpoint.hostname) && endpoint.pathname === '/postgres');
const suffix = randomBytes(5).toString('hex'), root = await mkdtemp(join(tmpdir(), 'myeve-pg-provision-'));
const admin = new pg.Client({ connectionString: url }); await admin.connect();
const names = ['history_a', 'history_b', 'restore_a', 'acct_a', 'acct_b'].map(n => 'prov_' + n + '_' + suffix);
const roles = ['prov_rt_a_' + suffix, 'prov_rt_b_' + suffix];
const clients = [];
const dburl = (name, role) => { const u = new URL(endpoint); u.pathname = '/' + name; if (role) u.username = role; return u.href; };
async function db(name) { const c = new pg.Client({ connectionString: dburl(name) }); await c.connect(); clients.push(c); return c; }
async function file(label, value) { const p = join(root, label); await writeFile(p, value, { mode: 0o600 }); return p; }
try {
  for (const role of roles) await admin.query('CREATE ROLE ' + role + ' LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOINHERIT');
  for (const name of names) { await admin.query('CREATE DATABASE ' + name); await admin.query('REVOKE CONNECT ON DATABASE ' + name + ' FROM PUBLIC'); }
  const [a, b, restored, acctA, acctB] = await Promise.all(names.map(db));
  for (const [c, label] of [[a, 'A'], [b, 'B']]) await c.query(`CREATE TABLE chat_threads(id integer PRIMARY KEY, content text);
    CREATE TABLE work_receipts(id integer PRIMARY KEY, state text, exposure bigint);
    INSERT INTO chat_threads VALUES(1,'${label} private conversation'),(2,'${label} remembered preference');
    INSERT INTO work_receipts VALUES(1,'UNKNOWN',1300000);`);
  await admin.query(`GRANT CONNECT ON DATABASE ${names[0]} TO ${roles[0]}`);
  await a.query(`CREATE SCHEMA capability_control;
    CREATE TABLE capability_control.installations(id text); CREATE TABLE capability_control.platform_owner_bindings(id text);
    CREATE TABLE capability_control.evidence(id text); CREATE TABLE capability_control.relay_agent_evidence(id text);
    GRANT USAGE ON SCHEMA capability_control TO ${roles[0]}`);
  const base = await readFile(new URL('../../apps/eve/lib/external-alpha/qualification-accounting.sql', import.meta.url), 'utf8');
  const owner = await readFile(new URL('../../apps/eve/lib/external-alpha/owner-cohorts.sql', import.meta.url), 'utf8');
  for (const [c, role, name] of [[acctA, roles[0], names[3]], [acctB, roles[1], names[4]]]) {
    if (c === acctB) { await c.query(base); await c.query(owner); }
    await admin.query(`GRANT CONNECT ON DATABASE ${name} TO ${role}`);
    if (c === acctB) await c.query(`GRANT USAGE ON SCHEMA public TO ${role}; GRANT EXECUTE ON FUNCTION qdev_owner_open(jsonb),qdev_cohort_call(jsonb) TO ${role}`);
  }
  const ids = [qdevAccountingOwnerId('owner-a'), qdevAccountingOwnerId('owner-b')], credentials = [randomBytes(32).toString('hex'), randomBytes(32).toString('hex')];
  const source = hash('actual pinned test sources'), context = { binding: hash('test-manifest'), idempotencyKey: hash('test-operation'), manifest: {
    ownerId: 'owner-a', resources: { appDatabase: databaseIdentity(dburl(names[0])), accountingDatabase: databaseIdentity(dburl(names[3])) }, limits: { perWorkMicrousd: 1300000, maxWorks: 4 } } };
  const acctFile = await file('acct-url', dburl(names[3])), credFile = await file('acct-credential', credentials[0]);
  const accounting = accountingAdapter({ urlFile: acctFile, identity: databaseIdentity(dburl(names[3])), credentialFile: credFile,
    accountingOwnerId: ids[0], sourceSha256: source, validUntil: '2099-01-01T00:00:00Z', initializeEmptyDatabase: true, runtimeRole: roles[0] });
  await test('operator registration is idempotent and preserves existing accounting/history', async () => {
    assert.equal((await accounting.inspect(context)).status, 'MISSING');
    await accounting.apply(context); assert.equal((await accounting.inspect(context)).status, 'MATCH');
    const before = await fingerprint(acctA);
    await accounting.apply(context); assert.deepEqual(await fingerprint(acctA), before);
    const conflicting = accountingAdapter({ urlFile: acctFile, identity: databaseIdentity(dburl(names[3])), credentialFile: credFile,
      accountingOwnerId: ids[0], sourceSha256: hash('changed source'), validUntil: '2099-01-01T00:00:00Z' });
    await assert.rejects(conflicting.inspect(context), /ACCOUNTING_REGISTRATION_CONFLICT/);
  });
  await test('MC enrollment retries are readbacks; canonical revision guards and retained history remain intact', async () => {
    const canonical=splitSqlStatements(await readFile(new URL('../../apps/eve/migrations/0094_missioncontrol_permit_bindings.sql',import.meta.url),'utf8'));
    for(const pattern of [/^CREATE TABLE missioncontrol_owner_enrollments\b/,/^CREATE FUNCTION missioncontrol_binding_guard\b/,/^CREATE TRIGGER missioncontrol_enrollment_guard\b/]) {
      const statement=canonical.find(sql=>pattern.test(sql.trim().replace(/^--[^\n]*\n/gm,'')));assert(statement,'canonical statement required');await a.query(statement);
    }
    const m={ownerId:'fixture-mc-owner',installationId:'tester-1'}, first={schema:'mc-owner-enrollment/v1',ownerId:m.ownerId,installationId:m.installationId,revision:1,
      ownerSubject:'fixture-subject',clerkIssuer:'https://clerk.example.test',missionControlOwnerId:'fixture-operator'};
    const history=async()=>({chat:(await a.query('SELECT * FROM chat_threads ORDER BY id')).rows,exposure:(await a.query('SELECT * FROM work_receipts ORDER BY id')).rows});
    const before=await history();await reconcileAppEnrollment(a,m,first);await reconcileAppEnrollment(a,m,first);
    const next={...first,revision:2,ownerFactoryAdapter:{factoryId:'this-installation'}};
    await reconcileAppEnrollment(a,m,next,hash(first));await reconcileAppEnrollment(a,m,next,hash(first));
    await assert.rejects(reconcileAppEnrollment(a,m,{...next,revision:4},hash(next)),/MC_ENROLLMENT_NEXT_REVISION_REQUIRED/);
    await assert.rejects(reconcileAppEnrollment(a,m,{...next,revision:3},hash('foreign')),/MC_APP_ENROLLMENT_CONFLICT/);
    await assert.rejects(a.query('UPDATE missioncontrol_owner_enrollments SET revision=revision WHERE owner_id=$1',[m.ownerId]),/MISSIONCONTROL_BINDING_IMMUTABLE/);
    assert.deepEqual((await a.query('SELECT document FROM missioncontrol_owner_enrollments')).rows[0].document,next);assert.deepEqual(await history(),before);
  });
  await test('two cohorts open through runtime credentials with zero exposure and no operator step between them', async () => {
    const requests = ['one', 'two'].map(label => ({ charter: { id: randomUUID(), journeyCeilingMicrousd: 5200000, maxWorks: 4 },
      member: { ownerId: ids[0], slot: 'Q1' }, project: { projectSha256: hash(label), sourceSha256: source } }));
    const input = { manifest: context.manifest, runtimeUrlFile: await file('rt-url', dburl(names[3], roles[0])), adminUrlFile: acctFile,
      identity: databaseIdentity(dburl(names[3])), credentialFile: credFile, requests };
    const receipt = await ledgerProbe(input);
    assert.equal(receipt.chargedMicrousd, 0); assert.equal(receipt.cohortIds.length, 2); assert.equal(receipt.runtimeTableAccessDenied, true);
    assert.deepEqual(await ledgerProbe(input), receipt);
    assert.equal((await acctA.query('SELECT count(*)::int n FROM qdev_charter')).rows[0].n, 2);
    assert.equal((await acctA.query('SELECT count(*)::int n FROM qdev_work')).rows[0].n, 0);
  });
  await test('a tester database login cannot connect to the other tester database or read protected ledger tables', async () => {
    const cross = new pg.Client({ connectionString: dburl(names[4], roles[0]) });
    await assert.rejects(cross.connect(), /permission denied/); await cross.end();
    const rt = new pg.Client({ connectionString: dburl(names[3], roles[0]) }); await rt.connect();
    try { await assert.rejects(rt.query('SELECT * FROM qdev_owner'), /permission denied/); }
    finally { await rt.end(); }
    assert.deepEqual((await b.query('SELECT content FROM chat_threads ORDER BY id')).rows.map(r => r.content), ['B private conversation', 'B remembered preference']);
    assert.equal(await databaseIsolation({ runtimeUrlFile: await file('app-runtime', dburl(names[0], roles[0])), identity: databaseIdentity(dburl(names[0])), runtimeRole: roles[0],
      otherDatabaseUrlFiles: [await file('other-app', dburl(names[1]))] }), true);
    assert.equal(await databaseIsolation({ kind: 'accounting', runtimeUrlFile: await file('accounting-runtime', dburl(names[3], roles[0])), identity: databaseIdentity(dburl(names[3])), runtimeRole: roles[0],
      otherDatabaseUrlFiles: [await file('other-accounting', dburl(names[4]))] }), true);
    await a.query(`CREATE TABLE qjourney_event(id integer PRIMARY KEY, payload jsonb); GRANT SELECT,INSERT ON qjourney_event TO ${roles[0]}`);
    const journalBoundary = { kind: 'journal', runtimeUrlFile: await file('journal-runtime', dburl(names[0], roles[0])), identity: databaseIdentity(dburl(names[0])), runtimeRole: roles[0],
      otherDatabaseUrlFiles: [await file('other-journal', dburl(names[1]))] };
    assert.equal(await databaseIsolation(journalBoundary), true);
    await a.query(`GRANT UPDATE ON qjourney_event TO ${roles[0]}`); await assert.rejects(databaseIsolation(journalBoundary), /PROTECTED_DATABASE_TABLE_ACCESS/);
    await a.query(`REVOKE UPDATE ON qjourney_event FROM ${roles[0]}`);
  });
  await test('full snapshot restores exact conversations and UNKNOWN exposure into an isolated database', async () => {
    const before = await fingerprint(a);
    const snapshot = snapshotAdapter({ directory: join(root, 'snapshots'), databases: [{ name: 'app', identity: databaseIdentity(dburl(names[0])), urlFile: await file('app-url', dburl(names[0])) }],
      restoreDatabases: { app: { identity: databaseIdentity(dburl(names[2])), urlFile: await file('restore-url', dburl(names[2])) } },
      pgDump: process.env.MYEVE_TEST_PG_DUMP || 'pg_dump', pgRestore: process.env.MYEVE_TEST_PG_RESTORE || 'pg_restore', quiescent: async () => true });
    assert.equal((await snapshot.inspect(context)).status, 'MISSING');
    await snapshot.apply(context); assert.equal((await snapshot.inspect(context)).status, 'MATCH');
    assert.deepEqual(await fingerprint(restored), before); assert.deepEqual(await fingerprint(a), before);
    const receipt = JSON.parse(await readFile(join(root, 'snapshots', 'snapshot.json'), 'utf8'));
    await writeFile(receipt.archives[0].path, 'corrupted');
    await assert.rejects(snapshot.inspect(context), /SNAPSHOT_ARCHIVE_CHANGED/);
  });
  await test('versioned capability setup uses the existing SQL contracts and retries without duplicating policy or changing another owner', async () => {
    for (const name of ['migration', 'enforcement', 'decisions', 'ordering', 'lifecycle'])
      await b.query(await readFile(new URL('../../docs/capability-control/' + name + '.sql', import.meta.url), 'utf8'));
    const manifest = { installationId: 'tester-1', ownerId: 'owner-b', projectId: 'prj_b', sourceSha: 'a'.repeat(40),
      resources: { appDatabase: databaseIdentity(dburl(names[1])), relayAgent: 'agt_fixtureagent' }, ports: { relay: 8798 } };
    const until = '2099-01-01T00:00:00Z', capabilityId = capabilityRegistry.capabilities[0].id;
    const config = { manifest, database: { urlFile: await file('cap-url', dburl(names[1])) }, environment: { files: { capabilitySigner: await file('cap-key', JSON.stringify({ signer: { keyId: 'synthetic', jwk: {} } })) } },
      capability: { organizationId: 'fixture-org', approvedCapabilities: [capabilityId], factoryBackendId: 'factory-fixture', policyId: 'fixture-policy', policyCapabilityId: capabilityId,
        authorizedUntil: until, evidence: { registryVersion: capabilityRegistry.version, sourceSha: manifest.sourceSha, evidenceRef: 'synthetic-only', facts: { [capabilityId]: { supported: true } }, observedAt: '2026-01-01T00:00:00Z', expiresAt: until },
        binding: { id: 'fixture-binding', revision: 1, authorizationRef: 'existing-fixture-auth', administrationRecordId: 'admin', membershipRecordId: 'member', installationRecordId: 'installation', auditRecordId: 'audit' },
        destinations: ['factory-fixture', 'missioncontrol-hosted-tester-1'].map(backend_id => ({ backend_id, incarnation: 'fixture', enrollment_version: 1, key_id: 'synthetic', public_jwk: { fixture: true } })) } };
    const hook = capabilityHook(config, { propagate: async () => { await b.query("UPDATE capability_control.policy_changes SET status='ACKNOWLEDGED' WHERE installation_id='tester-1' AND status='PENDING_PROPAGATION'"); } });
    assert.equal((await hook.inspect()).status, 'MISSING'); await hook.ensure(); assert.equal((await hook.inspect()).status, 'MATCH');
    const before = await fingerprint(b); await hook.ensure(); assert.deepEqual(await fingerprint(b), before);
    assert.equal((await b.query('SELECT count(*)::int n FROM capability_control.policy_changes')).rows[0].n, 1);
    assert.equal((await b.query('SELECT content FROM chat_threads WHERE id=1')).rows[0].content, 'B private conversation');
    config.capability.approvedCapabilities.push('unapproved-capability'); await assert.rejects(hook.inspect(), /APPROVED_CAPABILITIES_REQUIRED/);
  });
} finally {
  for (const c of clients) await c.end();
  for (const name of names) await admin.query('DROP DATABASE IF EXISTS ' + name + ' WITH (FORCE)');
  for (const role of roles) await admin.query('DROP ROLE IF EXISTS ' + role);
  await admin.end(); await rm(root, { recursive: true, force: true });
}
