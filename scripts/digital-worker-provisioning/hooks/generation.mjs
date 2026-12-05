import { createPublicKey } from 'node:crypto';
import { hash, requireThat } from '../workflow.mjs';
import { secretFile } from '../postgres.mjs';
import { privateJson } from '../store.mjs';
import { readJson, exists, run, runBytes } from './common.mjs';

/** Parameterized gen-hosted/gen-enrollment-next: compile ONE fixed manifest revision, never increment it on retry. */
export async function generateArtifacts(config) {
  const m = config.manifest, g = config.generation, files = config.environment.files, id = m.installationId, scope = `myeve.hosted:${id}:${m.ownerId}`;
  const { runtimeSchema } = await import('../../../apps/eve/lib/engineering/runtime.ts');
  const { digest } = await import('../../../apps/eve/lib/engineering/contract.ts');
  const { hostedProfileSchema, HOSTED_PROFILE, HOSTED_ASSURANCE, HOSTED_ASSURANCE_LABEL } = await import('../../../apps/eve/lib/qualification/hosted-profile.ts');
  const { readHostedFactoryRuntime } = await import('../../../apps/eve/lib/engineering/factory-routing.ts');
  const { factoryExecutionConfigurationHash } = await import('../../../apps/eve/lib/engineering/factory-configuration-hash.ts');
  const { ownerLocalBundleSchema } = await import('../../../apps/eve/lib/qualification/host-source.ts');
  const { factoryRelayLeaseEnrollmentDigest } = await import('../../../apps/eve/lib/engineering/factory-relay-lease-client.ts');
  const { ownerEnrollmentSchema } = await import('../../../apps/eve/lib/missioncontrol/execution-permit.ts');
  const { relayLeaseEnrollmentSchema, relayLeaseEnrollmentDigest } = await import('../../../apps/eve/lib/missioncontrol/relay-lease-client.ts');
  const { hostedRelayLabel } = await import('../../../apps/eve/lib/qualification/hosted-confirmation.ts');
  const pub = await readJson(g.factoryPublicFile), facts = await readJson(g.hostFactsFile), host = await readJson(config.mac.hostFile), price = await readJson(g.priceCardFile);
  const factory = facts.factory;
  requireThat(typeof g.operationRevision === 'string' && /^[-A-Za-z0-9]+$/.test(g.operationRevision), 'OPERATION_REVISION_REQUIRED');
  requireThat(['profile', 'runtime', 'bundle', 'enrollment', 'mcLease'].every(name => typeof files[name] === 'string') && typeof g.pinsFile === 'string', 'GENERATED_ARTIFACT_PATHS_REQUIRED');
  requireThat(pub.enrollment.agentId === m.resources.relayAgent && pub.enrollment.ownerId === scope && pub.enrollment.installationId === id && pub.enrollment.connectionId === m.resources.mcConnection,
    'GENERATION_FACTORY_IDENTITY_MISMATCH');
  const expiresAt = Date.parse(g.authorizedUntil), exp = new Date(expiresAt).toISOString();
  requireThat(expiresAt > Date.now() && pub.resultKeys.every(k => Date.parse(k.notAfter) >= expiresAt) && Date.parse(price.validUntil) >= expiresAt, 'GENERATION_AUTHORITY_WINDOW_MISMATCH');
  const git = async (...args) => run('git', ['-C', g.repositoryPath, ...args]);
  requireThat((await git('rev-parse', `${g.baseCommit}^{tree}`)).trim() === g.baseTree, 'GENERATION_BASE_TREE_MISMATCH');
  const paths = (await git('ls-tree', '-r', '--name-only', g.baseCommit)).trim().split('\n');
  const baseFiles = [];
  for (const path of paths) baseFiles.push({ path, sha256: hash(await runBytes('git', ['-C', g.repositoryPath, 'show', `${g.baseCommit}:${path}`])) });
  const profile = { id: g.appId, version: 1, repository: g.repository, privateQualification: true, baseBranch: g.baseBranch,
    allowedPaths: pub.profile.allowedPaths, checks: [{ id: 'factory-build-tests', program: 'package.json', input: '', expectedOutput: '', expectedExitCode: 0, criterionIds: [g.criterionId] }],
    requiredCI: ['factory-build-tests'], reviewerLogins: g.reviewerLogins, policyVersion: 1, executor: 'factory-cloud', image: `node@${host.verificationImage}`,
    maxRuns: 2, maxModelRequests: 3, maxOutputTokens: 1024 };
  const engineering = runtimeSchema.parse({ mode: 'production-cloud', ownerId: m.ownerId, agentId: m.resources.relayAgent, objective: g.objective,
    criteria: [{ id: g.criterionId, statement: g.criterion, method: 'test' }], profile, approvedBase: { sha: g.baseCommit, files: baseFiles }, model: g.model });
  requireThat(g.qualification?.scopeId === scope && g.qualification.mode === 'LIVE' && g.qualification.spendEnforced === true && g.qualification.spendReview?.sourceDigest === factory.sourceDigest,
    'EXISTING_FACTORY_QUALIFICATION_REQUIRED');
  const runtime = { engineering, routing: { intent: 'PRODUCE', boundedOperationQualified: false }, commands: pub.profile.checkCommands,
    connection: { origin: `http://127.0.0.1:${m.ports.factory}`, token: await secretFile(g.factoryClientTokenFile), ...factory,
      repositoryPath: g.repositoryPath, keys: pub.resultKeys, spendPlan: g.spendPlan, spendContract: { version: 'WORK_LEDGER_V2', sourceDigest: factory.sourceDigest },
      qualification: { ...g.qualification, profileHash: digest(engineering.profile), expiresAt: exp } } };
  const buildProfileDigest = hash(JSON.stringify({ image: host.verificationImage, node: g.nodeVersion, command: 'npm run build', output: 'dist' }));
  const buildPem = await secretFile(g.buildIssuerPublicKeyFile), buildDer = createPublicKey(buildPem).export({ type: 'spki', format: 'der' });
  const issuer = { keyId: g.buildIssuerKeyId, purpose: 'STATIC_BUILD_PROVENANCE_V1', ownerId: m.ownerId, factoryId: factory.factoryId, factoryVersion: factory.factoryVersion,
    buildProfileDigest, publicKeyPem: buildPem, spkiSha256: hash(buildDer), notBefore: g.keyNotBefore, notAfter: g.keyNotAfter, revoked: false };
  requireThat(Date.parse(g.keyNotAfter) >= expiresAt, 'BUILD_KEY_WINDOW_REQUIRED');
  const verifierKeys = [{ keyId: g.verifierKeyId, publicKeyPem: await secretFile(g.verifierPublicKeyFile), activeFrom: g.keyNotBefore, notAfter: g.keyNotAfter }];
  const hosted = hostedProfileSchema.parse({ profile: HOSTED_PROFILE, role: m.role, ownerId: m.ownerId, installationId: id, servedOrigin: m.origin,
    relayOrigin: g.relayOrigin, missionControlOrigin: config.missioncontrol.issuer,
    build: { appId: g.appId, lockSha256: hash(await git('show', `${g.baseCommit}:package-lock.json`)), buildProfileDigest, issuer },
    factory: { transport: 'MAILBOX', factoryOrigin: runtime.connection.origin, verifierOrigin: `http://127.0.0.1:${m.ports.verifier}`, relayOrigin: `http://127.0.0.1:${m.ports.relay}`, ownerScope: scope, spend: 'METERED', qualificationMode: 'LIVE' },
    verifier: { assurance: HOSTED_ASSURANCE, label: HOSTED_ASSURANCE_LABEL, keys: verifierKeys, producerKeyIds: pub.resultKeys.map(k => k.keyId), producerPublicKeysPem: pub.resultKeys.map(k => k.publicKey) },
    limits: { perWorkMicrousd: m.limits.perWorkMicrousd, maxWorksPerPerson: m.limits.maxWorks, automaticIncrease: false } });
  const parsed = readHostedFactoryRuntime(JSON.stringify(runtime), hosted), pins = { configurationHash: factoryExecutionConfigurationHash(parsed), profileHash: digest(parsed.engineering.profile), scopeId: scope,
    executionContractSha256: hash(JSON.stringify({ factory, provider: { price: facts.provider.price, isolation: facts.provider.isolation, hostedLimits: facts.provider.hostedLimits }, spendPlan: g.spendPlan })),
    ownerFactoryAdapter: { factoryId: factory.factoryId, sourceDigest: factory.sourceDigest, configurationDigest: factory.configurationDigest,
      configurationHash: factoryExecutionConfigurationHash(parsed), profileHash: digest(parsed.engineering.profile), repository: g.repository, agentId: m.resources.relayAgent } };
  // A template is public enrollment metadata already approved by the sole owner. Generation cannot renew or widen it.
  const mcLease = relayLeaseEnrollmentSchema.parse({ ...g.mcLeaseTemplate, connectionId: m.resources.mcConnection, enrollmentRevision: g.enrollmentRevision, origin: hostedRelayLabel(id) });
  const enrollment = ownerEnrollmentSchema.parse({ ...g.enrollmentTemplate, installationId: id, ownerId: m.ownerId, connectionId: m.resources.mcConnection,
    revision: g.enrollmentRevision, expiresAt, factoryVersion: factory.factoryVersion, executionContractSha256: pins.executionContractSha256,
    relayLeaseEnrollmentSha256: relayLeaseEnrollmentDigest(mcLease), ...(m.role === 'OWNER' ? { ownerFactoryAdapter: pins.ownerFactoryAdapter } : {}) });
  requireThat(enrollment.expiresAt <= g.enrollmentTemplate.expiresAt && enrollment.expiresAt <= mcLease.expiresAt && enrollment.activeFrom <= Date.now() &&
    enrollment.maxCostMicrousd <= m.limits.perWorkMicrousd && enrollment.permitKeys.every(k => k.notAfter >= expiresAt && k.activeFrom <= Date.now() && k.revokedAt === null) && enrollment.revokedAt === null &&
    (m.role !== 'TESTER' || !enrollment.ownerFactoryAdapter), 'ENROLLMENT_AUTHORITY_WINDOW_MISMATCH');
  const installation = { profile: 'myeve.private-beta.owner/v1', environment: g.environment, repository: g.repository, inputCommit: g.baseCommit, inputTree: g.baseTree,
    outputBranch: g.outputBranch, operatingProfileSha256: hash(JSON.stringify(pub.profile)), factoryVersionSha256: factory.factoryVersion,
    sources: { myeve: m.sourceSha, factory: config.mac.factorySourceSha, relay: config.mac.relaySourceSha, missioncontrol: config.missioncontrol.sourceSha } };
  const stage = (n, key, purpose) => ({ stage: n, workCeilingMicrousd: m.limits.perWorkMicrousd, operations: [{ key, purpose, reserveMicrousd: purpose === 'VERIFIER' ? 650000 : m.limits.perWorkMicrousd }] });
  const bundle = ownerLocalBundleSchema.parse({ version: 2, profile: 'myeve.private-beta.owner/v1', installation: 'owner-local', ownerId: m.ownerId, notAfter: exp,
    template: { installation, plan: { slot: 'Q1', stages: [stage(1, 's1-coding' + g.operationRevision, 'CODING'), stage(2, 's2-coding' + g.operationRevision, 'CODING'), stage(3, 's3-factory' + g.operationRevision, 'FACTORY'), stage(4, 's4-verifier' + g.operationRevision, 'VERIFIER')] } },
    credentials: { accounting: 'QDEV_ACCOUNTING_CREDENTIAL', relay: 'QDEV_RELAY_LEASE_CREDENTIAL', accountingDatabaseUrl: 'QDEV_ACCOUNTING_DATABASE_URL', journalDatabaseUrl: 'QDEV_JOURNAL_DATABASE_URL' },
    relay: { origin: hosted.relayOrigin, grant: { connectionId: g.grantConnectionId, repository: g.repository, baseCommit: g.baseCommit, outputBranch: g.outputBranch,
      permissions: { metadata: 'read', contents: 'write', actions: 'read', deployments: 'read' }, repositoryAdmin: false, workflowEdit: false, productionDeployment: false } }, conversation: {},
    assembly: { slot: 'Q1', workIds: { stage1: 'hosted-per-request', stage2: 'hosted-per-request-2', stage3: 'hosted-per-request-3' }, baseline: { commit: g.baseCommit, tree: g.baseTree },
      capability: { clientId: 'myeve', backendId: pub.enrollment.backendId, missionId: g.missionId, signerEnv: 'QDEV_MYEVE_SOURCE_SIGNER', relay: { enrollment: g.relayEnrollment,
        enrollmentSha256: factoryRelayLeaseEnrollmentDigest(g.relayEnrollment, { ownerLocalLoopback: true }), revision: g.relayEnrollment.enrollmentRevision, credentialEnv: 'QDEV_RELAY_LEASE_CREDENTIAL', workloadTokenEnv: 'QDEV_RELAY_WORKLOAD_TOKEN' } },
      verifier: { origin: hosted.factory.verifierOrigin, credentialEnv: 'QDEV_VERIFIER_CREDENTIAL', keys: verifierKeys, producerKeyIds: hosted.verifier.producerKeyIds, producerPublicKeysPem: hosted.verifier.producerPublicKeysPem },
      build: { appId: g.appId, lockSha256: hosted.build.lockSha256, packageSha256: hash(await git('show', `${g.baseCommit}:package.json`)), image: host.verificationImage, nodeVersion: g.nodeVersion, buildProfileDigest, issuer, signerEnv: 'QDEV_BUILD_ISSUER_PEM' },
      publishing: { root: g.publishingRoot, installationId: id }, servedOrigin: m.origin,
      hostedConfirmation: { signerEnv: 'MYEVE_SOFIE_CONFIRM_KEY', submitterEnv: 'MYEVE_SOFIE_CONFIRM_SUBMITTER', connectionSecretEnv: 'MYEVE_SOFIE_MC_CONNECTION_SECRET', keyId: g.confirmKeyId,
        workflowId: config.missioncontrol.workflowId, stage: { maxCostUsd: m.limits.perWorkMicrousd / 1e6, maxDurationSeconds: 600, budgetMinutes: 90, requestDeadlineSeconds: 590 } } } });
  return { profile: hosted, runtime, bundle, enrollment, mcLease, pins };
}

export async function ensureArtifacts(config) {
  const generated = await generateArtifacts(config);
  for (const [name, value] of Object.entries(generated)) {
    const file = name === 'pins' ? config.generation.pinsFile : config.environment.files[name];
    if (await exists(file)) requireThat(hash(await readJson(file)) === hash(value), 'GENERATED_ARTIFACT_CONFLICT_' + name);
    else await privateJson(file, value);
  }
}
export async function inspectArtifacts(config) {
  const generated = await generateArtifacts(config);
  for (const [name, value] of Object.entries(generated)) {
    const file = name === 'pins' ? config.generation.pinsFile : config.environment.files[name];
    if (!await exists(file)) return false;
    requireThat(hash(await readJson(file)) === hash(value), 'GENERATED_ARTIFACT_CONFLICT_' + name);
  }
  return true;
}
