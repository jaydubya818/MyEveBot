import { connect } from '../postgres.mjs';
import { hash, requireThat } from '../workflow.mjs';
import { readJson, receipt } from './common.mjs';

/** Additive port of capability-setup/propagate. Uses actual approved evidence; never marks the entire registry qualified. */
export function capabilityHook(config, transport = {}) {
  const m = config.manifest, cfg = config.capability;
  const scope = { ownerId: `myeve.hosted:${m.installationId}:${m.ownerId}`, installationId: m.installationId,
    organizationId: cfg.organizationId, environment: 'qualification', agentId: m.resources.relayAgent };
  const context = async c => c.query("SELECT set_config('myeve.capability_owner',$1,true),set_config('myeve.capability_installation',$2,true)", [scope.ownerId, scope.installationId]);
  async function expected() {
    const { capabilityRegistry } = await import('../../../packages/capability-control/src/index.ts');
    const e = cfg.evidence;
    requireThat(e?.registryVersion === capabilityRegistry.version && e.sourceSha === m.sourceSha && e.evidenceRef && Date.parse(e.expiresAt) > Date.now() &&
      Date.parse(e.expiresAt) <= Date.parse(cfg.authorizedUntil), 'APPROVED_CAPABILITY_EVIDENCE_REQUIRED');
    requireThat(Array.isArray(cfg.approvedCapabilities) && cfg.approvedCapabilities.length > 0 && cfg.approvedCapabilities.every(id => capabilityRegistry.capabilities.some(c => c.id === id)), 'APPROVED_CAPABILITIES_REQUIRED');
    requireThat(Object.keys(e.facts).every(id => cfg.approvedCapabilities.includes(id)), 'CAPABILITY_EXPANSION_REFUSED');
    requireThat(cfg.approvedCapabilities.includes(cfg.policyCapabilityId) && cfg.destinations.length === 2 && new Set(cfg.destinations.map(d => d.backend_id)).size === 2 &&
      cfg.destinations.every(d => d.backend_id === 'missioncontrol-hosted-' + m.installationId || d.backend_id === cfg.factoryBackendId), 'CAPABILITY_DESTINATION_MISMATCH');
    return e;
  }
  async function read(c) {
    await context(c);
    const installation = (await c.query('SELECT organization_id,environment,active FROM capability_control.installations WHERE id=$1', [m.installationId])).rows[0];
    const binding = (await c.query('SELECT status,expires_at FROM capability_control.platform_owner_bindings WHERE installation_id=$1 AND owner_id=$2', [m.installationId, scope.ownerId])).rows[0];
    const evidence = (await c.query('SELECT facts,registry_version,expires_at FROM capability_control.evidence WHERE installation_id=$1 AND owner_id=$2', [m.installationId, scope.ownerId])).rows[0];
    const owner = (await c.query('SELECT revision,preferences FROM capability_control.owner_state WHERE installation_id=$1 AND owner_id=$2', [m.installationId, scope.ownerId])).rows[0];
    const agent = (await c.query('SELECT agent_id,status,capability_ids,expires_at FROM capability_control.relay_agent_evidence WHERE installation_id=$1 AND owner_id=$2', [m.installationId, scope.ownerId])).rows;
    const destinations = (await c.query('SELECT backend_id,incarnation,enrollment_version,key_id,public_jwk FROM capability_control.policy_destinations WHERE installation_id=$1 AND owner_id=$2 ORDER BY backend_id', [m.installationId, scope.ownerId])).rows;
    const changes = (await c.query('SELECT revision,status FROM capability_control.policy_changes WHERE installation_id=$1 AND owner_id=$2', [m.installationId, scope.ownerId])).rows;
    return { installation, binding, evidence, owner, agent, destinations, changes };
  }
  return {
    async inspect() {
      const e = await expected(), c = await connect(config.database.urlFile, m.resources.appDatabase);
      try {
        await c.query('BEGIN READ ONLY'); const r = await read(c);
        if (!r.installation) return { status: 'MISSING' };
        requireThat(r.installation.organization_id === scope.organizationId && r.installation.active && r.installation.environment === 'qualification', 'CAPABILITY_INSTALLATION_CONFLICT');
        requireThat(r.binding?.status === 'ACTIVE' && Date.parse(r.binding.expires_at) === Date.parse(e.expiresAt) && r.evidence?.registry_version === e.registryVersion &&
          Date.parse(r.evidence.expires_at) === Date.parse(e.expiresAt) && hash(r.evidence.facts) === hash(e.facts) &&
          hash(r.owner?.preferences) === hash(Object.fromEntries(cfg.approvedCapabilities.map(id => [id, 'ENABLED']))) &&
          r.agent.length === 1 && r.agent[0].agent_id === m.resources.relayAgent && r.agent[0].status === 'ACTIVE' && Date.parse(r.agent[0].expires_at) === Date.parse(e.expiresAt) &&
          hash(r.agent[0].capability_ids) === hash(cfg.approvedCapabilities) && hash(r.destinations) === hash([...cfg.destinations].sort((a,b) => a.backend_id.localeCompare(b.backend_id))), 'CAPABILITY_EXISTING_EVIDENCE_CONFLICT');
        return r.changes.some(c => c.revision === r.owner.revision && c.status === 'ACKNOWLEDGED') ? receipt(m, { capabilities: cfg.approvedCapabilities, source: e.evidenceRef }) : { status: 'MISSING' };
      } finally { await c.end(); }
    },
    async ensure() {
      const e = await expected(), c = await connect(config.database.urlFile, m.resources.appDatabase);
      try {
        await c.query('BEGIN'); await context(c);
        await c.query('SELECT pg_advisory_xact_lock(hashtext($1))', [scope.ownerId]);
        const r = await read(c);
        if (!r.installation) {
          requireThat(!r.binding && !r.evidence && r.changes.length === 0, 'PARTIAL_CAPABILITY_INSTALLATION_HELD');
          const b = cfg.binding;
          requireThat(b?.id && b.administrationRecordId && b.membershipRecordId && b.installationRecordId && b.auditRecordId, 'EXISTING_PLATFORM_BINDING_EVIDENCE_REQUIRED');
          await c.query("INSERT INTO capability_control.installations VALUES($1,$2,'qualification',true)", [m.installationId, scope.organizationId]);
          await c.query("INSERT INTO capability_control.platform_owner_bindings VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'ACTIVE',$11)",
            [m.installationId, scope.organizationId, scope.ownerId, b.id, b.revision, b.authorizationRef, b.administrationRecordId, b.membershipRecordId, b.installationRecordId, b.auditRecordId, e.expiresAt]);
          await c.query('INSERT INTO capability_control.owner_state(installation_id,owner_id,preferences) VALUES($1,$2,$3)', [m.installationId, scope.ownerId, Object.fromEntries(cfg.approvedCapabilities.map(id => [id, 'ENABLED']))]);
          await c.query('INSERT INTO capability_control.evidence VALUES($1,$2,$3,$4,$5,$6,$7,$8)', [m.installationId, scope.organizationId, scope.ownerId, e.registryVersion, e.facts, e.observedAt, e.expiresAt, e.evidenceRef]);
          await c.query("INSERT INTO capability_control.relay_agent_evidence VALUES($1,$2,$3,$4,1,$5,'ACTIVE',$6,$7)", [m.installationId, scope.ownerId, scope.organizationId, m.resources.relayAgent, JSON.stringify(cfg.approvedCapabilities), e.expiresAt, e.evidenceRef]);
          for (const d of cfg.destinations) await c.query('INSERT INTO capability_control.policy_destinations VALUES($1,$2,$3,$4,$5,$6,$7)', [m.installationId, scope.ownerId, d.backend_id, d.incarnation, d.enrollment_version, d.key_id, d.public_jwk]);
          await c.query("INSERT INTO capability_control.policy_changes(installation_id,owner_id,revision,policy_id,organization_id,capability_id,operation,destinations,status) VALUES($1,$2,1,$3,$4,$5,'enable',$6,'PENDING_PROPAGATION')",
            [m.installationId, scope.ownerId, cfg.policyId, scope.organizationId, cfg.policyCapabilityId, JSON.stringify(cfg.destinations)]);
        }
        await c.query('COMMIT');
      } catch (error) { await c.query('ROLLBACK'); throw error; } finally { await c.end(); }
      const { default: pg } = await import('pg');
      const propagateCapabilityPolicy = transport.propagate ?? (await import('../../../packages/capability-enforcement/src/ordering-transport.ts')).propagateCapabilityPolicy;
      const { secretFile } = await import('../postgres.mjs');
      const signer = (await readJson(config.environment.files.capabilitySigner)).signer;
      const pool = new pg.Pool({ connectionString: await secretFile(config.database.urlFile), max: 1 });
      try { await propagateCapabilityPolicy(pool, scope, signer, `http://127.0.0.1:${m.ports.relay}/api/v2/control/capability-fences`); }
      finally { await pool.end(); }
    },
  };
}
