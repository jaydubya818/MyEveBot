import { createHash } from 'node:crypto';

export const steps = Object.freeze(['identity', 'snapshot', 'database', 'accounting', 'relay', 'factory', 'missioncontrol', 'myapps', 'environment', 'readiness']);
export const hash = value => createHash('sha256').update(typeof value === 'string' || value instanceof Uint8Array ? value : canonical(value)).digest('hex');
export function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
  return JSON.stringify(value);
}
export class ProvisioningError extends Error {}
export function requireThat(condition, code) { if (!condition) throw new ProvisioningError(code.toUpperCase()); }
const text = value => typeof value === 'string' && value.length > 0;
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);

/** This contract describes existing approved resources. It cannot authorize purchases, new credentials or wider permissions. */
export function validateManifest(m, registry) {
  requireThat(m?.version === 1 && /^[a-zA-Z0-9_-]+$/.test(m.installationId ?? ''), 'INVALID_MANIFEST');
  for (const name of ['ownerId', 'projectId', 'origin', 'integrationOwner', 'authorityRef']) requireThat(text(m[name]), 'MISSING_' + name);
  requireThat(sha(m.sourceSha) && text(m.rollbackDeploymentId), 'RELEASE_BINDING_REQUIRED');
  const origin = new URL(m.origin);
  requireThat(origin.protocol === 'https:' && origin.origin === m.origin, 'EXACT_HTTPS_ORIGIN_REQUIRED');
  requireThat(m.role === 'OWNER' || m.role === 'TESTER', 'INVALID_ROLE');
  requireThat(m.role !== 'TESTER' || /^tester-[12]$/.test(m.installationId), 'INVALID_TESTER');
  requireThat(m.noNewSpending === true && m.noAuthorityExpansion === true && m.preserveHistory === true, 'AUTHORITY_EXPANSION_REFUSED');
  requireThat(Number.isSafeInteger(m.limits?.perWorkMicrousd) && m.limits.perWorkMicrousd > 0 && m.limits.perWorkMicrousd <= 1300000 && Number.isSafeInteger(m.limits.monthlyMicrousd) && m.limits.monthlyMicrousd > 0 && m.limits.monthlyMicrousd <= 8000000,
    'APPROVED_LIMIT_EXCEEDED');
  requireThat(m.limits.maxWorks > 0 && m.limits.maxWorks <= 4 && Number.isInteger(m.limits.maxWorks), 'APPROVED_WORK_LIMIT_EXCEEDED');
  const own = registry.filter(r => r.installationId === m.installationId);
  requireThat(own.length === 1, 'EXACT_REGISTRY_ENTRY_REQUIRED');
  for (const key of ['ownerId', 'projectId', 'origin', 'resources', 'ports', 'limits', 'authorityRef']) requireThat(canonical(own[0][key]) === canonical(m[key]), 'REGISTRY_BINDING_CHANGED');
  for (const kind of ['appDatabase', 'accountingDatabase', 'journalDatabase', 'witnessDatabase', 'runtimeRole', 'relayAgent', 'mcConnection', 'factoryData', 'previewNamespace']) {
    requireThat(text(m.resources?.[kind]), 'RESOURCE_REQUIRED_' + kind);
    requireThat(registry.every(r => r.installationId === m.installationId || r.resources?.[kind] !== m.resources[kind]), 'CROSS_INSTALLATION_RESOURCE_' + kind);
  }
  const ports = Object.values(m.ports ?? {});
  requireThat(['factory', 'verifier', 'relay'].every(k => Number.isSafeInteger(m.ports?.[k])) && ports.every(p => p > 1024 && p <= 65535) && new Set(ports).size === ports.length, 'DISTINCT_SERVICE_PORTS_REQUIRED');
  requireThat(m.role !== 'TESTER' || ports.every(p => ![8783, 8786, 8788].includes(p)), 'OWNER_PORT_COLLISION');
  requireThat(registry.every(r => r.installationId === m.installationId || Object.values(r.ports ?? {}).every(p => !ports.includes(p))), 'CROSS_INSTALLATION_PORT_COLLISION');
  const databases = ['appDatabase', 'accountingDatabase', 'journalDatabase', 'witnessDatabase'].map(k => m.resources[k]);
  requireThat(new Set(databases).size === databases.length, 'DATABASE_BOUNDARIES_REQUIRED');
  requireThat(registry.every(r => r.installationId === m.installationId || (r.projectId !== m.projectId && r.origin !== m.origin && r.ownerId !== m.ownerId)), 'CROSS_INSTALLATION_IDENTITY');
  for (const other of registry.filter(r => r.installationId !== m.installationId)) {
    const theirs = ['appDatabase', 'accountingDatabase', 'journalDatabase', 'witnessDatabase'].map(k => other.resources?.[k]);
    requireThat(databases.every(db => !theirs.includes(db)), 'CROSS_INSTALLATION_DATABASE');
  }
  return m;
}

