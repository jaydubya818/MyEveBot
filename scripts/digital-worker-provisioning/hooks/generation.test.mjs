import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hash } from '../workflow.mjs';
import { privateJson } from '../store.mjs';
import { run } from './common.mjs';
import { generateArtifacts, ensureArtifacts, inspectArtifacts } from './generation.mjs';
import { assertFactoryEnrollmentBinding } from '../configuration.mjs';
import { digest } from '../../../apps/eve/lib/engineering/contract.ts';
import { readHostedFactoryRuntime } from '../../../apps/eve/lib/engineering/factory-routing.ts';
import { assertOwnerFactoryConfiguration } from '../../../apps/eve/lib/missioncontrol/owner-factory-binding.ts';

// Synthetic metadata and keys only. No private installation files or provider calls.
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'myeve-generation-'));
  const git = (...args) => run('git', ['-C', root, ...args]);
  await git('init', '-q');
  await writeFile(join(root, 'package.json'), '{"scripts":{"build":"true"}}\n');
  await writeFile(join(root, 'package-lock.json'), '{"lockfileVersion":3}\n');
  const binary = Buffer.from([0, 255, 128, 13, 10]); await writeFile(join(root, 'binary.fixture'), binary);
  await git('add', '.'); await git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
  const baseCommit = (await git('rev-parse', 'HEAD')).trim(), baseTree = (await git('rev-parse', 'HEAD^{tree}')).trim();
  const start = '2026-01-01T00:00:00.000Z', end = new Date(Date.now() + 3600000).toISOString(), until = Date.parse(end), h = 'a'.repeat(64);
  const publicKey = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' }); delete ec.key_ops; delete ec.ext;
  const m = { installationId: 'tester-1', ownerId: 'tester-owner', role: 'TESTER', projectId: 'prj_fixture', origin: 'https://tester.example.test',
    sourceSha: 'b'.repeat(40), resources: { relayAgent: 'agt_fixtureagent', mcConnection: 'connection-fixture' }, ports: { factory: 8793, verifier: 8796, relay: 8798 },
    limits: { perWorkMicrousd: 1300000, monthlyMicrousd: 8000000, maxWorks: 4 } };
  const factory = { factoryId: 'fixture-factory', sourceDigest: h, configurationDigest: h, factoryVersion: digest({sourceDigest:h,configurationDigest:h}) }, scope = `myeve.hosted:${m.installationId}:${m.ownerId}`;
  const file = name => join(root, name), json = async (name, v) => { await privateJson(file(name), v); return file(name); };
  const files = Object.fromEntries(['profile', 'runtime', 'bundle', 'enrollment', 'mcLease'].map(name => [name, file(name + '.json')]));
  const enrollment = { schema: 'mc-owner-enrollment/v1', environment: 'APPROVED_NONPRODUCTION', installationId: m.installationId, revision: 1, ownerId: m.ownerId,
    ownerSubject: 'fixture-subject', missionControlOwnerId: 'fixture-operator', tenantId: 'fixture-tenant', projectId: 'fixture-project', connectionId: m.resources.mcConnection,
    issuer: 'https://mc.example.test', audience: m.origin, clerkIssuer: 'https://clerk.example.test', clerkAudience: 'myeve', clerkAuthorizedParty: m.origin,
    activeFrom: Date.parse(start), expiresAt: until, revokedAt: null, factoryVersion: h, executionContractSha256: h, capabilityPolicySha256: h,
    maxCostMicrousd: 1300000, maxDurationSeconds: 600, permitKeys: [{ keyId: h, publicKey, activeFrom: Date.parse(start), notAfter: until, revokedAt: null }] };
  const relay = { schema: 'factory-relay-lease-enrollment/v1', ownerId: scope, installationId: m.installationId, connectionId: m.resources.mcConnection, enrollmentRevision: 1,
    origin: 'http://127.0.0.1:8798', activeFrom: Date.parse(start), expiresAt: until, accountId: 'acct_fixtureaccount', agentId: m.resources.relayAgent,
    runtimeClientId: 'rtc_fixtureruntime', taskId: 'tsk_fixturetask', workloadId: 'wkl_fixtureworkload', audience: 'relay-pep',
    capability: { name: 'resource.myfactory.admit', version: '1.0' }, resource: { type: 'target', ids: ['fixture'] }, parameters: {},
    relayKey: { keyId: 'relay-fixture', jwk: ec } };
  const evidence = { status: 'QUALIFIED', evidenceRef: 'synthetic fixture, never live evidence' };
  const config = { manifest: m, environment: { files }, mac: { factorySourceSha: 'c'.repeat(40), relaySourceSha: 'd'.repeat(40),
    hostFile: await json('host.json', { verificationImage: 'sha256:' + h }) }, missioncontrol: { sourceSha: 'e'.repeat(40), issuer: 'https://mc.example.test', workflowId: 'fixture-workflow' } };
  const keyFile = file('public.pem'); await writeFile(keyFile, publicKey, { mode: 0o600 });
  const token = file('factory-token'); await writeFile(token, 'f'.repeat(64), { mode: 0o600 });
  config.generation = { factoryPublicFile: await json('factory-public.json', { enrollment: { agentId: m.resources.relayAgent, ownerId: scope, installationId: m.installationId,
    connectionId: m.resources.mcConnection, backendId: 'factory-fixture' }, profile: { allowedPaths: ['src/**', 'package.json'], checkCommands: ['npm run build'] },
    resultKeys: [{ factoryId: factory.factoryId, keyId: 'result-fixture', publicKey, activeFrom: start, notAfter: end }] }),
    hostFactsFile: await json('facts.json', { factory, provider: { price: {}, isolation: {}, hostedLimits: {} } }), priceCardFile: await json('price.json', { validUntil: end }),
    operationRevision: 'r1', authorizedUntil: end, repositoryPath: root, baseCommit, baseTree, appId: 'fixture-app', repository: 'fixture/project', baseBranch: 'main', reviewerLogins: ['fixture'],
    criterionId: randomUUID(), criterion: 'Fixture checks pass.', objective: 'Qualify synthetic compilation.', model: 'openai/gpt-5.4-mini', factoryClientTokenFile: token,
    qualification: { scopeId: scope, evidenceRef: 'synthetic fixture', qualifiedAt: start, expiresAt: end, mode: 'LIVE', spendEnforced: true,
      spendReview: { environment: 'LIVE', sourceDigest: h, factoryVersion: factory.factoryVersion, expiresAt: end, hardCeiling: evidence, preCallEnforcement: evidence, accounting: evidence,
        unknownRetention: evidence, completion: evidence, pricing: { ...evidence, model: 'openai/gpt-5.4-mini', revision: 'fixture-v1', validUntil: end } } },
    spendPlan: { version: 'WORK_LEDGER_V2', pricingRevision: 'fixture-v1', plannedProductiveOperations: 4, plannedCompletionOperations: 1, maxPaidOperations: 5, completionReserveMicrousd: 336864 },
    nodeVersion: 'v24.18.1', buildIssuerPublicKeyFile: keyFile, buildIssuerKeyId: 'build-fixture', verifierPublicKeyFile: keyFile, verifierKeyId: 'verifier-fixture',
    keyNotBefore: start, keyNotAfter: end, relayOrigin: 'https://relay.example.test', mcLeaseTemplate: { ...relay, schema: 'mc-relay-lease-enrollment/v1', origin: 'https://relay.example.test' },
    enrollmentTemplate: enrollment, enrollmentRevision: 1, environment: 'myeve-pb-fixture', outputBranch: 'fixture/worker', grantConnectionId: 'fixture-grant',
    missionId: randomUUID(), relayEnrollment: relay, publishingRoot: root, confirmKeyId: h, pinsFile: file('pins.json') };
  return { root, config, binary };
}

