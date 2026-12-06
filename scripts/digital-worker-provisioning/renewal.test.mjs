import { test } from 'node:test';
import assert from 'node:assert/strict';
import { plannedConnectionExpiry, connectionWindow, reviseConfiguration, assertRenewalDiff, MAX_CONNECTION_MS } from './renewal.mjs';
import { relayIdentities } from './hooks/relay-runtime.mjs';
import { hash } from './workflow.mjs';

const now = Date.parse('2026-12-06T22:30:00.000Z'), F = '2026-12-21T00:00:00.000Z', OLD = '2026-12-12T21:38:18.000Z', OLD_MS = Date.parse(OLD);
const conn = 'yn7m82cph99p6k1j7zrbv6e0as8kg294', next = 'a'.repeat(32);
const lease = (schema, wkl, exp) => ({ schema, enrollmentRevision: 1, activeFrom: 1, audience: 'relay-pep', accountId: 'acct_1', agentId: 'agent_1', runtimeClientId: 'rtc_1',
  taskId: 'tsk_1', workloadId: wkl, ownerId: 'myeve.hosted:tester-1:o', installationId: 'tester-1', connectionId: conn, origin: 'x', expiresAt: exp, parameters: {} });
const base = () => ({
  manifest: { version: 1, installationId: 'tester-1', ownerId: 'o', projectId: 'p', origin: 'https://t1.example', role: 'TESTER', sourceSha: 'a'.repeat(40),
    rollbackDeploymentId: 'dpl_old', limits: { perWorkMicrousd: 1300000, monthlyMicrousd: 8000000, maxWorks: 4 }, ports: { factory: 8793, verifier: 8796, relay: 8798 },
    resources: { appDatabase: 'h:5432/neondb', witnessDatabase: 'w:5432/cw1', mcConnection: conn, relayAgent: 'agent_1' } },
  registry: [{ installationId: 'tester-1', resources: { appDatabase: 'h:5432/neondb', witnessDatabase: 'w:5432/cw1', mcConnection: conn, relayAgent: 'agent_1' }, limits: {} },
    { installationId: 'jay', resources: { mcConnection: 'b'.repeat(32) } }],
  stateDirectory: '/s/p', snapshot: { directory: '/s/snap', restoreDatabases: { app: { identity: 'l:1/r1', urlFile: '/u1' } } },
  publication: { previousEnvironmentFile: '/e1' }, isolation: { witness: { identity: 'w:5432/cw1', runtimeUrlFile: '/w1', runtimeRole: 'capwit_rt_tester_1' } },
  witness: { adminUrlFile: '/wa1', qualificationFile: '/wq1' },
  environment: { stagePath: '/s/p/stage.json', files: { profile: '/g/profile', bundle: '/g/bundle', runtime: '/g/runtime', enrollment: '/g/enrollment', mcLease: '/g/mcLease',
    relayToken: '/r/token', witnessRuntimeUrl: '/w1', witnessEnrollment: '/we1', witnessQualificationDigest: '/wqd1', witnessInstallationDigest: '/wid', recoveryEpoch: '/epoch' } },
  missioncontrol: { authorizedUntil: OLD, resultPins: { factoryId: 'f', sourceDigest: 's', configurationDigest: 'c', profileHash: 'p', verifierPolicySha256: 'v', resultKeys: [{ keyId: 'k' }] },
    connectionKeyId: 'hosted-sofie-20261106' },
  generation: { authorizedUntil: OLD, enrollmentRevision: 1, pinsFile: '/g/pins', factoryPublicFile: '/g/fp', priceCardFile: '/pc1', keyNotAfter: '2026-12-13T00:00:00.000Z',
    qualification: { spendReview: { expiresAt: OLD, factoryVersion: 'fv1', sourceDigest: 'sd', pricing: { revision: 'r1', validUntil: '2026-12-13T00:00:00.000Z' } } },
    spendPlan: { pricingRevision: 'r1', maxPaidOperations: 5 },
    enrollmentTemplate: { connectionId: conn, revision: 1, activeFrom: 1, expiresAt: OLD_MS, maxCostMicrousd: 1300000, permitKeys: [{ keyId: 'pk', publicKey: 'PEM', activeFrom: 1, notAfter: OLD_MS }] },
    relayEnrollment: lease('factory-relay-lease-enrollment/v1', 'wkl_1', OLD_MS), mcLeaseTemplate: lease('mc-relay-lease-enrollment/v1', 'wkl_1', OLD_MS) },
  relay: { authorizedUntil: OLD, workloadKeyFile: '/k/relay-workload.ed25519.pem', bootstrapSecretFile: '/k/relay-bootstrap-secret', bootstrapRecordFile: '/r/bootstrap.json',
    stateFile: '/r/state.json', enrollmentFile: '/r/enrollment.json', mcLeaseTemplateFile: '/r/mclt.json' },
  capability: { authorizedUntil: OLD, approvedCapabilities: ['myfactory', 'enterprise.fleet'], evidence: { expiresAt: OLD, observedAt: '2026-12-06T03:49:25.021Z', facts: { a: 1 } } },
  accounting: { validUntil: OLD, accountingOwnerId: 'o' }, mac: { verifier: { profileFile: '/v/profile.json' } },
});
const request = (over = {}) => ({ revision: 2, now, cutoff: F, connection: { id: next, expiresAt: plannedConnectionExpiry(now, F) }, rollbackDeploymentId: 'dpl_cur',
  stateDirectory: '/s/p-r2', previousEnvironmentFile: '/e2', previousEnrollmentDigest: 'd'.repeat(64), snapshot: { directory: '/s/snap-r2', identity: 'l:1/r2', urlFile: '/u2' },
  generated: { profile: '/g2/profile', bundle: '/g2/bundle', runtime: '/g2/runtime', enrollment: '/g2/enrollment', mcLease: '/g2/mcLease', pins: '/g2/pins' },
  verifierProfileFile: '/v/profile-r2.json', factoryPublicFile: '/g2/fp', independent: true, factory: { factoryVersion: 'fv2' },
  priceCard: { file: '/pc2', revision: 'r2', validUntil: '2026-12-21T00:00:00Z' },
  relay: { generation: 2, workloadKeyFile: '/k/relay-workload-g2.ed25519.pem', bootstrapSecretFile: '/k/relay-bootstrap-secret-g2', bootstrapRecordFile: '/r/bootstrap-g2.json',
    stateFile: '/r/state-r2.json', enrollmentFile: '/r/enrollment-r2.json', mcLeaseTemplateFile: '/r/mclt-r2.json', tokenFile: '/r/token-r2' },
  witness: { identity: 'w:5432/cw1_r2', adminUrlFile: '/wa2', runtimeUrlFile: '/w2', runtimeRole: 'capwit_rt_tester_1_r2', enrollmentFile: '/we2', qualificationFile: '/wq2', qualificationDigestFile: '/wqd2' },
  ...over });

