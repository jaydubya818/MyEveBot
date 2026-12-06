import { createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { hash, requireThat } from '../workflow.mjs';
import { privateJson } from '../store.mjs';
import { readJson, exists } from './common.mjs';
import { secretFile } from '../postgres.mjs';
import { relayRuntime, recoverWorkloadToken, relayIdentities } from './relay-runtime.mjs';

// Same schema/crypto/audit/Passport path as hosted-relay/seed.mts. Stable IDs and prewritten bootstrap material replace destructive refresh/reset.
const config = await readJson(process.argv[2]), m = config.manifest, cfg = config.relay;
const { signer, load } = await relayRuntime(config, false);
const { db, withTransaction, migrateDatabase, closeDatabasesForTests } = await load('lib/db.ts');
const schema = await load('lib/db/schema.ts');
const { hashPassword, hashSecret } = await load('lib/crypto.ts');
const { appendAuditRecordInTransaction } = await load('lib/v2/evidence/audit.ts');
const { registerCapabilityDefinition, publishRelaySafetyPolicy } = await load('lib/v2/policy/index.ts');
const { issueAgentPassport } = await load('lib/v2/passports.ts');
const { exchangeWorkloadBootstrap } = await load('lib/v2/leases.ts');
const { canonicalJson } = await load('lib/v2/contracts/canonical.ts');
const { purposeSigner } = await load('lib/v2/evidence/signing-provider.ts');
const { and, eq, isNull } = createRequire(cfg.repository + '/package.json')('drizzle-orm');
const scope = `myeve.hosted:${m.installationId}:${m.ownerId}`;
requireThat(cfg.allowInitialization === true && Date.parse(cfg.authorizedUntil) > Date.now(), 'RELAY_INITIALIZATION_NOT_AUTHORIZED');
// Renewal (MyEveBot #128): generation >= 2 issues the next workload; it needs its own key, bootstrap secret and record (never reused).
const generation = cfg.workloadGeneration ?? 1;
requireThat(generation === 1 || (cfg.allowPassportRenewal === true && ![cfg.workloadKeyFile, cfg.bootstrapSecretFile, cfg.bootstrapRecordFile].some(f => /\/(relay-workload\.ed25519\.pem|relay-bootstrap-secret|bootstrap\.json)$/.test(f))),
  'RELAY_RENEWAL_MATERIAL_REQUIRED');
const credential = await secretFile(config.environment.files.relayCredential), bootstrapSecret = await secretFile(cfg.bootstrapSecretFile);
const key = createPrivateKey(await secretFile(cfg.workloadKeyFile)), publicKey = createPublicKey(key).export({ type: 'spki', format: 'pem' }).toString();
const ids = relayIdentities(scope, m.installationId, m.resources.relayAgent, generation);
if (await exists(cfg.bootstrapRecordFile)) requireThat(hash(await readJson(cfg.bootstrapRecordFile)) === hash(ids), 'RELAY_BOOTSTRAP_BINDING_CHANGED');
else await privateJson(cfg.bootstrapRecordFile, ids); // durable before any external effect; contains no credential values
await migrateDatabase();
const database = db();
try {
  const known = await database.select().from(schema.accounts);
  requireThat(known.every(a => a.id === ids.accountId), 'RELAY_DATABASE_NOT_ISOLATED');
  await withTransaction(async tx => {
    const stamp = new Date().toISOString();
    await tx.insert(schema.accounts).values({ id: ids.accountId, name: 'MyEve ' + m.installationId, createdAt: stamp, updatedAt: stamp }).onConflictDoNothing();
    await tx.insert(schema.users).values({ id: ids.userId, accountId: ids.accountId, email: m.installationId + '@relay.invalid', name: m.ownerId, role: 'OWNER', passwordHash: hashPassword(credential), createdAt: stamp }).onConflictDoNothing();
    await tx.insert(schema.principals).values({ id: ids.principalId, type: 'HUMAN', userId: ids.userId, displayName: m.ownerId, createdAt: stamp, updatedAt: stamp }).onConflictDoNothing();
    await tx.insert(schema.accountMemberships).values({ accountId: ids.accountId, principalId: ids.principalId, role: 'OWNER', createdAt: stamp, updatedAt: stamp }).onConflictDoNothing();
    const [client] = await tx.select().from(schema.runtimeClients).where(eq(schema.runtimeClients.id, ids.runtimeClientId)).limit(1);
    if (client) requireThat(client.accountId === ids.accountId && client.secretHash === hashSecret(credential) && !client.revokedAt, 'RELAY_RUNTIME_CREDENTIAL_CONFLICT');
    else {
      await tx.insert(schema.runtimeClients).values({ id: ids.runtimeClientId, accountId: ids.accountId, displayName: m.installationId, selfDeclaredProduct: 'custom', secretHash: hashSecret(credential), prefix: credential.slice(0, 14) });
      await appendAuditRecordInTransaction(tx, { accountId: ids.accountId, actorPrincipalId: ids.principalId, runtimeClientId: ids.runtimeClientId, eventType: 'runtime_client.registered', outcome: 'SUCCESS', details: { selfDeclaredProduct: 'custom', verificationStatus: 'SELF_DECLARED' } }, signer);
    }
    const [agent] = await tx.select().from(schema.agents).where(eq(schema.agents.id, ids.agentId)).limit(1);
    if (agent) requireThat(agent.accountId === ids.accountId, 'RELAY_AGENT_CONFLICT');
    else { await tx.insert(schema.agents).values({ id: ids.agentId, accountId: ids.accountId, name: 'Sofie ' + m.installationId, description: 'MyEve ' + m.installationId, status: 'DRAFT', createdAt: stamp, updatedAt: stamp });
      await appendAuditRecordInTransaction(tx, { accountId: ids.accountId, actorPrincipalId: ids.principalId, agentId: ids.agentId, eventType: 'agent.created', outcome: 'SUCCESS', occurredAt: stamp }, signer); }
  });
  const capabilities = ['resource.myfactory.admit', 'resource.missioncontrol.admit'];
  for (const name of capabilities) {
    const [old] = await database.select().from(schema.capabilityDefinitions).where(and(eq(schema.capabilityDefinitions.name, name), eq(schema.capabilityDefinitions.version, '1.0'))).limit(1);
    if (old) requireThat(old.enabled && old.effectClass === 'read' && old.riskClass === 'low' && old.meteringDimensions.length === 0, 'RELAY_CAPABILITY_CONFLICT');
    else await registerCapabilityDefinition({ name, version: '1.0', domain: 'resource', description: 'MyEve hosted admission', effectClass: 'read', riskClass: 'low', resourceType: 'target', inputSchema: {}, outputSchema: {}, meteringDimensions: [] }, signer);
  }
  const policyName = 'hosted-' + m.installationId + '-safety', rules = capabilities.map((name, i) => ({ id: m.installationId + '-' + i, effect: 'ALLOW', match: { capability: { name, version: '1.0' } }, reasonCode: 'ALLOWED_BY_POLICY' }));
  const [policy] = await database.select().from(schema.policyBundles).where(and(eq(schema.policyBundles.name, policyName), eq(schema.policyBundles.status, 'ACTIVE'))).limit(1);
  if (policy) requireThat(hash(policy.rules) === hash(rules), 'RELAY_POLICY_CONFLICT');
  else await publishRelaySafetyPolicy({ name: policyName, rules }, signer);
  const passports = await database.select().from(schema.agentPassports).where(and(eq(schema.agentPassports.accountId, ids.accountId), eq(schema.agentPassports.agentId, ids.agentId)));
  const current = passports.some(p => p.status === 'ACTIVE' && !p.revokedAt && Date.parse(p.expiresAt) === Date.parse(cfg.authorizedUntil) &&
    hash(p.payload?.capabilityEligibility) === hash(capabilities.map(name => ({ name, version: '1.0' }))) && hash(p.payload?.policyReferences) === hash([policyName]));
  // Renewal re-issues the same Passport (same eligibility/policy) to the authorized window, as the owner's seed-refresh does; never wider.
  if (passports.length) requireThat(current || cfg.allowPassportRenewal === true, 'RELAY_EXISTING_PASSPORT_INACTIVE');
  if (!current) await issueAgentPassport({ accountId: ids.accountId, agentId: ids.agentId, ownerPrincipalId: ids.principalId, policy: { trustTier: 'HIGH_ASSURANCE',
    capabilityEligibility: capabilities.map(name => ({ name, version: '1.0' })), policyReferences: [policyName], budgetReferences: [],
    allowedEnvironments: { providerIds: ['relay-managed'], minimumAssurance: 'managed-equivalent' }, dataAccess: [], expiresAt: cfg.authorizedUntil } }, signer);
  const thumbprint = 'sha256:' + hash(createPublicKey(publicKey).export({ type: 'spki', format: 'der' }));
  await withTransaction(async tx => {
    const [workload] = await tx.select().from(schema.workloads).where(eq(schema.workloads.id, ids.workloadId)).limit(1);
    if (workload) requireThat(workload.accountId === ids.accountId && workload.agentId === ids.agentId && workload.runtimeClientId === ids.runtimeClientId && workload.taskId === ids.taskId &&
      workload.publicKeyThumbprint === thumbprint && !workload.revokedAt && Date.parse(workload.expiresAt) === Date.parse(cfg.authorizedUntil) && Date.parse(workload.expiresAt) > Date.now(), 'RELAY_WORKLOAD_CONFLICT');
    else {
      await tx.insert(schema.workloads).values({ id: ids.workloadId, accountId: ids.accountId, agentId: ids.agentId, runtimeClientId: ids.runtimeClientId, taskId: ids.taskId,
        providerId: 'relay-managed', assurance: 'managed-equivalent', audience: 'relay-pep', publicKeyPem: publicKey, publicKeyThumbprint: thumbprint, expiresAt: cfg.authorizedUntil });
      await tx.insert(schema.workloadBootstraps).values({ id: ids.bootstrapId, accountId: ids.accountId, workloadId: ids.workloadId, secretHash: hashSecret(bootstrapSecret), expiresAt: new Date(Math.min(Date.now() + 120000, Date.parse(cfg.authorizedUntil))).toISOString() });
      await appendAuditRecordInTransaction(tx, { accountId: ids.accountId, agentId: ids.agentId, runtimeClientId: ids.runtimeClientId, taskId: ids.taskId, eventType: 'workload.bootstrap_created', outcome: 'SUCCESS', details: { workloadId: ids.workloadId, bootstrapId: ids.bootstrapId, publicKeyThumbprint: thumbprint } }, signer);
    }
  });
  let [workload] = await database.select().from(schema.workloads).where(eq(schema.workloads.id, ids.workloadId)).limit(1), token;
  if (workload.status === 'BOOTSTRAPPING') {
    // Resume the same unconsumed bootstrap inside its existing authorized workload window; never replace a consumed or revoked one.
    const [bootstrap] = await database.select().from(schema.workloadBootstraps).where(eq(schema.workloadBootstraps.id, ids.bootstrapId)).limit(1);
    requireThat(bootstrap && !bootstrap.consumedAt && bootstrap.secretHash === hashSecret(bootstrapSecret), 'RELAY_BOOTSTRAP_RECOVERY_DENIED');
    const renewed = await database.update(schema.workloadBootstraps).set({ expiresAt: new Date(Math.min(Date.now() + 120000, Date.parse(cfg.authorizedUntil))).toISOString() })
      .where(and(eq(schema.workloadBootstraps.id, ids.bootstrapId), eq(schema.workloadBootstraps.workloadId, ids.workloadId), isNull(schema.workloadBootstraps.consumedAt))).returning();
    requireThat(renewed.length === 1, 'RELAY_BOOTSTRAP_RECOVERY_DENIED');
    const proofSignature = sign(null, Buffer.from(`relay-workload-bootstrap:${ids.bootstrapId}:${ids.workloadId}`), key).toString('base64url');
    token = (await exchangeWorkloadBootstrap({ accountId: ids.accountId, secret: bootstrapSecret, proofSignature }, signer)).token;
  } else {
    requireThat(workload.status === 'ACTIVE' && workload.activatedAt && Date.parse(workload.expiresAt) > Date.now(), 'RELAY_WORKLOAD_INACTIVE');
    // Recover the exact signed claims after an activation acknowledgment was lost; never create another workload or extend its lifetime.
    token = await recoverWorkloadToken({ workload, expected: ids, authorizedUntil: cfg.authorizedUntil, issuer: process.env.RELAY_ISSUER_URL || 'https://relay.local', signer: purposeSigner(signer, 'session'), canonicalJson });
  }
  [workload] = await database.select().from(schema.workloads).where(eq(schema.workloads.id, ids.workloadId)).limit(1);
  const coordination = { signer: (await readJson(cfg.permitSignerFile)).signer, destinations: cfg.destinations.map(d => ({ ...d, accountId: ids.accountId, agentId: ids.agentId })) };
  requireThat(coordination.destinations.length === 2 && coordination.destinations.every(d => d.ownerId === scope && d.installationId === m.installationId), 'RELAY_DESTINATION_CONFLICT');
  const state = { ...ids, credential, workloadIdentityToken: token, workloadExpiresAt: workload.expiresAt, coordination };
  await writeFile(config.environment.files.relayToken, token + '\n', { mode: 0o600 });
  await privateJson(cfg.stateFile, state);
  const { hostedRelayLabel } = await import('../../../apps/eve/lib/qualification/hosted-confirmation.ts');
  const enrollment = { ...cfg.enrollment, accountId: ids.accountId, agentId: ids.agentId, runtimeClientId: ids.runtimeClientId, taskId: ids.taskId, workloadId: ids.workloadId,
    ownerId: scope, installationId: m.installationId, connectionId: m.resources.mcConnection, origin: `http://127.0.0.1:${m.ports.relay}`, expiresAt: Date.parse(workload.expiresAt) };
  await privateJson(cfg.enrollmentFile, enrollment);
  await privateJson(cfg.mcLeaseTemplateFile, { ...enrollment, schema: 'mc-relay-lease-enrollment/v1', origin: hostedRelayLabel(m.installationId), capability: { name: capabilities[1], version: '1.0' }, resource: cfg.mcResource });
  console.log(JSON.stringify({ installationId: m.installationId, seeded: true }));
} finally { await closeDatabasesForTests(); }
