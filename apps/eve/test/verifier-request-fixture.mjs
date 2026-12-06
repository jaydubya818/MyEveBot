// Synthetic cryptographic fixture only. No private custody, network, Docker or paid provider.
import { generateKeyPairSync, createPublicKey, randomUUID, createHash, sign } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { digest } from '../lib/engineering/contract.ts';
import { ownerFactoryWorkMaterial } from '../lib/missioncontrol/owner-factory-binding.ts';
import { permitFixture } from '../lib/missioncontrol/permit-test-fixture.ts';
import { deriveOwnerJourney } from '../lib/qualification/owner-request.ts';
import { ownerLocalRequestRuntime } from '../lib/qualification/owner-local-confirmation.ts';
import { stage3ResultFixture } from '../lib/qualification/hosted-mac-job-test-fixture.ts';
import { macBuildAuthority } from '../lib/qualification/hosted-mac-job.ts';
import { StaticArtifactCandidate } from '../../../packages/myapps/src/static-artifact.ts';
import { attestStaticBuild } from '../lib/qualification/static-build-export.ts';

export async function requestFixture(request = 'Build a React task management application with the ability to create, edit, complete, and delete tasks.', shared,
  target = shared?.target ?? { ownerId: 'jay', installationId: 'jay', role: 'OWNER' }, timing={}) {
  const ownerId=target.ownerId, installationId=target.installationId;
  const now = Date.now(), workId = randomUUID(), f = stage3ResultFixture({ ownerId, deadline: new Date(now + 600000).toISOString(), candidateBody: request,
    issuedAt: new Date(now+(timing.factoryOffsetMs??60000)).toISOString(), noChange: timing.noChange,
    ...(shared ? { key: { privateKey: shared.factory.privateKey, publicKey: createPublicKey(shared.factory.privateKey) } } : {}) });
  const h = 'a'.repeat(64), start = '2026-01-01T00:00:00.000Z', end = '2099-01-01T00:00:00.000Z';
  // timing.templateInput simulates a multi-stage journey: the template holds the stage-1 baseline while the signed final stage builds on a later input.
  const baseInput = timing.templateInput ?? { commit: f.binding.inputCommit, tree: f.binding.inputTree };
  const template = { installation: { profile: 'myeve.private-beta.owner/v1', environment: 'myeve-pb-fixture', repository: 'fixture/app', inputCommit: baseInput.commit,
    inputTree: baseInput.tree, outputBranch: 'fixture/requests', operatingProfileSha256: h, factoryVersionSha256: f.binding.factoryVersion,
    sources: { myeve: '1'.repeat(40), factory: '2'.repeat(40), relay: '3'.repeat(40), missioncontrol: '4'.repeat(40) } },
    plan: { slot: 'Q1', stages: [1, 2, 3, 4].map(stage => ({ stage, workCeilingMicrousd: 1300000,
      operations: [{ key: 'stage-' + stage, purpose: stage === 4 ? 'VERIFIER' : stage === 3 ? 'FACTORY' : 'CODING', reserveMicrousd: 650000 }] })) } };
  const bundle = { version: 2, profile: 'myeve.private-beta.owner/v1', installation: 'owner-local', ownerId, notAfter: end, template,
    credentials: { accounting: 'QDEV_ACCOUNTING_CREDENTIAL', relay: 'QDEV_RELAY_LEASE_CREDENTIAL', accountingDatabaseUrl: 'QDEV_ACCOUNTING_DATABASE_URL', journalDatabaseUrl: 'QDEV_JOURNAL_DATABASE_URL' },
    relay: { origin: 'https://relay.example.test', grant: { connectionId: 'fixture-grant', repository: 'fixture/app', baseCommit: f.binding.inputCommit,
      outputBranch: 'fixture/requests', permissions: { metadata: 'read', contents: 'write', actions: 'read', deployments: 'read' }, repositoryAdmin: false, workflowEdit: false, productionDeployment: false } }, conversation: {} };
  const engineering = shared?.pins.engineering ?? { mode: 'production-cloud', ownerId, agentId: 'sofie', objective: 'Pinned installation objective',
    criteria: [{ id: randomUUID(), statement: 'Checks pass', method: 'test' }],
    profile: { id: 'fixture-app', version: 1, repository: 'fixture/app', privateQualification: true, baseBranch: 'main', allowedPaths: ['src/**'],
      checks: [{ id: 'fixture', program: 'src/check.js', input: '', expectedOutput: '', expectedExitCode: 0, criterionIds: ['00000000-0000-4000-8000-000000000001'] }], requiredCI: ['CI'], reviewerLogins: ['fixture'], policyVersion: 1, executor: 'factory-cloud', image: 'node@sha256:' + h, maxRuns: 2, maxModelRequests: 3, maxOutputTokens: 1024 },
    approvedBase: { sha: f.binding.inputCommit, files: [{path:'package.json',sha256:h}] }, model: 'openai/gpt-5.4-mini' };
  const derived = deriveOwnerJourney({ ownerId, template, request }), runtime = ownerLocalRequestRuntime({ engineering }, { request, planSha256: derived.planSha256 });
  const work = { id: workId, scopeId: ownerId, title: 'Stage 3/3', objective: runtime.engineering.objective, repository: 'fixture/app', lifecycle: 'active', control: 'agent',
    version: 1, generation: 1, criteriaVersion: 1, criteria: runtime.engineering.criteria, maxCostUsd: 1.3, maxDurationSeconds: 600,
    createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString() };
  const permit = permitFixture({ ownerId, workId, workVersion: 1, workGeneration: 1, tupleSha256: h, maxCostMicrousd: 1300000, maxDurationSeconds: 600 }, now);
  const e = shared ? structuredClone(shared.pins.enrollment) : permit.enrollment, signer = shared?.permit ?? permit;
  e.installationId = installationId; e.factoryVersion = f.binding.factoryVersion;
  e.ownerFactoryAdapter = { factoryId: f.binding.factoryId, sourceDigest: f.binding.sourceDigest, configurationDigest: f.binding.configurationDigest,
    configurationHash: h, profileHash: digest(engineering.profile), repository: 'fixture/app', agentId: 'sofie' };
  const material = ownerFactoryWorkMaterial(work, e);
  Object.assign(permit.document, Object.fromEntries(['ownerId','ownerSubject','missionControlOwnerId','installationId','connectionId','tenantId','projectId','issuer','audience'].map(k => [k,e[k]])),
    { enrollmentRevision: e.revision, admission: { ...permit.document.admission, factoryVersion: e.factoryVersion }, work: { ...permit.document.work, tupleSha256: digest(material) } });
  const issuer = shared?.issuer ?? generateKeyPairSync('ed25519'), publicKey = issuer.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const hosted = shared?.pins.hosted ?? { profile: 'myeve.private-beta.hosted/v1', role: target.role, ownerId, installationId, servedOrigin: 'https://sofie.example.test',
    relayOrigin: 'https://relay.example.test', missionControlOrigin: e.issuer,
    build: { appId: 'myeve-dashboard', lockSha256: f.binding.lockSha256, buildProfileDigest: f.binding.buildProfileDigest,
      issuer: { keyId: 'fixture-build', purpose: 'STATIC_BUILD_PROVENANCE_V1', ownerId, factoryId: f.binding.factoryId, factoryVersion: f.binding.factoryVersion,
        buildProfileDigest: f.binding.buildProfileDigest, publicKeyPem: publicKey, spkiSha256: createHash('sha256').update(issuer.publicKey.export({ type: 'spki', format: 'der' })).digest('hex'),
        notBefore: start, notAfter: end, revoked: false } },
    factory: { transport: 'MAILBOX', factoryOrigin: 'http://127.0.0.1:8793', verifierOrigin: 'http://127.0.0.1:8796', relayOrigin: 'http://127.0.0.1:8798', ownerScope: `myeve.hosted:${installationId}:${ownerId}`, spend: 'METERED', qualificationMode: 'LIVE' },
    verifier: { assurance: 'PRIVATE_BETA_LOCAL', label: "automated checks on the owner's machine, not independent custody", keys: [{keyId:'fixture-verifier',publicKeyPem:publicKey,activeFrom:start,notAfter:end}], producerKeyIds: [f.resultKey.keyId], producerPublicKeysPem: [f.resultKey.publicKey] },
    limits: { perWorkMicrousd: 1300000, maxWorksPerPerson: 4, automaticIncrease: false } };
  const pins = { enrollment: e, bundle, engineering, hosted, resultKeys: [f.resultKey] };
  const bytes = Buffer.from('<!doctype html><button>' + request + '</button>'), sha = value => createHash('sha256').update(value).digest('hex');
  const inventory = { schema: 'myeve.dashboard.build-inventory/v1', scope: 'BROWSER_BUILD_ONLY', sourceCommit: f.candidate.commit, sourceTree: f.candidate.tree,
    lockSha256: f.binding.lockSha256, node: 'v24.18.1', files: [{ path: 'dist/index.html', bytes: bytes.length, sha256: sha(bytes) }], independentVerification: 'NOT_ESTABLISHED', signedResult: false, releaseQualified: false };
  const retained = await StaticArtifactCandidate.retain(inventory, { sourceCommit: f.candidate.commit, sourceTree: f.candidate.tree, lockSha256: f.binding.lockSha256 }, async () => bytes);
  const binding = { ...f.binding, workId }, candidate = { ...f.candidate, buildArtifactSha256: retained.artifactDigest.slice(7) };
  const buildRequest = { schema: 'myeve.hosted-mac-build-request/v2', candidate: f.candidate, binding, ...derived.binding,
    protectedSpecificationSha256: derived.project.protectedSpecificationSha256, appId: hosted.build.appId, authority: macBuildAuthority(hosted, f.signed) };
  const builtAt = new Date(now + (timing.buildOffsetMs??120000)).toISOString();
  const claim = await attestStaticBuild({ binding, artifact: retained, keyId: 'fixture-build', builtAt, sign: msg => sign(null, Buffer.from(msg), issuer.privateKey) });
  const signPermit = () => signer.signPermit(permit.document), signReceipt = () => signer.signReceipt({ ...signer.receiptDocument(permit.document), issuedAt: now, expiresAt: now + 10000 });
  const evidence = { currentEnrollment: structuredClone(e), work, tupleMaterial: material, permit: signPermit(), receipt: signReceipt(), revoked: false,
    build: { request: buildRequest, state: 'VERIFIED', submission: { schema: 'myeve.hosted-mac-build-upload/v1', candidate: f.candidate, inventory, lockSha256: f.binding.lockSha256, claim }, artifactSha256: candidate.buildArtifactSha256 } };
  const root = await mkdtemp(join(tmpdir(), 'request-verifier-')); await mkdir(join(root, 'dist')); await writeFile(join(root, 'dist/index.html'), bytes);
  const artifact = { dir: root, artifactSha256: candidate.buildArtifactSha256, inventoryDigest: retained.inventoryDigest, files: inventory.files };
  return { target, pins, evidence, candidate, artifact, derived, permit, issuer, factory: f, builtAt, now: now + 900000,
    source: { inventory, pins: { sourceCommit: f.candidate.commit, sourceTree: f.candidate.tree, lockSha256: f.binding.lockSha256 }, artifact: retained },
    resign: () => { evidence.permit = signPermit(); evidence.receipt = signReceipt(); },
    cleanup: () => rm(root, { recursive: true, force: true }) };
}
