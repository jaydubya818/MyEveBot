import { join } from 'node:path';
import { hash, requireThat } from '../workflow.mjs';
import { connect, secretFile } from '../postgres.mjs';
import { assertFactoryEnrollmentBinding } from '../configuration.mjs';
import { run, readJson, mapEntry, mergeSharedEntry, receipt, verifySource } from './common.mjs';

function assertEnrollmentTransition(current, desired, previousDigest) {
  if (!current || hash(current.document) === hash(desired)) return;
  requireThat(hash(current.document) === previousDigest, 'MC_APP_ENROLLMENT_CONFLICT');
  requireThat(desired.revision === Number(current.revision) + 1, 'MC_ENROLLMENT_NEXT_REVISION_REQUIRED');
}

/** Canonical guard permits only revision+1 updates. Identical retry must be a readback, never an UPDATE. */
export async function reconcileAppEnrollment(c, manifest, desired, previousDigest) {
  try {
    await c.query('BEGIN'); await c.query("SELECT set_config('myeve.missioncontrol_owner',$1,true)", [manifest.ownerId]);
    const old = (await c.query('SELECT revision,document FROM missioncontrol_owner_enrollments WHERE owner_id=$1 AND installation_id=$2 FOR UPDATE',
      [manifest.ownerId, manifest.installationId])).rows[0];
    assertEnrollmentTransition(old, desired, previousDigest);
    if (!old) await c.query('INSERT INTO missioncontrol_owner_enrollments(owner_id,installation_id,revision,document) VALUES($1,$2,$3,$4)',
      [manifest.ownerId, manifest.installationId, desired.revision, desired]);
    else if (hash(old.document) !== hash(desired)) await c.query('UPDATE missioncontrol_owner_enrollments SET revision=$3,document=$4 WHERE owner_id=$1 AND installation_id=$2',
      [manifest.ownerId, manifest.installationId, desired.revision, desired]);
    await c.query('COMMIT');
  } catch (error) { await c.query('ROLLBACK'); throw error; }
}

/** Port of mc-prod.mjs, constrained to the installation's ALREADY authorized connection. No renewal or connect grants are minted. */
export function convexClient(config) {
  const cli = join(config.repository, 'node_modules/.bin/convex');
  const call = async (args, input) => run(cli, [...args, '--prod'], { cwd: config.repository, env: { ...process.env, CONVEX_DEPLOYMENT: config.deployment }, input });
  return {
    async target() { requireThat(JSON.parse(await call(['function-spec'])).url === config.origin, 'CONVEX_TARGET_MISMATCH'); },
    async envGet(name) { return JSON.parse((await call(['env', 'get', name])).trim() || '{}'); },
    async envSet(name, value) { await call(['env', 'set', name], JSON.stringify(value)); },
    async connections() {
      const lines = (await call(['data', 'enterpriseAppConnections', '--format', 'jsonLines', '--limit', '1000'])).trim().split('\n').filter(Boolean).map(JSON.parse);
      requireThat(lines.length < 1000, 'CONNECTION_INVENTORY_INCOMPLETE');
      return lines;
    },
    async install(actorOperatorId, connectionId, enrollment) {
      // Enrollment contains public keys and bindings only. Credential values stay in stdin-based shared-map writes.
      return JSON.parse(await call(['run', 'sofieOperatorSetup:installEnrollment', JSON.stringify({ actorOperatorId, connectionId, enrollment })]));
    },
  };
}

