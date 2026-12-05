import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, stat, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { provision, verify, rollback, hash, steps, validateManifest, requireHostedWork } from './workflow.mjs';
import { fileStore } from './store.mjs';
import { databaseIdentity } from './postgres.mjs';
import { serviceAdapter } from './configuration.mjs';
import { peerDatabaseTargets } from './operator.mjs';

export function manifest(id = 'jay', role = 'OWNER') {
  return { version: 1, installationId: id, role, ownerId: 'owner-' + id, projectId: 'prj_' + id, origin: `https://${id}.example.com`,
    integrationOwner: 'sole-owner', authorityRef: 'existing-approval', sourceSha: 'a'.repeat(40), rollbackDeploymentId: 'dpl_prior_' + id,
    noNewSpending: true, noAuthorityExpansion: true, preserveHistory: true,
    limits: { perWorkMicrousd: 1300000, monthlyMicrousd: 8000000, maxWorks: 4 },
    ports: id === 'tester-2' ? { factory: 8803, verifier: 8806, relay: 8808 } : { factory: 8793, verifier: 8796, relay: 8798 },
    resources: Object.fromEntries(['appDatabase', 'accountingDatabase', 'journalDatabase', 'witnessDatabase', 'runtimeRole', 'relayAgent', 'mcConnection', 'factoryData', 'previewNamespace'].map(k => [k, id + ':' + k])),
    ...(role === 'TESTER' ? { ownerQualification: { installationId: 'jay', sourceSha: 'a'.repeat(40) } } : {}) };
}
export const workEvidence = (installationId, sourceSha = 'a'.repeat(40)) => ({ installationId, sourceSha, deploymentId: 'dpl_live', works: [1, 2].map(n => ({
  workId: 'work-' + n, requestSha256: hash('request-' + n), resultId: 'result-' + n, verificationId: 'verified-' + n, previewEvidenceRef: 'browser-' + n,
  hosted: true, verdict: 'PASS', previewOpened: true, manualInfrastructureChanges: 0, fixture: false,
  startedAt: `2026-12-04T0${n}:00:00Z`, completedAt: `2026-12-04T0${n}:10:00Z` })) });
function fixture(m = manifest()) {
  let state, locked = false;
  const remote = new Map(), calls = new Map();
  const store = { read: async () => structuredClone(state), write: async v => { state = structuredClone(v); }, lock: async fn => {
    assert.equal(locked, false); locked = true; try { return await fn(); } finally { locked = false; }
  } };
  const adapters = Object.fromEntries(steps.map(step => [step, {
    inspect: async ({ binding }) => remote.get(step) ? { status: 'MATCH', binding, evidenceDigest: hash(remote.get(step)) } : { status: 'MISSING' },
    apply: async ({ idempotencyKey }) => { calls.set(step, (calls.get(step) ?? 0) + 1); remote.set(step, { idempotencyKey, history: ['old chat', 'UNKNOWN receipt'] }); },
  }]));
  adapters.hostedWork = async id => workEvidence(id);
  adapters.isolation = async () => true;
  adapters.ledgerProbe = async () => ({ ownerId: m.ownerId, chargedMicrousd: 0, operatorStepsBetween: 0, duplicateOpenWasNoop: true, cohortIds: ['cohort-a', 'cohort-b'], runtimeTableAccessDenied: true });
  const args = { manifest: m, registry: [m], adapters, store, operator: 'sole-owner', apply: true };
  return { args, remote, calls, read: () => state };
}

test('same provisioning twice re-reads every resource and creates nothing twice', async () => {
  const f = fixture();
  assert.equal((await provision(f.args)).status, 'CONFIGURED');
  const first = structuredClone([...f.remote]);
  assert.equal((await provision(f.args)).status, 'CONFIGURED');
  assert.equal((await verify(f.args)).status, 'READY');
  assert.deepEqual([...f.remote], first);
  assert(steps.every(s => f.calls.get(s) === 1));
});

for (const lost of steps) test(`response loss after ${lost} is recovered by readback without duplicate application`, async () => {
  const f = fixture(), apply = f.args.adapters[lost].apply;
  f.args.adapters[lost].apply = async c => { await apply(c); throw new Error('network response lost with secret=private'); };
  await assert.rejects(provision(f.args), /PROVIDER_OPERATION_UNRESOLVED/);
  assert(!JSON.stringify(f.read()).includes('private'));
  f.args.adapters[lost].apply = apply;
  assert.equal((await provision(f.args)).status, 'CONFIGURED');
  assert.equal(f.calls.get(lost), 1);
  assert.deepEqual(f.remote.get(lost).history, ['old chat', 'UNKNOWN receipt']);
});