/** Resolve evidence from the owner-controlled source reader, never from a user-supplied PASS flag. */
export async function requireHostedWork(m, reader, expectedInstallation = m.installationId, sourceSha = m.sourceSha) {
  requireThat(typeof reader === 'function', 'HOSTED_WORK_READER_REQUIRED');
  const e = await reader(expectedInstallation);
  requireThat(e?.installationId === expectedInstallation && e.sourceSha === sourceSha && text(e.deploymentId), 'HOSTED_WORK_BINDING_REQUIRED');
  requireThat(Array.isArray(e.works) && e.works.length >= 2, 'TWO_HOSTED_WORKS_REQUIRED');
  const works = e.works.slice(-2);
  requireThat(new Set(works.map(w => w.workId)).size === 2 && new Set(works.map(w => w.requestSha256)).size === 2, 'TWO_DISTINCT_WORKS_REQUIRED');
  for (const w of works) {
    requireThat(text(w.workId) && /^[a-f0-9]{64}$/.test(w.requestSha256 ?? '') && text(w.resultId) && text(w.verificationId) && text(w.previewEvidenceRef), 'WORK_EVIDENCE_REQUIRED');
    requireThat(w.hosted === true && w.verdict === 'PASS' && w.previewOpened === true && w.manualInfrastructureChanges === 0 && w.fixture !== true, 'REAL_HOSTED_WORK_REQUIRED');
    requireThat(Number.isFinite(Date.parse(w.startedAt)) && Number.isFinite(Date.parse(w.completedAt)) && Date.parse(w.completedAt) >= Date.parse(w.startedAt), 'WORK_TIME_REQUIRED');
  }
  requireThat(Date.parse(works[0].completedAt) <= Date.parse(works[1].startedAt), 'CONSECUTIVE_WORK_REQUIRED');
  return { deploymentId: e.deploymentId, evidenceDigest: hash(e), workIds: works.map(w => w.workId) };
}

/** Provider adapters must inspect authoritative state and apply with the supplied stable idempotency key.
 * UNKNOWN is never treated as MISSING. A lost response is recovered by readback before another apply. */
export async function provision({ manifest: m, registry, adapters, store, operator, apply = false }) {
  validateManifest(m, registry);
  requireThat(operator === m.integrationOwner, 'SOLE_INTEGRATION_OWNER_REQUIRED');
  const binding = hash(m);
  return store.lock(async () => {
    let state = await store.read();
    requireThat(!state || state.binding === binding, 'PROVISIONING_BINDING_CHANGED');
    state ??= { version: 1, binding, installationId: m.installationId, status: 'PLANNED', completed: {}, events: [] };
    const record = async (step, status) => {
      state.status = status;
      state.events.push({ at: new Date().toISOString(), step, status });
      await store.write(state);
    };
    try {
      if (m.role === 'TESTER' && apply) {
        requireThat(text(m.ownerQualification?.installationId) && sha(m.ownerQualification?.sourceSha), 'OWNER_QUALIFICATION_REQUIRED');
        await requireHostedWork(m, adapters.hostedWork, m.ownerQualification.installationId, m.ownerQualification.sourceSha);
        if (m.installationId === 'tester-2') await requireHostedWork(m, adapters.hostedWork, 'tester-1', m.sourceSha);
      }
      let dependencyPending = false;
      state.planPending = [];
      for (const step of steps) {
        if (!apply && dependencyPending) {
          state.planPending.push(step);
          await record(step, 'DEPENDENCY_PENDING');
          continue;
        }
        const adapter = adapters[step];
        requireThat(adapter && typeof adapter.inspect === 'function', 'ADAPTER_REQUIRED_' + step);
        const context = { manifest: m, binding, idempotencyKey: hash([m.installationId, binding, step]), state };
        let observed = await adapter.inspect(context);
        requireThat(['MATCH', 'MISSING'].includes(observed?.status), 'STEP_UNRESOLVED_' + step);
        if (observed.status === 'MISSING') {
          if (!apply) { state.planPending.push(step); dependencyPending = true; await record(step, 'PLANNED'); continue; }
          requireThat(step === 'identity' || state.completed.identity, 'IDENTITY_READBACK_REQUIRED');
          requireThat(['identity', 'snapshot'].includes(step) || state.completed.snapshot, 'SNAPSHOT_REQUIRED');
          requireThat(typeof adapter.apply === 'function', 'STEP_NOT_AUTOMATED_' + step);
          await record(step, 'APPLYING');
          await adapter.apply(context);
          observed = await adapter.inspect(context);
          requireThat(observed?.status === 'MATCH', 'STEP_READBACK_REQUIRED_' + step);
        }
        requireThat(observed.binding === binding && /^[a-f0-9]{64}$/.test(observed.evidenceDigest ?? ''), 'STEP_BINDING_REQUIRED_' + step);
        state.completed[step] = { evidenceDigest: observed.evidenceDigest };
        await record(step, apply ? 'PROVISIONING' : 'PLANNED');
      }
      if (!apply) { await record('plan', 'PLANNED'); return state; }
      await record('readiness', 'CONFIGURED');
      // Configuration is distinct from live qualification. Nothing dispatches Work here.
      return state;
    } catch (error) {
      // Provider errors may contain credentials. Retain only our known, bounded codes.
      const code = error instanceof ProvisioningError ? error.message : 'PROVIDER_OPERATION_UNRESOLVED';
      await record('blocked', code);
      throw new ProvisioningError(code);
    }
  });
}

