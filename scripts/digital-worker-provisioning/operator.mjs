import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { hash, requireThat } from './workflow.mjs';
import { privateJson } from './store.mjs';
import { snapshotAdapter, migrationAdapter, accountingAdapter, ledgerProbe, connect, secretFile, databaseIdentity } from './postgres.mjs';
import { environmentAdapter, serviceAdapter } from './configuration.mjs';

/** Reuse canonical owner identities; creating an operator record never creates a second user/account. */
export function identityAdapter({ recordPath, readExistingIdentity }) {
  return {
    async inspect({ manifest, binding }) {
      const existing = await readExistingIdentity(manifest);
      requireThat(existing?.ownerId === manifest.ownerId && existing.installationId === manifest.installationId && existing.projectId === manifest.projectId,
        'EXISTING_IDENTITY_REQUIRED');
      let record;
      try { record = JSON.parse(await readFile(recordPath, 'utf8')); }
      catch (error) { if (error.code === 'ENOENT') return { status: 'MISSING' }; throw error; }
      requireThat(hash(record) === hash(existing), 'EXISTING_IDENTITY_CONFLICT');
      return { status: 'MATCH', binding, evidenceDigest: hash(record) };
    },
    async apply({ manifest }) {
      const existing = await readExistingIdentity(manifest);
      requireThat(existing?.ownerId === manifest.ownerId && existing.installationId === manifest.installationId && existing.projectId === manifest.projectId,
        'EXISTING_IDENTITY_REQUIRED');
      await privateJson(recordPath, existing);
    },
  };
}

/** Actual credential boundary, not a list of different names. Unreachable hosts do not count as denials. */
export async function databaseIsolation({ runtimeUrlFile, identity, runtimeRole, otherDatabaseUrlFiles }) {
  const c = await connect(runtimeUrlFile, identity);
  try {
    const role = (await c.query('SELECT current_user AS name, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole FROM pg_roles WHERE rolname=current_user')).rows[0];
    requireThat(role?.name === runtimeRole && !role.rolsuper && !role.rolbypassrls && !role.rolcreatedb && !role.rolcreaterole, 'ISOLATED_RUNTIME_ROLE_REQUIRED');
    const { assertQualifiedCapabilityRuntimeRole } = await import('../../packages/capability-enforcement/src/postgres.ts');
    await assertQualifiedCapabilityRuntimeRole(c);
  } finally { await c.end(); }
  const { default: pg } = await import('pg');
  const own = new URL(await secretFile(runtimeUrlFile));
  requireThat(otherDatabaseUrlFiles.length >= 1, 'OTHER_INSTALLATION_DATABASE_REQUIRED');
  for (const file of otherDatabaseUrlFiles) {
    const other = new URL(await secretFile(file));
    requireThat(databaseIdentity(own.href) !== databaseIdentity(other.href), 'DATABASE_BOUNDARIES_REQUIRED');
    other.username = own.username; other.password = own.password;
    const cross = new pg.Client({ connectionString: other.href, connectionTimeoutMillis: 10000 });
    let denied = false;
    try { await cross.connect(); }
    catch (error) { denied = ['42501', '28P01', '28000'].includes(error.code); }
    finally { await cross.end(); }
    requireThat(denied, 'CROSS_DATABASE_DENIAL_NOT_PROVEN');
  }
  return true;
}

/** The primary owner supplies wrappers around existing registration/publication/readback entry points.
 * This module composes them with reusable database/configuration operations; it never starts a Work engine. */
export async function createAdapters(config) {
  requireThat(config.ownerHooksModule?.startsWith('/'), 'EXISTING_OWNER_HOOKS_MODULE_REQUIRED');
  const owner = await import(pathToFileURL(config.ownerHooksModule).href);
  const hooks = await owner.createInstallationHooks(config);
  const adapters = {
    identity: identityAdapter({ ...config.identity, readExistingIdentity: hooks.readExistingIdentity }),
    snapshot: snapshotAdapter({ ...config.snapshot, quiescent: hooks.quiescent }),
    database: migrationAdapter(config.database),
    accounting: accountingAdapter(config.accounting),
    environment: environmentAdapter({ ...config.environment, publish: hooks.publishEnvironment, readback: hooks.environmentReadback }),
    isolation: async () => databaseIsolation(config.isolation),
    ledgerProbe: async manifest => ledgerProbe({ ...config.ledger, manifest, requests: await hooks.deriveProbeRequests(manifest) }),
    hostedWork: hooks.readHostedWork,
    quiescent: hooks.quiescent, rollbackCompatible: hooks.rollbackCompatible,
    rollbackConfiguration: hooks.rollbackConfiguration, rollbackReadback: hooks.rollbackReadback,
  };
  for (const service of ['relay', 'missioncontrol', 'factory', 'myapps', 'readiness']) {
    requireThat(hooks[service]?.inspect && hooks[service]?.ensure, 'EXISTING_SERVICE_HOOK_REQUIRED_' + service);
    adapters[service] = serviceAdapter(hooks[service]);
  }
  return adapters;
}
