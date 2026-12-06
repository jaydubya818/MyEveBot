import { join } from 'node:path';
import { parseEnv } from 'node:util';
import { hash, requireThat } from '../workflow.mjs';
import { privateJson } from '../store.mjs';
import { secretFile } from '../postgres.mjs';
import { readJson, exists, run } from './common.mjs';

/** CLI archive uploads lack Git metadata. A redeploy inherits source only through a bounded, same-project provider lineage. */
export async function deploymentSourceSha(client, deployment, projectId, attestations = {}) {
  const seen = new Set();
  for (let hops = 0; hops <= 5; hops++) {
    const id = deployment.id ?? deployment.uid;
    requireThat(typeof id === 'string' && deployment.projectId === projectId && !seen.has(id), 'VERCEL_SOURCE_LINEAGE_REQUIRED');
    seen.add(id);
    const attested = attestations[id], source = deployment.meta?.githubCommitSha ?? deployment.meta?.gitCommitSha ?? (attested?.evidenceRef ? attested.sourceSha : null);
    if (source) return source;
    requireThat(hops < 5 && deployment.meta?.action === 'redeploy' && typeof deployment.meta?.originalDeploymentId === 'string', 'VERCEL_SOURCE_LINEAGE_REQUIRED');
    deployment = await client.deployment(deployment.meta.originalDeploymentId);
  }
  requireThat(false, 'VERCEL_SOURCE_LINEAGE_REQUIRED');
}

