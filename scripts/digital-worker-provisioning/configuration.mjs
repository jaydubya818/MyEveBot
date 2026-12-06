import { hash, requireThat } from './workflow.mjs';
import { databaseIdentity, secretFile } from './postgres.mjs';
import { privateJson } from './store.mjs';

/** Existing hosted OWNER and TESTER routes both bind the same installation-scoped Factory metadata.
 * This is not an execution grant: canonical permit/capability/admission and Alpha exclusion still apply. */
export async function assertFactoryEnrollmentBinding(enrollment, runtime, profile) {
  const { readHostedFactoryRuntime } = await import('../../apps/eve/lib/engineering/factory-routing.ts');
  const { factoryExecutionConfigurationHash } = await import('../../apps/eve/lib/engineering/factory-configuration-hash.ts');
  const { digest } = await import('../../apps/eve/lib/engineering/contract.ts');
  const parsed = readHostedFactoryRuntime(JSON.stringify(runtime), profile), c = parsed.connection;
  const expected = { factoryId: c.factoryId, sourceDigest: c.sourceDigest, configurationDigest: c.configurationDigest,
    configurationHash: factoryExecutionConfigurationHash(parsed), profileHash: digest(parsed.engineering.profile),
    repository: parsed.engineering.profile.repository, agentId: parsed.engineering.agentId };
  requireThat(enrollment.ownerId === profile.ownerId && enrollment.installationId === profile.installationId &&
    enrollment.factoryVersion === c.factoryVersion && hash(enrollment.ownerFactoryAdapter ?? null) === hash(expected), 'FACTORY_ENROLLMENT_BINDING_MISMATCH');
}

