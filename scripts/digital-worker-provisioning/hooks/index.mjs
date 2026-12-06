import { readFile, readdir } from 'node:fs/promises';
import { hash, requireThat } from '../workflow.mjs';
import { privateJson } from '../store.mjs';
import { connect } from '../postgres.mjs';
import { environmentConfiguration } from '../configuration.mjs';
import { readJson, readEnvironment, receipt, exists, http } from './common.mjs';
import { relayHook } from './relay.mjs';
import { missionControlHook } from './missioncontrol.mjs';
import { capabilityHook } from './capability.mjs';
import { witnessHook } from './witness.mjs';
import { factoryHook, macClient } from './mac.mjs';
import { publicationHooks, vercelClient, deploymentSourceSha } from './publication.mjs';
import { inspectArtifacts, ensureArtifacts } from './generation.mjs';

/** Versioned hooks; private custody contains only configuration, reviewed evidence and secret files. */
export async function createInstallationHooks(config) {
  const m = config.manifest;
  const relay = relayHook(config), mc = missionControlHook(config), capability = capabilityHook(config), factory = factoryHook(config), publication = publicationHooks(config);
  // MyEveBot #128: a TESTER's recovery witness is enrolled from the canonical installed policy inside the same capability step.
  const witness = m.role === 'TESTER' && config.witness ? witnessHook(config) : null;
  async function readExistingIdentity() {
    const env = await readEnvironment(config.existingEnvironmentFile), policy = env.MYEVE_EXTERNAL_ALPHA_POLICY ? JSON.parse(env.MYEVE_EXTERNAL_ALPHA_POLICY) : null;
    const projectId = env.VERCEL_PROJECT_ID ?? policy?.projectId;
    requireThat(env.MYEVE_OWNER_ID === m.ownerId && projectId === m.projectId && (!policy || policy.ownerId === m.ownerId), 'EXISTING_ACCOUNT_BINDING_REQUIRED');
    requireThat(m.role !== 'TESTER' || env.EVE_PROJECT_NAME === 'myeve-alpha-' + m.installationId, 'EXISTING_TESTER_INSTALLATION_REQUIRED');
    return { installationId: m.installationId, ownerId: env.MYEVE_OWNER_ID, projectId, origin: m.origin };
  }
  const missioncontrol = {
    async inspect() {
      const a = await mc.inspect(); if (a.status !== 'MATCH') return a;
      const b = await capability.inspect(); if (b.status !== 'MATCH') return b;
      const w = witness ? await witness.inspect() : null; if (w && w.status !== 'MATCH') return w;
      return receipt(m, { missioncontrol: a.evidence, capability: b.evidence, ...(w ? { witness: w.evidence } : {}) });
    },
    async ensure(ctx) { await mc.ensure(ctx); await capability.ensure(ctx); if (witness) await witness.ensure(ctx); },
  };
  const myapps = {
    async inspect() {
      const { previewBlobKey } = await import('../../../apps/eve/lib/qualification/hosted-preview.ts');
      const namespace = previewBlobKey({ installationId: m.installationId, ownerId: m.ownerId }, 'artifact', 'file').split('/').slice(0, 2).join('/');
      requireThat(namespace === m.resources.previewNamespace, 'PRIVATE_PREVIEW_NAMESPACE_MISMATCH');
      if (!await exists(config.previewConfigurationFile)) return { status: 'MISSING' };
      const p = await readJson(config.previewConfigurationFile);
      requireThat(hash(p) === hash({ installationId: m.installationId, ownerId: m.ownerId, origin: m.origin, namespace, access: 'private' }), 'PRIVATE_PREVIEW_CONFIGURATION_CONFLICT');
      return receipt(m, p);
    },
    async ensure() {
      await privateJson(config.previewConfigurationFile, { installationId: m.installationId, ownerId: m.ownerId, origin: m.origin, namespace: m.resources.previewNamespace, access: 'private' });
    },
  };
  async function deriveProbeRequests() {
    const { ownerLocalBundleSchema } = await import('../../../apps/eve/lib/qualification/host-source.ts');
    const { deriveOwnerJourney } = await import('../../../apps/eve/lib/qualification/owner-request.ts');
    const { digest } = await import('../../../apps/eve/lib/engineering/contract.ts');
    const bundle = ownerLocalBundleSchema.parse(await readJson(config.environment.files.bundle));
    return [1, 2].map(n => {
      const d = deriveOwnerJourney({ ownerId: m.ownerId, template: bundle.template, request: `Digital Worker ${m.installationId} provisioning readiness probe ${n}` });
      return { charter: { id: d.policy.cohortId, journeyCeilingMicrousd: d.plan.stages.reduce((total, s) => total + s.workCeilingMicrousd, 0), maxWorks: d.plan.stages.length },
        member: { ownerId: d.policy.ownerId, slot: d.policy.slot, policySha256: digest(d.policy) }, project: { ...d.binding } };
    });
  }
  async function quiescent() {
    // All unresolved rows are preserved and held, including expired leases/UNKNOWN; elapsed time never settles them.
    const c = await connect(config.database.urlFile, m.resources.appDatabase);
    try {
      const queries = [
        ['factory_mailbox_requests', "SELECT count(*) n FROM factory_mailbox_requests WHERE installation_id=$1 AND state IN ('QUEUED','LEASED')", [m.installationId]],
        ['engineering_work_model_calls', "SELECT count(*) n FROM engineering_work_model_calls WHERE scope_id=ANY($1::text[]) AND status IN ('RESERVED','DISPATCHED','RESULT_RETAINED','USAGE_UNKNOWN')", [[m.ownerId, `myeve.hosted:${m.installationId}:${m.ownerId}`]]],
        ['engineering_native_model_calls', "SELECT count(*) n FROM engineering_native_model_calls WHERE scope_id=ANY($1::text[]) AND status IN ('INFLIGHT','UNKNOWN')", [[m.ownerId, `myeve.hosted:${m.installationId}:${m.ownerId}`]]],
      ];
      for (const [table, q, p] of queries) {
        // An old installation may predate a canonical table. Only proven relation absence permits skipping it; query errors still block.
        if (!(await c.query('SELECT to_regclass($1) present', ['public.' + table])).rows[0].present) continue;
        if (Number((await c.query(q, p)).rows[0].n) !== 0) return false;
      }
    } finally { await c.end(); }
    const a = await connect(config.accounting.urlFile, m.resources.accountingDatabase);
    try {
      if ((await a.query("SELECT to_regclass('public.qdev_work') present")).rows[0].present && Number((await a.query(`SELECT count(*) n FROM qdev_work w WHERE owner_id=$1 AND
        (state IN ('RESERVED','UNKNOWN') OR (state='BOUND' AND (NOT EXISTS(SELECT 1 FROM qdev_dispatch d WHERE d.work_id=w.id)
          OR EXISTS(SELECT 1 FROM qdev_dispatch d WHERE d.work_id=w.id AND d.state NOT IN ('SETTLED','NOT_DISPATCHED')))))`, [config.accounting.accountingOwnerId])).rows[0].n) !== 0) return false;
    }
    finally { await a.end(); }
    if (!await exists(config.mac.factoryLedgerFile)) {
      // New, already authorized Factory storage: prove it is empty and that no installation service/port is active.
      requireThat(!await exists(m.resources.factoryData) || (await readdir(m.resources.factoryData)).length === 0, 'FACTORY_HISTORY_UNRESOLVED');
      const mac = macClient();
      for (const kind of ['factory-host', 'poller', 'verifier', 'relay', 'mac-worker']) if (await mac.service(`com.myeve.pb.${kind}.${m.installationId}`)) return false;
      for (const port of Object.values(m.ports)) if ((await mac.listeners(port)).trim()) return false;
      return true;
    }
    const { DatabaseSync } = await import('node:sqlite'), db = new DatabaseSync(config.mac.factoryLedgerFile, { readOnly: true });
    try { return Number(db.prepare("SELECT count(*) n FROM work_spend_operations WHERE state IN ('reserved','dispatched','unknown')").get().n) === 0; }
    finally { db.close(); }
  }
  async function readHostedWork(installationId) {
    const target = config.qualificationInstallations?.[installationId];
    requireThat(target?.evidenceFile && target.profileFile && target.bundleFile && target.databaseUrlFile && target.databaseIdentity, 'HOSTED_EVIDENCE_SOURCE_REQUIRED');
    const e = await readJson(target.evidenceFile), profile = await readJson(target.profileFile), bundle = await readJson(target.bundleFile);
    requireThat(e.installationId === installationId && profile.installationId === installationId && e.sourceSha === bundle.template.installation.sources.myeve, 'HOSTED_EVIDENCE_SOURCE_MISMATCH');
    const { hostedProfileSchema } = await import('../../../apps/eve/lib/qualification/hosted-profile.ts');
    const { readPreview, verifiedBuildExpectation, verifyPreviewRelease, listHostedPreviewResults } = await import('../../../apps/eve/lib/qualification/hosted-preview.ts');
    const { deriveOwnerJourney } = await import('../../../apps/eve/lib/qualification/owner-request.ts');
    hostedProfileSchema.parse(profile);
    const provider = vercelClient(config.publication), alias = await provider.alias(profile.servedOrigin), deployed = await provider.deployment(e.deploymentId);
    requireThat(alias.projectId === target.projectId && alias.deploymentId === e.deploymentId && deployed.projectId === target.projectId && deployed.readyState === 'READY' &&
      await deploymentSourceSha(provider, deployed, target.projectId, target.sourceAttestations) === e.sourceSha, 'HOSTED_DEPLOYMENT_BINDING_REQUIRED');
    const c = await connect(target.databaseUrlFile, target.databaseIdentity), database = { query: async (q, p) => (await c.query(q, p)).rows };
    try {
      const results = await listHostedPreviewResults(database, profile);
      for (const w of e.works ?? []) {
        const result = results.find(r => r.id === w.resultId && r.workId === w.workId);
        requireThat(result, 'HOSTED_RESULT_NOT_FOUND');
        const work = (await c.query('SELECT created_at FROM engineering_work WHERE id=$1 AND scope_id=$2', [w.workId, profile.ownerId])).rows[0];
        requireThat(work && Date.parse(w.startedAt) === new Date(work.created_at).getTime() && Date.parse(w.completedAt) === Date.parse(result.verifiedAt), 'HOSTED_WORK_TIME_READBACK_REQUIRED');
        const binding = { installationId, ownerId: profile.ownerId }, p = await readPreview(database, binding, w.resultId), expected = await verifiedBuildExpectation(database, binding, w.resultId);
        requireThat(p?.state === 'READY', 'HOSTED_PREVIEW_NOT_READY');
        const verified = verifyPreviewRelease(profile, p.verdict, p.manifest, expected);
        requireThat(verified.verdictSha256 === w.verificationId, 'HOSTED_VERDICT_MISMATCH');
        const derived = deriveOwnerJourney({ ownerId: profile.ownerId, template: bundle.template, request: w.requestText });
        requireThat(derived.requestSha256 === w.requestSha256 && expected.projectSha256 === derived.binding.projectSha256 && expected.sourceSha256 === derived.binding.sourceSha256, 'HOSTED_REQUEST_BINDING_MISMATCH');
        const browser = await readJson(w.previewEvidenceRef);
        requireThat(browser.origin === profile.servedOrigin && browser.workId === w.workId && browser.artifactSha256 === w.resultId && browser.previewOpened === true &&
          browser.screenshotSha256 === hash(await readFile(browser.screenshotFile)), 'OPENED_PREVIEW_EVIDENCE_REQUIRED');
      }
      return e;
    } finally { await c.end(); }
  }
  const readiness = {
    async inspect() {
      const entries = await environmentConfiguration(m, config.environment.files), env = Object.fromEntries(entries.map(e => [e.key, e.value]));
      const { capabilityConfiguration } = await import('../../../apps/eve/lib/capability-control/runtime.ts');
      capabilityConfiguration({ ...env, VERCEL: '1', VERCEL_ENV: 'production', VERCEL_PROJECT_ID: m.projectId });
      for (const ref of ['profile', 'bundle', 'enrollment']) {
        const object = await readJson(config.environment.files[ref]), expiry = ref === 'profile' ? object.build.issuer.notAfter : ref === 'bundle' ? object.notAfter : object.expiresAt;
        requireThat((typeof expiry === 'number' ? expiry : Date.parse(expiry)) > Date.now(), 'READINESS_AUTHORITY_EXPIRED');
      }
      const health = await http(m.origin + '/eve/v1/health'); requireThat(health.status === 'ready', 'HOSTED_HEALTH_REQUIRED');
      const provider = await readJson(config.sharedProviderProbeFile);
      requireThat(provider.http === 200 && ['completed', 'incomplete'].includes(provider.status) && provider.credentialSha256 === config.providerCredentialSha256 &&
        Date.parse(provider.observedAt) > Date.now() - 3600000 && Date.parse(provider.observedAt) <= Date.now(), 'EXISTING_SHARED_PROVIDER_PROBE_REQUIRED');
      const relayState = await readJson(config.relay.stateFile), rc = await connect(config.relay.databaseUrlFile, config.relay.databaseIdentity);
      try { requireThat(Number((await rc.query("SELECT count(*) n FROM control_outbox WHERE account_id=$1 AND aggregate_type IN ('capability_epoch','capability_fence','capability_owner_fence') AND published_at IS NULL", [relayState.accountId])).rows[0].n) === 0, 'RELAY_FENCE_DELIVERY_REQUIRED'); }
      finally { await rc.end(); }
      const { DatabaseSync } = await import('node:sqlite'), db = new DatabaseSync(config.mac.factoryLedgerFile, { readOnly: true });
      try {
        const month = new Date(); month.setUTCDate(1); month.setUTCHours(0, 0, 0, 0);
        const used = Number(db.prepare("SELECT COALESCE(SUM(CASE WHEN state='settled' THEN COALESCE(actual_microusd,reserved_microusd) WHEN state IN ('reserved','dispatched','unknown') THEN reserved_microusd ELSE 0 END),0) n FROM work_spend_operations WHERE state IN ('reserved','dispatched','unknown') OR updated_at>=?").get(month.toISOString()).n);
        requireThat(m.limits.monthlyMicrousd - used >= 2 * m.limits.perWorkMicrousd, 'TWO_WORK_ALLOWANCE_REQUIRED');
      } finally { db.close(); }
      const baseline = await readJson(config.historyBaselineFile), c = await connect(config.database.urlFile, m.resources.appDatabase);
      try {
        for (const [table, minimum] of Object.entries(baseline.publicTableRows)) {
          requireThat(/^[a-zA-Z0-9_]+$/.test(table), 'INVALID_HISTORY_BASELINE_TABLE');
          requireThat(Number((await c.query(`SELECT count(*) n FROM public."${table}"`)).rows[0].n) >= Number(minimum), 'HISTORY_ROW_COUNT_DECREASED');
        }
      } finally { await c.end(); }
      return receipt(m, { providerProbeReused: true, noProviderCallMade: true, historyPreserved: true });
    },
    async ensure() { requireThat(false, 'READINESS_CHECK_FAILED'); },
  };
  return { readExistingIdentity, inspectArtifacts: () => inspectArtifacts(config), ensureArtifacts: () => ensureArtifacts(config), relay, factory, missioncontrol, myapps, readiness, deriveProbeRequests, readHostedWork, quiescent, ...publication,
    async rollbackCompatible() {
      const r = await readJson(config.rollbackCompatibilityFile), c = await connect(config.database.urlFile, m.resources.appDatabase);
      try {
        const ledger = (await c.query('SELECT name,checksum FROM sofie_schema_migrations ORDER BY name')).rows;
        return r.deploymentId === m.rollbackDeploymentId && r.currentSourceSha === m.sourceSha && r.schemaLedgerDigest === hash(ledger) && !!r.independentEvidenceRef;
      } finally { await c.end(); }
    },
  };
}