export function vercelClient(config, fetcher = fetch) {
  async function call(path, method = 'GET', body) {
    const url = new URL('https://api.vercel.com' + path); url.searchParams.set('teamId', config.teamId);
    const r = await fetcher(url, { method, redirect: 'error', signal: AbortSignal.timeout(30000), headers: {
      authorization: 'Bearer ' + await secretFile(config.tokenFile), 'content-type': 'application/json',
    }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    requireThat(r.ok, 'VERCEL_OPERATION_UNRESOLVED'); return r.status === 204 ? null : r.json();
  }
  return {
    async list(project) { return (await call(`/v10/projects/${encodeURIComponent(project)}/env?decrypt=true`)).envs; },
    async get(project, id) { return call(`/v1/projects/${encodeURIComponent(project)}/env/${encodeURIComponent(id)}`); },
    async upsert(project, entries) { return call(`/v10/projects/${encodeURIComponent(project)}/env?upsert=true`, 'POST', entries); },
    async remove(project, id) { return call(`/v9/projects/${encodeURIComponent(project)}/env/${encodeURIComponent(id)}`, 'DELETE'); },
    async alias(origin) { return call('/v4/aliases/' + encodeURIComponent(new URL(origin).hostname)); },
    async deployment(id) { return call('/v13/deployments/' + encodeURIComponent(id)); },
    async redeploy(id) { return run(config.cli || 'vercel', ['redeploy', id, '--target', 'production', '--scope', config.teamSlug], { cwd: config.directory, timeout: 600000 }); },
    async rollback(id) { return run(config.cli || 'vercel', ['rollback', id, '--yes', '--scope', config.teamSlug], { cwd: config.directory, timeout: 600000 }); },
  };
}

export function publicationHooks(config, client = vercelClient(config.publication)) {
  const m = config.manifest, cfg = config.publication;
  const backupFile = join(config.stateDirectory, m.installationId + '.environment-before.json');
  const deploymentFile = join(config.stateDirectory, m.installationId + '.environment-deployment.json');
  const production = rows => rows.filter(r => (Array.isArray(r.target) ? r.target : [r.target]).includes('production') && !r.gitBranch);
  const marker = entries => 'myeve-provisioning:' + hash([m.installationId, m.sourceSha, entries]);
  const rollbackMarker = backup => 'myeve-rollback:' + hash(backup);
  // Vercel cannot convert a variable's type in place, and this hook never deletes a row to do so. An existing production row must be singleton and
  // production-only; a protected (sensitive/encrypted) row keeps its type; a plain row that the configuration wants protected is held for review.
  function effective(entries, rows) {
    return entries.map(e => {
      const found = rows.filter(r => r.key === e.key);
      if (!found.length) return e;
      requireThat(found.length === 1 && Array.isArray(found[0].target) && found[0].target.length === 1 && !found[0].customEnvironmentIds?.length,
        'MULTI_ENVIRONMENT_VALUE_REQUIRES_REVIEW');
      if (found[0].type === e.type) return e;
      requireThat(['sensitive', 'encrypted'].includes(found[0].type), 'VERCEL_TYPE_CONVERSION_REQUIRES_REVIEW');
      return { ...e, type: found[0].type };
    });
  }
  async function linkedProject() {
    const project = await readJson(join(cfg.directory, '.vercel/project.json'));
    requireThat(project.projectId === m.projectId && project.orgId === cfg.teamId, 'VERCEL_LINKED_PROJECT_MISMATCH');
  }
  async function current() {
    const alias = await client.alias(m.origin); requireThat(alias.projectId === m.projectId, 'VERCEL_ALIAS_PROJECT_MISMATCH');
    const d = await client.deployment(alias.deploymentId);
    requireThat(d.projectId === m.projectId && d.readyState === 'READY', 'VERCEL_CURRENT_DEPLOYMENT_REQUIRED');
    // Re-pin/refresh can only rebuild the project's current approved source. A source upgrade stays with the sole owner's release operation.
    const source = await deploymentSourceSha(client, d, m.projectId, cfg.sourceAttestations);
    requireThat(source === m.sourceSha && cfg.currentSourceSha === m.sourceSha, 'VERCEL_CURRENT_SOURCE_MISMATCH');
    return d;
  }
  // The list endpoint can return an encrypted (non-sensitive) row undecrypted; read that row's value through Vercel's single-variable endpoint.
  const valueOf = async row => row.type !== 'sensitive' && row.decrypted === false ? (await client.get(m.projectId, row.id))?.value : row.value;
  async function matches(entries) {
    const rows = production(await client.list(m.projectId));
    for (const e of effective(entries, rows)) {
      const found = rows.filter(r => r.key === e.key);
      if (!(found.length === 1 && found[0].type === e.type && (await valueOf(found[0]) === e.value || (e.type === 'sensitive' && found[0].comment === marker(entries))))) return false;
    }
    return true;
  }
  return {
    async publishEnvironment({ entries }) {
      await linkedProject(); const d = await current();
      if (!await exists(backupFile)) {
        const before = production(await client.list(m.projectId)), exported = parseEnv(await secretFile(cfg.previousEnvironmentFile));
        const saved = entries.map(e => {
          const rows = before.filter(r => r.key === e.key); requireThat(rows.length <= 1, 'AMBIGUOUS_PRODUCTION_ENVIRONMENT');
          if (!rows.length) return { key: e.key, absent: true };
          const row = rows[0];
          requireThat(Array.isArray(row.target) && row.target.length === 1 && !row.customEnvironmentIds?.length, 'MULTI_ENVIRONMENT_VALUE_REQUIRES_REVIEW');
          const value = row.type === 'sensitive' || row.decrypted === false ? exported[e.key] : row.value;
          requireThat(typeof value === 'string', 'PREVIOUS_SECRET_CUSTODY_REQUIRED');
          return { key: e.key, value, type: row.type, target: ['production'] };
        });
        requireThat(d.id === m.rollbackDeploymentId || d.uid === m.rollbackDeploymentId, 'ROLLBACK_DEPLOYMENT_CHANGED');
        await privateJson(backupFile, { binding: hash(m), deploymentId: m.rollbackDeploymentId, entries: saved });
      }
      requireThat((await readJson(backupFile)).binding === hash(m), 'ENVIRONMENT_BACKUP_BINDING_CHANGED');
      if (!await matches(entries)) {
        await client.upsert(m.projectId, effective(entries, production(await client.list(m.projectId))).map(e => ({ ...e, comment: marker(entries) })));
        requireThat(await matches(entries), 'ENVIRONMENT_WRITE_READBACK_REQUIRED');
      }
      if (!await exists(deploymentFile)) {
        // Persist intent BEFORE starting an irreversible external build; a lost response is held for alias/deployment reconciliation.
        await privateJson(deploymentFile, { binding: hash(m), before: d.id ?? d.uid, entriesDigest: hash(entries), state: 'STARTING' });
        const output = await client.redeploy(d.id ?? d.uid);
        requireThat(/https:\/\//.test(output), 'VERCEL_REDEPLOY_ACK_REQUIRED');
      }
      const after = await current();
      const intent = await readJson(deploymentFile);
      requireThat((after.id ?? after.uid) !== intent.before || intent.state === 'READY', 'VERCEL_REDEPLOY_READBACK_REQUIRED');
      await privateJson(deploymentFile, { binding: hash(m), deploymentId: after.id ?? after.uid, entriesDigest: hash(entries), state: 'READY' });
    },
    async environmentReadback({ entries }) {
      if (!await matches(entries) || !await exists(deploymentFile)) return false;
      const r = await readJson(deploymentFile), d = await current();
      return r.binding === hash(m) && r.entriesDigest === hash(entries) && r.state === 'READY' && r.deploymentId === (d.id ?? d.uid);
    },
    async rollbackConfiguration() {
      await linkedProject(); const b = await readJson(backupFile);
      requireThat(b.binding === hash(m) && b.deploymentId === m.rollbackDeploymentId, 'ENVIRONMENT_BACKUP_BINDING_CHANGED');
      // Before any change: every affected production row must still have only the approved singleton, production-only scope.
      const scoped = production(await client.list(m.projectId));
      for (const e of b.entries) requireThat(scoped.filter(r => r.key === e.key).length <= 1 && scoped.filter(r => r.key === e.key).every(r =>
        Array.isArray(r.target) && r.target.length === 1 && !r.customEnvironmentIds?.length), 'MULTI_ENVIRONMENT_VALUE_REQUIRES_REVIEW');
      const restore = b.entries.filter(e => !e.absent).map(e => ({ ...e, comment: rollbackMarker(b) }));
      if (restore.length) await client.upsert(m.projectId, restore);
      for (const e of b.entries.filter(e => e.absent)) {
        const rows = production(await client.list(m.projectId)).filter(r => r.key === e.key);
        for (const row of rows) await client.remove(m.projectId, row.id);
      }
      await client.rollback(m.rollbackDeploymentId);
    },
    async rollbackReadback() {
      const a = await client.alias(m.origin), b = await readJson(backupFile), rows = production(await client.list(m.projectId));
      requireThat(b.binding === hash(m), 'ENVIRONMENT_BACKUP_BINDING_CHANGED');
      if (a.projectId !== m.projectId || a.deploymentId !== m.rollbackDeploymentId) return false;
      for (const e of b.entries) {
        const found = rows.filter(r => r.key === e.key);
        if (!(e.absent ? found.length === 0 : found.length === 1 && found[0].type === e.type &&
          (await valueOf(found[0]) === e.value || (e.type === 'sensitive' && found[0].comment === rollbackMarker(b))))) return false;
      }
      return true;
    },
  };
}