/** One semantic credential reference supplies all of its environment aliases; no credential generation or values in manifests. */
export async function environmentConfiguration(manifest, files) {
  const { hostedProfileSchema, hostedTesterProfile } = await import('../../apps/eve/lib/qualification/hosted-profile.ts');
  const { readHostedFactoryRuntime } = await import('../../apps/eve/lib/engineering/factory-routing.ts');
  const { ownerLocalBundleSchema } = await import('../../apps/eve/lib/qualification/host-source.ts');
  const json = async key => { requireThat(files[key], 'CONFIGURATION_FILE_REQUIRED_' + key); return JSON.parse(await secretFile(files[key])); };
  const profile = hostedProfileSchema.parse(await json('profile'));
  const bundle = ownerLocalBundleSchema.parse(await json('bundle'));
  const runtime = await json('runtime');
  readHostedFactoryRuntime(JSON.stringify(runtime), profile);
  requireThat(profile.installationId === manifest.installationId && profile.ownerId === manifest.ownerId && profile.role === manifest.role && profile.servedOrigin === manifest.origin,
    'HOSTED_IDENTITY_MISMATCH');
  if (manifest.ports) for (const service of ['factory', 'verifier', 'relay'])
    requireThat(profile.factory[service + 'Origin'] === `http://127.0.0.1:${manifest.ports[service]}`, 'HOSTED_PORT_MISMATCH');
  requireThat(bundle.ownerId === manifest.ownerId && bundle.assembly.publishing.installationId === manifest.installationId &&
    bundle.template.installation.sources.myeve === manifest.sourceSha, 'BUNDLE_IDENTITY_MISMATCH');
  const enrollment = await json('enrollment');
  requireThat(enrollment.installationId === manifest.installationId && enrollment.ownerId === manifest.ownerId && enrollment.connectionId === manifest.resources.mcConnection, 'ENROLLMENT_IDENTITY_MISMATCH');
  await assertFactoryEnrollmentBinding(enrollment, runtime, profile);
  const entries = new Map();
  const put = (key, value, type = 'sensitive') => {
    requireThat(typeof value === 'string' && value.length > 0 && !key.startsWith('NEXT_PUBLIC_'), 'INVALID_ENVIRONMENT_VALUE');
    entries.set(key, { key, value, type, target: ['production'] });
  };
  const literal = (key, value) => put(key, value, 'plain');
  const raw = async (key, ref) => { requireThat(files[ref], 'CREDENTIAL_REFERENCE_REQUIRED_' + ref); put(key, await secretFile(files[ref])); };
  literal('MYEVE_OWNER_ID', manifest.ownerId);
  literal('MYEVE_CAPABILITY_INSTALLATION_ID', manifest.installationId);
  literal('MYEVE_CAPABILITY_ORIGIN', manifest.origin);
  literal('MYEVE_CAPABILITY_ENVIRONMENT', 'qualification');
  literal('MYEVE_CAPABILITY_CONTROL_ENABLED', 'true');
  literal('MYEVE_EXTERNAL_ALPHA_HOSTED_BETA', 'true');
  literal('MYEVE_QDEV_ENABLED', 'true');
  literal('MYEVE_QDEV_OWNER_COHORTS', 'true');
  literal('MYEVE_MISSIONCONTROL_MODE', 'APPROVED_NONPRODUCTION');
  literal('MYEVE_MISSIONCONTROL_CAPABILITY_AGENT_ID', manifest.resources.relayAgent);
  literal('MYEVE_MISSIONCONTROL_CAPABILITY_BACKEND_ID', 'missioncontrol-hosted-' + manifest.installationId);
  literal('MYEVE_HOSTED_PROFILE', JSON.stringify(profile));
  literal('MYEVE_QDEV_HOST_BUNDLE', JSON.stringify(bundle));
  put('MYEVE_HOSTED_FACTORY_RUNTIME', JSON.stringify(runtime));
  literal('MYEVE_MISSIONCONTROL_RELAY_LEASE_JSON', JSON.stringify(await json('mcLease')));
  const mappings = {
    DATABASE_URL: 'appRuntimeUrl', DATABASE_URL_UNPOOLED: 'appDirectUrl', MYEVE_CAPABILITY_DATABASE_URL: 'appRuntimeUrl',
    QDEV_ACCOUNTING_DATABASE_URL: 'accountingRuntimeUrl', QDEV_JOURNAL_DATABASE_URL: 'journalRuntimeUrl',
    MYEVE_CAPABILITY_PROPAGATION_JSON: 'capabilitySigner', QDEV_MYEVE_SOURCE_SIGNER: 'sourceSigner',
    MYEVE_SOFIE_CONFIRM_KEY: 'confirmKey', MYEVE_SOFIE_CONFIRM_SUBMITTER: 'confirmSubmitter', MYEVE_SOFIE_MC_CONNECTION_SECRET: 'mcSecret',
    QDEV_ACCOUNTING_CREDENTIAL: 'accountingCredential', QDEV_RELAY_LEASE_CREDENTIAL: 'relayCredential',
    MYEVE_MISSIONCONTROL_RELAY_RUNTIME_CREDENTIAL: 'relayCredential', QDEV_RELAY_WORKLOAD_TOKEN: 'relayToken',
    MYEVE_MISSIONCONTROL_RELAY_WORKLOAD_TOKEN: 'relayToken', QDEV_VERIFIER_CREDENTIAL: 'verifierCredential', QDEV_BUILD_ISSUER_PEM: 'buildIssuerKey',
  };
  for (const [key, ref] of Object.entries(mappings)) await raw(key, ref);
  for (const [key, resource] of [['DATABASE_URL', 'appDatabase'], ['DATABASE_URL_UNPOOLED', 'appDatabase'],
    ['QDEV_ACCOUNTING_DATABASE_URL', 'accountingDatabase'], ['QDEV_JOURNAL_DATABASE_URL', 'journalDatabase']])
    requireThat(databaseIdentity(entries.get(key).value) === manifest.resources[resource], 'ENVIRONMENT_DATABASE_MISMATCH');
  if (manifest.role === 'TESTER') {
    literal('EVE_PROJECT_NAME', 'myeve-alpha-' + manifest.installationId);
    const policy = await json('alphaPolicy');
    requireThat(policy.ownerId === manifest.ownerId && policy.projectId === manifest.projectId, 'TESTER_POLICY_MISMATCH');
    // MyEveBot #128: the installed app-DB singleton is canonical. Checked before staging/publication (inspect and apply both stage
    // through here); the witness installation digest must be derived from the same policy (policy-binding.mjs).
    const { assertCanonicalPolicy, readInstalledPolicy } = await import('./policy-binding.mjs');
    requireThat(files.appDirectUrl && files.witnessInstallationDigest, 'CANONICAL_POLICY_INPUTS_REQUIRED');
    await assertCanonicalPolicy({ manifest, policy, ...await readInstalledPolicy(files.appDirectUrl, manifest.resources.appDatabase),
      witnessInstallationDigest: await secretFile(files.witnessInstallationDigest) });
    literal('MYEVE_EXTERNAL_ALPHA_POLICY', JSON.stringify(policy));
    const { externalAlphaPolicySchema, externalAlphaPolicy } = await import('../../apps/eve/lib/external-alpha/policy.ts');
    const { digest } = await import('../../apps/eve/lib/engineering/contract.ts');
    literal('MYEVE_EXTERNAL_ALPHA_POLICY_SHA256', digest(externalAlphaPolicySchema.parse(policy)));
    await raw('MYEVE_EXTERNAL_ALPHA_AUTHORITY_SIGNING_KEY', 'alphaSigningKey');
    for (const [key, ref] of Object.entries({ MYEVE_CAPABILITY_RECOVERY_WITNESS_DATABASE_URL: 'witnessRuntimeUrl',
      MYEVE_CAPABILITY_RECOVERY_EPOCH: 'recoveryEpoch', MYEVE_CAPABILITY_RECOVERY_WITNESS_ENROLLMENT_ID: 'witnessEnrollment',
      MYEVE_CAPABILITY_RECOVERY_WITNESS_QUALIFICATION_DIGEST: 'witnessQualificationDigest', MYEVE_CAPABILITY_RECOVERY_WITNESS_INSTALLATION_DIGEST: 'witnessInstallationDigest' })) await raw(key, ref);
    requireThat(databaseIdentity(entries.get('MYEVE_CAPABILITY_RECOVERY_WITNESS_DATABASE_URL').value) === manifest.resources.witnessDatabase, 'WITNESS_DATABASE_MISMATCH');
    const environment = Object.fromEntries([...entries].map(([k, v]) => [k, v.value]));
    externalAlphaPolicy({ ...environment, VERCEL: '1', VERCEL_ENV: 'production', VERCEL_PROJECT_ID: manifest.projectId });
    requireThat(hostedTesterProfile(environment) !== null, 'TESTER_FULL_GATE_REQUIRED');
  }
  return [...entries.values()].sort((a, b) => a.key.localeCompare(b.key));
}