test('parameterized generation uses canonical contracts, preserves binary source hashes, and is stable across retries', async () => {
  const f = await fixture();
  try {
    const a = await generateArtifacts(f.config), b = await generateArtifacts(f.config);
    assert.deepEqual(a, b); assert.equal(a.profile.role, 'TESTER'); assert.deepEqual(a.enrollment.ownerFactoryAdapter, a.pins.ownerFactoryAdapter);
    await assertFactoryEnrollmentBinding(a.enrollment, a.runtime, a.profile);
    const previous=Object.fromEntries(['MYEVE_HOSTED_PROFILE','MYEVE_HOSTED_FACTORY_RUNTIME','MYEVE_OWNER_ID'].map(k=>[k,process.env[k]]));
    try {
      process.env.MYEVE_HOSTED_PROFILE=JSON.stringify(a.profile);process.env.MYEVE_HOSTED_FACTORY_RUNTIME=JSON.stringify(a.runtime);process.env.MYEVE_OWNER_ID=a.profile.ownerId;
      const runtime=readHostedFactoryRuntime(JSON.stringify(a.runtime),a.profile), work={id:randomUUID(),scopeId:a.profile.ownerId,title:'Confirmed hosted Tester Work',
        objective:runtime.engineering.objective,criteria:runtime.engineering.criteria,repository:runtime.engineering.profile.repository,lifecycle:'active',control:'agent',version:2,generation:1,
        criteriaVersion:1,maxCostUsd:1.3,maxDurationSeconds:600,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()};
      assert.match(assertOwnerFactoryConfiguration(work,a.enrollment,runtime),/^[a-f0-9]{64}$/,'generated Tester binding satisfies the existing canonical hosted route');
      assert.equal(a.enrollment.connectionId,f.config.generation.enrollmentTemplate.connectionId);assert.deepEqual(a.enrollment.permitKeys,f.config.generation.enrollmentTemplate.permitKeys);
      assert.equal(a.enrollment.maxCostMicrousd,f.config.generation.enrollmentTemplate.maxCostMicrousd);assert.equal(a.enrollment.expiresAt,f.config.generation.enrollmentTemplate.expiresAt);
    } finally {for(const [k,v] of Object.entries(previous)){if(v===undefined)delete process.env[k];else process.env[k]=v;}}
    for (const field of ['factoryId','sourceDigest','configurationDigest','configurationHash','profileHash','repository','agentId'])
      await assert.rejects(assertFactoryEnrollmentBinding({ ...a.enrollment, ownerFactoryAdapter: { ...a.enrollment.ownerFactoryAdapter, [field]: 'foreign' } }, a.runtime, a.profile), /FACTORY_ENROLLMENT_BINDING_MISMATCH/);
    await assert.rejects(assertFactoryEnrollmentBinding({ ...a.enrollment, ownerFactoryAdapter: undefined }, a.runtime, a.profile), /FACTORY_ENROLLMENT_BINDING_MISMATCH/);
    assert.equal(a.runtime.engineering.approvedBase.files.find(f => f.path === 'binary.fixture').sha256, hash(f.binary));
    await ensureArtifacts(f.config); const before = await readFile(f.config.environment.files.bundle);
    await ensureArtifacts(f.config); assert.deepEqual(await readFile(f.config.environment.files.bundle), before);
    assert.equal(await inspectArtifacts(f.config), true);
    f.config.manifest.role = 'OWNER'; const owner = await generateArtifacts(f.config); assert.equal(owner.profile.role, 'OWNER'); assert(owner.enrollment.ownerFactoryAdapter);
    f.config.manifest.role = 'TESTER';
    f.config.generation.enrollmentTemplate.maxCostMicrousd = 2600000;
    await assert.rejects(generateArtifacts(f.config), /ENROLLMENT_AUTHORITY_WINDOW_MISMATCH/);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});