export async function verify({ manifest: m, registry, adapters, store, operator }) {
  validateManifest(m, registry);
  requireThat(operator === m.integrationOwner, 'SOLE_INTEGRATION_OWNER_REQUIRED');
  return store.lock(async () => {
    const state = await store.read(), binding = hash(m);
    requireThat(state?.binding === binding, 'PROVISIONING_BINDING_CHANGED');
    try {
      for (const step of steps) {
        requireThat(adapters[step]?.inspect, 'ADAPTER_REQUIRED_' + step);
        const r = await adapters[step].inspect({ manifest: m, binding, state, idempotencyKey: hash([m.installationId, binding, step]) });
        requireThat(r?.status === 'MATCH' && r.binding === binding && /^[a-f0-9]{64}$/.test(r.evidenceDigest ?? ''), 'VERIFY_STEP_UNRESOLVED_' + step);
      }
      requireThat(await adapters.isolation(m) === true, 'LIVE_ISOLATION_REQUIRED');
      const ledger = await adapters.ledgerProbe(m);
      requireThat(ledger?.ownerId === m.ownerId && ledger.chargedMicrousd === 0 && ledger.operatorStepsBetween === 0 && ledger.duplicateOpenWasNoop === true &&
        ledger.cohortIds?.length === 2 && new Set(ledger.cohortIds).size === 2 && ledger.runtimeTableAccessDenied === true, 'RUNTIME_LEDGER_PROBE_REQUIRED');
      state.hostedWork = await requireHostedWork(m, adapters.hostedWork);
      state.status = 'READY';
      state.events.push({ at: new Date().toISOString(), step: 'qualification', status: 'READY', ledgerEvidenceDigest: hash(ledger) });
      await store.write(state);
      return state;
    } catch (error) {
      state.status = 'NOT_VERIFIED';
      state.events.push({ at: new Date().toISOString(), step: 'qualification', status: 'NOT_VERIFIED' });
      await store.write(state);
      throw error;
    }
  });
}

/** Roll back configuration through the existing owner adapter. Never restore a database, remove identities or clear UNKNOWN Work. */
export async function rollback({ manifest: m, store, adapters, operator }) {
  requireThat(operator === m.integrationOwner, 'SOLE_INTEGRATION_OWNER_REQUIRED');
  return store.lock(async () => {
    const state = await store.read();
    requireThat(state?.binding === hash(m), 'ROLLBACK_BINDING_REQUIRED');
    if (state.status === 'ROLLED_BACK') {
      requireThat(await adapters.rollbackReadback(m) === true, 'ROLLBACK_READBACK_REQUIRED');
      return state;
    }
    requireThat(await adapters.quiescent(m) === true, 'ACTIVE_OR_UNKNOWN_WORK_HELD');
    requireThat(await adapters.rollbackCompatible(m) === true, 'FORWARD_SCHEMA_COMPATIBILITY_REQUIRED');
    await adapters.rollbackConfiguration({ manifest: m, binding: state.binding, deploymentId: m.rollbackDeploymentId });
    requireThat(await adapters.rollbackReadback(m) === true, 'ROLLBACK_READBACK_REQUIRED');
    state.status = 'ROLLED_BACK';
    state.events.push({ at: new Date().toISOString(), step: 'configuration', status: 'ROLLED_BACK' });
    await store.write(state);
    return state;
  });
}