/** Stage configuration once; publishing and deployment remain with the sole owner's existing adapter.
 * Its readback must authenticate the configured services. Metadata alone cannot verify masked sensitive values. */
export function environmentAdapter({ files, stagePath, publish, readback }) {
  return {
    async inspect({ manifest, binding }) {
      const entries = await environmentConfiguration(manifest, files);
      return await readback({ manifest, entries }) === true
        ? { status: 'MATCH', binding, evidenceDigest: hash(entries) } : { status: 'MISSING' };
    },
    async apply({ manifest, idempotencyKey }) {
      const entries = await environmentConfiguration(manifest, files);
      await privateJson(stagePath, entries);
      await publish({ manifest, entries, idempotencyKey });
    },
  };
}

/** Existing owner adapters bind their APIs to a single installation. An opaque script exit code is insufficient evidence. */
export function serviceAdapter({ inspect, ensure }) {
  return {
    async inspect(context) {
      const r = await inspect(context.manifest);
      if (r?.status !== 'MATCH') return r;
      requireThat(r.installationId === context.manifest.installationId && r.ownerId === context.manifest.ownerId && r.projectId === context.manifest.projectId,
        'SERVICE_IDENTITY_MISMATCH');
      requireThat(r.sourceSha === context.manifest.sourceSha, 'SERVICE_SOURCE_MISMATCH');
      requireThat(r.authorityExpanded === false && r.newSpending === false && r.historyPreserved === true, 'SERVICE_AUTHORITY_MISMATCH');
      return { status: 'MATCH', binding: context.binding, evidenceDigest: hash(r) };
    },
    async apply(context) { return ensure({ manifest: context.manifest, idempotencyKey: context.idempotencyKey }); },
  };
}