test('connection expiry is the 7-day cap less a minute, never past the approved cutoff', () => {
  assert.equal(plannedConnectionExpiry(now, F), now + MAX_CONNECTION_MS - 60000);
  assert.equal(plannedConnectionExpiry(Date.parse('2026-12-14T06:00:00.000Z'), F), Date.parse(F));
  assert.throws(() => plannedConnectionExpiry(now, '2026-12-21'), /RENEWAL_CUTOFF_INVALID/);
  assert.throws(() => connectionWindow(now + MAX_CONNECTION_MS + 1, F, now), /RENEWAL_CONNECTION_WINDOW_INVALID/);
  assert.throws(() => connectionWindow(Date.parse(F) + 1000, F, Date.parse(F) - 5000), /RENEWAL_CONNECTION_WINDOW_INVALID/);
  assert.equal(connectionWindow(now + 1234, F, now).ms, Math.floor((now + 1234) / 1000) * 1000);
});

test('first renewal: connection-scoped windows end at the connection, independent windows at the approved cutoff', () => {
  const r = request(), C = Math.floor(r.connection.expiresAt / 1000) * 1000, after = reviseConfiguration(base(), r);
  assert.equal(after.manifest.resources.mcConnection, next);
  assert.equal(after.registry[0].resources.mcConnection, next);
  assert.equal(after.registry[1].resources.mcConnection, 'b'.repeat(32));
  for (const v of [after.generation.authorizedUntil, after.missioncontrol.authorizedUntil]) assert.equal(Date.parse(v), C);
  assert.equal(after.generation.enrollmentTemplate.expiresAt, C);
  assert.deepEqual(after.generation.enrollmentTemplate.permitKeys.map(k => [k.keyId, k.publicKey, k.notAfter]), [['pk', 'PEM', C]]);
  for (const v of [after.generation.keyNotAfter, after.relay.authorizedUntil, after.capability.authorizedUntil, after.capability.evidence.expiresAt,
    after.accounting.validUntil, after.generation.qualification.spendReview.expiresAt]) assert.equal(v, F);
  assert.equal(after.capability.evidence.observedAt, base().capability.evidence.observedAt);
  assert.equal(after.generation.enrollmentRevision, 2);
  assert.equal(after.manifest.resources.witnessDatabase, 'w:5432/cw1_r2');
  assert.equal(after.environment.files.witnessInstallationDigest, '/wid');
  assert.equal(after.environment.files.recoveryEpoch, '/epoch');
  assert.notEqual(hash(after.manifest), hash(base().manifest));
});