export function missionControlHook(config, client = convexClient(config.missioncontrol)) {
  const m = config.manifest, cfg = config.missioncontrol;
  async function desired() {
    const { ownerEnrollmentSchema } = await import('../../../apps/eve/lib/missioncontrol/execution-permit.ts');
    const full = ownerEnrollmentSchema.parse(await readJson(config.environment.files.enrollment));
    requireThat(full.installationId === m.installationId && full.ownerId === m.ownerId && full.connectionId === m.resources.mcConnection &&
      full.maxCostMicrousd <= m.limits.perWorkMicrousd && full.expiresAt <= Date.parse(cfg.authorizedUntil) && full.expiresAt > Date.now() && full.revokedAt === null,
      'MC_ENROLLMENT_AUTHORITY_MISMATCH');
    await assertFactoryEnrollmentBinding(full, await readJson(config.environment.files.runtime), await readJson(config.environment.files.profile));
    const { ownerFactoryAdapter, relayLeaseEnrollmentSha256, ...enrollment } = full;
    const connections = await client.connections(), connection = connections.find(c => c._id === m.resources.mcConnection);
    requireThat(connection && !connection.revokedAt && connection.expiresAt >= full.expiresAt && connection.keyId === cfg.connectionKeyId &&
      connection.ownerId === full.missionControlOwnerId && connection.projectId === full.projectId && connection.tenantId === full.tenantId,
      'EXISTING_MC_CONNECTION_REQUIRED');
    // MissionControl keys this map by installation id; each entry has exactly these fields (convex/lib/sofieConfirmation.ts confirmationInstallation).
    const installation = cfg.confirmationInstallation;
    requireThat(installation && hash(Object.keys(installation).sort()) === hash(['codeScopeIds', 'keys', 'missionControlOwnerId', 'ownerSubject', 'planner', 'repository', 'repositoryId']) &&
      installation.ownerSubject === full.ownerSubject && installation.missionControlOwnerId === full.missionControlOwnerId, 'MC_CONFIRMATION_INSTALLATION_MISMATCH');
    const maps = [
      ['MC_SOFIE_CONFIRMATION_INSTALLATIONS', m.installationId, installation],
      ['MC_SOFIE_CONFIRMATION_SUBMITTER_SECRETS', m.installationId, { secret: await secretFile(config.environment.files.confirmSubmitter) }],
      ['MC_SOFIE_CONNECTION_SECRETS', m.resources.mcConnection, { keyId: cfg.connectionKeyId, secret: await secretFile(config.environment.files.mcSecret) }],
      ['MC_SOFIE_FACTORY_RESULT_PINS', m.resources.mcConnection, cfg.resultPins],
    ];
    requireThat(cfg.resultPins?.sourceDigest && cfg.resultPins?.configurationDigest && cfg.resultPins?.profileHash && cfg.resultPins?.verifierPolicySha256,
      'MC_FACTORY_RESULT_PINS_REQUIRED');
    return { full, enrollment, connection, maps };
  }
  const readApp = async () => {
    const c = await connect(config.database.urlFile, m.resources.appDatabase);
    try {
      await c.query('BEGIN READ ONLY'); await c.query("SELECT set_config('myeve.missioncontrol_owner',$1,true)", [m.ownerId]);
      return (await c.query('SELECT revision,document FROM missioncontrol_owner_enrollments WHERE owner_id=$1 AND installation_id=$2', [m.ownerId, m.installationId])).rows[0];
    } finally { await c.end(); }
  };
  return {
    async inspect() {
      await verifySource(cfg.repository, cfg.sourceSha); await client.target();
      const d = await desired(), app = await readApp();
      assertEnrollmentTransition(app, d.full, cfg.previousEnrollmentDigest);
      let matches = app && hash(app.document) === hash(d.full) && hash(d.connection.installedEnrollment ?? null) === hash(d.enrollment);
      for (const [variable, key, value] of d.maps) matches &&= hash(mapEntry(await client.envGet(variable), key) ?? null) === hash(value);
      return matches ? receipt(m, { enrollmentRevision: d.full.revision, connectionId: m.resources.mcConnection }) : { status: 'MISSING' };
    },
    async ensure() {
      await client.target(); const d = await desired();
      assertEnrollmentTransition(await readApp(), d.full, cfg.previousEnrollmentDigest);
      for (const [variable, key, value] of d.maps) await mergeSharedEntry(client, variable, key, value);
      if (hash(d.connection.installedEnrollment ?? null) !== hash(d.enrollment)) {
        const r = await client.install(cfg.actorOperatorId, m.resources.mcConnection, d.enrollment);
        requireThat(r.revision === d.full.revision, 'MC_INSTALL_READBACK_REQUIRED');
      }
      const c = await connect(config.database.urlFile, m.resources.appDatabase);
      try { await reconcileAppEnrollment(c, m, d.full, cfg.previousEnrollmentDigest); }
      finally { await c.end(); }
    },
  };
}