test('tester mutations wait for two distinct real owner builds; plan dispatches nothing', async () => {
  const f = fixture(manifest('tester-1', 'TESTER'));
  f.args.adapters.hostedWork = async () => null;
  assert.equal((await provision({ ...f.args, apply: false })).status, 'PLANNED');
  assert.equal(f.calls.size, 0);
  await assert.rejects(provision(f.args), /HOSTED_WORK_BINDING_REQUIRED/);
  assert.equal(f.calls.size, 0);
});

test('configuration complete without hosted evidence never becomes ready', async () => {
  const f = fixture(); f.args.adapters.hostedWork = async () => ({ ...workEvidence('jay'), works: [] });
  await provision(f.args);
  await assert.rejects(verify(f.args), /TWO_HOSTED_WORKS_REQUIRED/);
  assert.notEqual(f.read().status, 'READY');
  assert.equal(Object.keys(f.read().completed).length, steps.length);
});

test('isolation tests existing peer databases when the owner and held tester have no witness', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'myeve-peer-db-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const records = {};
  for (const name of ['owner-app', 'tester-two-app', 'owner-accounting']) {
    const url = 'postgresql://127.0.0.1/' + name;
    const path = join(directory, name);
    await writeFile(path, url, { mode: 0o600 });
    records[name] = { path, identity: databaseIdentity(url) };
  }
  const current = manifest('tester-1', 'TESTER');
  const owner = { installationId: 'jay', resources: { appDatabase: records['owner-app'].identity, accountingDatabase: records['owner-accounting'].identity } };
  const held = { installationId: 'tester-2', resources: { appDatabase: records['tester-two-app'].identity } };
  const registry = [current, owner, held];
  const apps = [records['owner-app'].path, records['tester-two-app'].path];
  const accounting = [records['owner-accounting'].path];

  assert.deepEqual(await peerDatabaseTargets(current, registry, 'witnessDatabase', apps), apps);
  assert.deepEqual(await peerDatabaseTargets(current, registry, 'accountingDatabase', apps, accounting), [...apps, ...accounting]);
  await assert.rejects(peerDatabaseTargets(current, registry, 'accountingDatabase', apps), /ALL_OTHER_INSTALLATION_BOUNDARIES_REQUIRED_ACCOUNTINGDATABASE/);
  await assert.rejects(peerDatabaseTargets(current, registry, 'witnessDatabase', apps.slice(0, 1)), /ALL_OTHER_INSTALLATION_BOUNDARIES_REQUIRED_WITNESSDATABASE/);
  await assert.rejects(peerDatabaseTargets(current, [current, owner], 'witnessDatabase', apps), /PEER_APP_DATABASE_BOUNDARIES_REQUIRED/);
  await assert.rejects(peerDatabaseTargets(current, registry, 'witnessDatabase', apps, accounting), /ALL_OTHER_INSTALLATION_BOUNDARIES_REQUIRED_WITNESSDATABASE/);
});

test('a first-install plan defers dependent inspection until missing identity artifacts exist', async () => {
  const f = fixture();
  for (const step of steps.slice(1)) f.args.adapters[step].inspect = async () => { throw Error('dependent configuration is not generated yet'); };
  const plan = await provision({ ...f.args, apply: false });
  assert.equal(plan.status, 'PLANNED'); assert.deepEqual(plan.planPending, steps); assert.equal(f.calls.size, 0);
});

test('tester-2 waits for tester-1 qualification as well as the two owner builds', async () => {
  const f = fixture(manifest('tester-2', 'TESTER'));
  f.args.adapters.hostedWork = async id => id === 'jay' ? workEvidence(id) : null;
  await assert.rejects(provision(f.args), /HOSTED_WORK_BINDING_REQUIRED/);
  assert.equal(f.calls.size, 0);
});

test('fixture, repeated request, overlapping Work, missing preview and manual setup are refused', async () => {
  for (const mutate of [e => { e.works[0].fixture = true; }, e => { e.works[1].requestSha256 = e.works[0].requestSha256; },
    e => { e.works[0].completedAt = e.works[1].completedAt; }, e => { e.works[1].previewOpened = false; }, e => { e.works[1].manualInfrastructureChanges = 1; }]) {
    const e = workEvidence('jay'); mutate(e);
    await assert.rejects(requireHostedWork(manifest(), async () => e));
  }
});

