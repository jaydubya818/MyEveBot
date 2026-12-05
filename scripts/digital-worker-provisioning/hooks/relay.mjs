import { verify, createPublicKey } from 'node:crypto';
import { connect, secretFile } from '../postgres.mjs';
import { hash, requireThat } from '../workflow.mjs';
import { readJson, exists, run, receipt } from './common.mjs';

export function relayHook(config) {
  const m = config.manifest, cfg = config.relay, scope = `myeve.hosted:${m.installationId}:${m.ownerId}`;
  return {
    async inspect() {
      const c = await connect(cfg.databaseUrlFile, cfg.databaseIdentity);
      try {
        const schema = (await c.query("SELECT to_regclass('accounts') AS present")).rows[0].present;
        if (!schema) return { status: 'MISSING' };
        if (!await exists(cfg.stateFile)) {
          const n = Number((await c.query('SELECT count(*) n FROM accounts')).rows[0].n);
          requireThat(n === 0 || await exists(cfg.bootstrapRecordFile), 'RELAY_EXISTING_STATE_UNRESOLVED');
          return { status: 'MISSING' };
        }
        const state = await readJson(cfg.stateFile);
        requireThat(state.installationId === m.installationId && state.ownerScope === scope && state.agentId === m.resources.relayAgent, 'RELAY_IDENTITY_CONFLICT');
        requireThat(state.coordination.destinations.length === 2 && state.coordination.destinations.every(d => d.ownerId === scope && d.installationId === m.installationId), 'RELAY_DESTINATION_CONFLICT');
        requireThat(hash(state.coordination.destinations) === hash(cfg.destinations.map(d => ({ ...d, accountId: state.accountId, agentId: state.agentId }))), 'RELAY_DESTINATION_CONFIGURATION_CONFLICT');
        const runtime = (await c.query('SELECT secret_hash,revoked_at FROM runtime_clients WHERE account_id=$1 AND id=$2', [state.accountId, state.runtimeClientId])).rows[0];
        const workload = (await c.query('SELECT agent_id,runtime_client_id,status,expires_at,revoked_at FROM workloads WHERE account_id=$1 AND id=$2', [state.accountId, state.workloadId])).rows[0];
        requireThat(runtime && !runtime.revoked_at && workload && !workload.revoked_at && workload.status === 'ACTIVE' && workload.agent_id === state.agentId && workload.runtime_client_id === state.runtimeClientId,
          'RELAY_AUTHORIZED_WORKLOAD_REQUIRED');
        const credential = await secretFile(config.environment.files.relayCredential);
        requireThat(runtime.secret_hash === hash(credential) && state.credential === credential, 'RELAY_RUNTIME_CREDENTIAL_CONFLICT');
        requireThat(Date.parse(workload.expires_at) > Date.now() && Date.parse(workload.expires_at) <= Date.parse(cfg.authorizedUntil), 'RELAY_AUTHORITY_WINDOW_REQUIRED');
        if (!await exists(config.environment.files.relayToken)) return { status: 'MISSING' };
        const token = await secretFile(config.environment.files.relayToken);
        const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());
        requireThat(token === state.workloadIdentityToken && claims.iss === cfg.issuerUrl && claims.aud === 'relay-pep' && claims.sub === state.workloadId && claims.accountId === state.accountId && claims.agentId === state.agentId &&
          claims.runtimeClientId === state.runtimeClientId && claims.taskId === state.taskId && claims.exp * 1000 <= Date.parse(cfg.authorizedUntil) && claims.exp * 1000 > Date.now(), 'RELAY_TOKEN_BINDING_REQUIRED');
        const [header, payload, signature] = token.split('.');
        requireThat(verify(null, Buffer.from(header + '.' + payload), createPublicKey(await secretFile(cfg.auditKeyFile)), Buffer.from(signature, 'base64url')), 'RELAY_TOKEN_SIGNATURE_REQUIRED');
        requireThat(state.workloadId === config.generation.relayEnrollment.workloadId, 'RELAY_GENERATED_ENROLLMENT_CONFLICT');
        if (!await exists(cfg.enrollmentFile) || !await exists(cfg.mcLeaseTemplateFile)) return { status: 'MISSING' };
        const enrollment = await readJson(cfg.enrollmentFile), mcLease = await readJson(cfg.mcLeaseTemplateFile);
        requireThat(enrollment.workloadId === state.workloadId && enrollment.installationId === m.installationId && enrollment.connectionId === m.resources.mcConnection &&
          enrollment.ownerId === scope && mcLease.workloadId === state.workloadId && mcLease.installationId === m.installationId && mcLease.ownerId === scope, 'RELAY_ENROLLMENT_BINDING_CONFLICT');
        const pending = (await c.query("SELECT count(*) n FROM control_outbox WHERE account_id=$1 AND aggregate_type IN ('capability_epoch','capability_fence','capability_owner_fence') AND published_at IS NULL", [state.accountId])).rows[0].n;
        // Pending delivery is not permission to delete history or reset the epoch. Canonical propagation follows in the MC step.
        return receipt(m, { accountId: state.accountId, workloadId: state.workloadId, pending: Number(pending) });
      } finally { await c.end(); }
    },
    async ensure() {
      requireThat(cfg.allowInitialization === true && Date.parse(cfg.authorizedUntil) > Date.now(), 'EXISTING_RELAY_INITIALIZATION_AUTHORITY_REQUIRED');
      await run(config.mac.node, ['--import', 'tsx', new URL('./relay-seed.mjs', import.meta.url).pathname, config.mac.configurationFile], { cwd: cfg.repository, timeout: 120000 });
    },
  };
}