test('later renewal re-binds only the connection; independent windows and the witness store are kept', () => {
  const first = reviseConfiguration(base(), request());
  const at = Date.parse('2026-12-13T20:00:00.000Z');
  const second = reviseConfiguration(first, request({ revision: 3, now: at, connection: { id: 'c'.repeat(32), expiresAt: plannedConnectionExpiry(at, F) },
    independent: false, priceCard: null, factory: null, witness: null }));
  assert.equal(second.capability.evidence.expiresAt, F);
  assert.equal(second.relay.authorizedUntil, F);
  assert.equal(second.manifest.resources.witnessDatabase, 'w:5432/cw1_r2');
  assert.equal(second.generation.enrollmentTemplate.connectionId, 'c'.repeat(32));
  const at3 = Date.parse('2026-12-14T06:00:00.000Z');
  const third = reviseConfiguration(second, request({ revision: 4, now: at3, connection: { id: 'e'.repeat(32), expiresAt: plannedConnectionExpiry(at3, F) },
    independent: false, priceCard: null, factory: null, witness: null }));
  assert.equal(third.generation.authorizedUntil, F);
  assert.equal(third.generation.enrollmentTemplate.expiresAt, Date.parse(F));
});

test('a renewal refuses any authority change (limits, caps, keys, capabilities, peers, identity)', () => {
  const r = request(), ok = reviseConfiguration(base(), r);
  const mutations = [c => { c.manifest.limits.perWorkMicrousd = 1400000; }, c => { c.generation.enrollmentTemplate.maxCostMicrousd = 2000000; },
    c => { c.generation.enrollmentTemplate.permitKeys[0].publicKey = 'OTHER'; }, c => { c.capability.approvedCapabilities.push('x'); },
    c => { c.registry[1].resources.mcConnection = 'z'.repeat(32); }, c => { c.manifest.sourceSha = 'b'.repeat(40); },
    c => { c.missioncontrol.resultPins.resultKeys = []; }, c => { c.generation.spendPlan.maxPaidOperations = 6; }, c => { c.manifest.ports.relay = 9999; },
    c => { c.capability.evidence.observedAt = new Date().toISOString(); }, c => { c.missioncontrol.connectionKeyId = 'other'; }];
  for (const mutate of mutations) { const c = structuredClone(ok); mutate(c); assert.throws(() => assertRenewalDiff(base(), c), /RENEWAL_AUTHORITY_CHANGE_REFUSED/); }
});