test('cross-installation identity and data aliases are refused before any adapter runs', () => {
  const m = manifest('tester-1', 'TESTER'), other = manifest('tester-2', 'TESTER');
  for (const resource of Object.keys(m.resources)) {
    const wrong = structuredClone(other); wrong.resources[resource] = m.resources[resource];
    assert.throws(() => validateManifest(m, [m, wrong]), /CROSS_INSTALLATION/);
  }
  const wrong = structuredClone(other); wrong.resources.witnessDatabase = m.resources.appDatabase;
  assert.throws(() => validateManifest(m, [m, wrong]), /CROSS_INSTALLATION_DATABASE/);
  assert.equal(databaseIdentity('postgres://a:one@ep-abc-pooler.example.com:5432/db?sslmode=require'), databaseIdentity('postgres://b:two@ep-abc.example.com/db'));
});

test('ports cannot collide with the owner, another installation, or another service', () => {
  const m = manifest('tester-1', 'TESTER');
  m.ports.factory = 8783; assert.throws(() => validateManifest(m, [m]), /OWNER_PORT_COLLISION/);
  m.ports.factory = m.ports.verifier; assert.throws(() => validateManifest(m, [m]), /DISTINCT_SERVICE_PORTS_REQUIRED/);
  m.ports.factory = 8793;
  const other = manifest('tester-2', 'TESTER'); other.ports.factory = 8793;
  assert.throws(() => validateManifest(m, [m, other]), /CROSS_INSTALLATION_PORT_COLLISION/);
});

test('conflicting identity, UNKNOWN result and a changed manifest never trigger an apply', async () => {
  const f = fixture(); f.args.adapters.identity.inspect = async () => ({ status: 'UNKNOWN' });
  await assert.rejects(provision(f.args), /STEP_UNRESOLVED_IDENTITY/); assert.equal(f.calls.size, 0);
  f.args.manifest.sourceSha = 'b'.repeat(40);
  await assert.rejects(provision(f.args), /PROVISIONING_BINDING_CHANGED/); assert.equal(f.calls.size, 0);
});

test('registry limits and operator ownership cannot be expanded', async () => {
  const f = fixture();
  await assert.rejects(provision({ ...f.args, operator: 'other' }), /SOLE_INTEGRATION_OWNER_REQUIRED/);
  const m = structuredClone(f.args.manifest); m.limits.perWorkMicrousd++;
  assert.throws(() => validateManifest(m, [m]), /APPROVED_LIMIT_EXCEEDED/);
  m.limits.perWorkMicrousd = '1300000'; assert.throws(() => validateManifest(m, [m]), /APPROVED_LIMIT_EXCEEDED/);
});

test('one file lock serializes different installations and journals stay private', async () => {
  const root = await mkdtemp(join(tmpdir(), 'myeve-provision-test-'));
  try {
    const a = fileStore(join(root, 'state'), join(root, 'locks'), 'tester-1'), b = fileStore(join(root, 'state'), join(root, 'locks'), 'tester-2');
    await a.lock(async () => {
      await assert.rejects(b.lock(async () => assert.fail('second writer entered')), /INTEGRATION_LOCK_HELD/);
      await a.write({ safe: true });
      assert.equal((await stat(join(root, 'state', 'tester-1.json'))).mode & 0o077, 0);
    });
    await b.lock(async () => {});
    assert.deepEqual(await a.read(), { safe: true });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('rollback holds active/UNKNOWN Work and incompatible schema, then changes config only', async () => {
  const f = fixture(); await provision(f.args);
  let calls = 0;
  Object.assign(f.args.adapters, { quiescent: async () => false, rollbackCompatible: async () => true,
    rollbackConfiguration: async () => { calls++; }, rollbackReadback: async () => true });
  await assert.rejects(rollback(f.args), /ACTIVE_OR_UNKNOWN_WORK_HELD/); assert.equal(calls, 0);
  f.args.adapters.quiescent = async () => true; f.args.adapters.rollbackCompatible = async () => false;
  await assert.rejects(rollback(f.args), /FORWARD_SCHEMA_COMPATIBILITY_REQUIRED/); assert.equal(calls, 0);
  f.args.adapters.rollbackCompatible = async () => true;
  const before = structuredClone([...f.remote]);
  assert.equal((await rollback(f.args)).status, 'ROLLED_BACK'); assert.equal(calls, 1); assert.deepEqual([...f.remote], before);
  assert.equal((await rollback(f.args)).status, 'ROLLED_BACK'); assert.equal(calls, 1);
});

test('service registration must attest the exact person and existing authority', async () => {
  const m = manifest(); let calls = 0;
  const a = serviceAdapter({ inspect: async () => ({ status: 'MATCH', installationId: m.installationId, ownerId: 'other', projectId: m.projectId }), ensure: async () => { calls++; } });
  await assert.rejects(a.inspect({ manifest: m, binding: hash(m) }), /SERVICE_IDENTITY_MISMATCH/); assert.equal(calls, 0);
});