test('renewal requires a new connection, the next revision and a new witness store', () => {
  assert.throws(() => reviseConfiguration(base(), request({ connection: { id: conn, expiresAt: plannedConnectionExpiry(now, F) } })), /RENEWAL_NEW_CONNECTION_REQUIRED/);
  assert.throws(() => reviseConfiguration(base(), request({ revision: 3 })), /RENEWAL_REVISION_REQUIRED/);
  assert.throws(() => reviseConfiguration(base(), request({ witness: { ...request().witness, identity: 'w:5432/cw1' } })), /RENEWAL_WITNESS_STORE_MUST_BE_NEW/);
  assert.throws(() => reviseConfiguration(base(), request({ witness: { ...request().witness, identity: 'h:5432/neondb' } })), /RENEWAL_WITNESS_STORE_MUST_BE_NEW/);
  assert.throws(() => reviseConfiguration(base(), request({ connection: { id: next, expiresAt: now + MAX_CONNECTION_MS + 1000 } })), /RENEWAL_CONNECTION_WINDOW_INVALID/);
});

test('relay renewal output must be the same enrollment re-bound to the new connection and workload', () => {
  const r = request(), C = Math.floor(r.connection.expiresAt / 1000) * 1000;
  const enrollment = { ...lease('factory-relay-lease-enrollment/v1', 'wkl_2', Date.parse(F)), connectionId: next };
  const mc = { ...lease('mc-relay-lease-enrollment/v1', 'wkl_2', Date.parse(F)), connectionId: next };
  const after = reviseConfiguration(base(), { ...r, relay: { ...r.relay, enrollment, mcLeaseTemplate: mc } });
  assert.equal(after.generation.relayEnrollment.workloadId, 'wkl_2');
  assert.equal(after.generation.mcLeaseTemplate.expiresAt, Date.parse(F));
  assert.ok(after.generation.relayEnrollment.expiresAt >= C);
  assert.throws(() => reviseConfiguration(base(), { ...r, relay: { ...r.relay, enrollment: { ...enrollment, audience: 'other' }, mcLeaseTemplate: mc } }), /RENEWAL_RELAY_ENROLLMENT_MISMATCH/);
  assert.throws(() => reviseConfiguration(base(), { ...r, relay: { ...r.relay, enrollment: { ...enrollment, connectionId: conn }, mcLeaseTemplate: mc } }), /RENEWAL_RELAY_ENROLLMENT_MISMATCH/);
});

test('Relay generation 1 keeps the original identities; generation 2 changes only the workload and bootstrap', () => {
  const scope = 'myeve.hosted:tester-1:o', g1 = relayIdentities(scope, 'tester-1', 'agent_1'), g2 = relayIdentities(scope, 'tester-1', 'agent_1', 2);
  const legacy = p => p + '_' + hash([scope, p]).slice(0, 32);
  assert.deepEqual([g1.accountId, g1.runtimeClientId, g1.taskId, g1.workloadId, g1.bootstrapId], ['acct', 'rtc', 'tsk', 'wkl', 'wbs'].map(legacy));
  for (const k of ['accountId', 'principalId', 'userId', 'runtimeClientId', 'taskId', 'agentId']) assert.equal(g2[k], g1[k]);
  assert.notEqual(g2.workloadId, g1.workloadId); assert.match(g2.workloadId, /^wkl_[a-f0-9]{32}$/);
  assert.notEqual(g2.bootstrapId, g1.bootstrapId);
  assert.throws(() => relayIdentities(scope, 'tester-1', 'agent_1', 0), /RELAY_WORKLOAD_GENERATION_INVALID/);
});
