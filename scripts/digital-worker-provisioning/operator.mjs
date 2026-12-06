import { readFile } from 'node:fs/promises';
import { hash, requireThat } from './workflow.mjs';
import { privateJson } from './store.mjs';
import { snapshotAdapter, migrationAdapter, accountingAdapter, ledgerProbe, connect, secretFile, databaseIdentity } from './postgres.mjs';
import { environmentAdapter, serviceAdapter } from './configuration.mjs';

/** Reuse canonical owner identities; creating an operator record never creates a second user/account. */
export function identityAdapter({ recordPath, readExistingIdentity, inspectArtifacts, ensureArtifacts }) {
  return {
    async inspect({ manifest, binding }) {
      const existing = await readExistingIdentity(manifest);
      requireThat(existing?.ownerId === manifest.ownerId && existing.installationId === manifest.installationId && existing.projectId === manifest.projectId,
        'EXISTING_IDENTITY_REQUIRED');
      let record;
      try { record = JSON.parse(await readFile(recordPath, 'utf8')); }
      catch (error) { if (error.code === 'ENOENT') return { status: 'MISSING' }; throw error; }
      requireThat(hash(record) === hash(existing), 'EXISTING_IDENTITY_CONFLICT');
      if (inspectArtifacts && !await inspectArtifacts()) return { status: 'MISSING' };
      return { status: 'MATCH', binding, evidenceDigest: hash(record) };
    },
    async apply({ manifest }) {
      const existing = await readExistingIdentity(manifest);
      requireThat(existing?.ownerId === manifest.ownerId && existing.installationId === manifest.installationId && existing.projectId === manifest.projectId,
        'EXISTING_IDENTITY_REQUIRED');
      await privateJson(recordPath, existing);
      if (ensureArtifacts) await ensureArtifacts();
    },
  };
}

/** Actual credential boundary, not a list of different names. Unreachable hosts do not count as denials. */
export async function databaseIsolation({ runtimeUrlFile, identity, runtimeRole, otherDatabaseUrlFiles, kind = 'app' }) {
  const c = await connect(runtimeUrlFile, identity);
  try {
    const role = (await c.query('SELECT current_user AS name, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole FROM pg_roles WHERE rolname=current_user')).rows[0];
    requireThat(role?.name === runtimeRole && !role.rolsuper && !role.rolbypassrls && !role.rolcreatedb && !role.rolcreaterole, 'ISOLATED_RUNTIME_ROLE_REQUIRED');
    if (kind === 'app') {
      const { assertQualifiedCapabilityRuntimeRole } = await import('../../packages/capability-enforcement/src/postgres.ts');
      await assertQualifiedCapabilityRuntimeRole(c);
    } else {
      const tables = { accounting: ['public.qdev_owner', 'public.qdev_charter', 'public.qdev_work'], journal: ['public.qjourney_event'],
        witness: ['capability_witness.enrollments', 'capability_witness.heads'] }[kind];
      requireThat(tables, 'ISOLATION_DATABASE_KIND_REQUIRED');
      for (const table of tables) {
        const privileges = kind === 'journal' ? 'UPDATE,DELETE,TRUNCATE,TRIGGER' : 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER';
        requireThat((await c.query('SELECT has_table_privilege(current_user,$1,$2) allowed', [table, privileges])).rows[0].allowed === false, 'PROTECTED_DATABASE_TABLE_ACCESS');
      }
    }
  } finally { await c.end(); }
  const { default: pg } = await import('pg');
  const own = new URL(await secretFile(runtimeUrlFile));
  requireThat(otherDatabaseUrlFiles.length >= 1, 'OTHER_INSTALLATION_DATABASE_REQUIRED');
  for (const file of otherDatabaseUrlFiles) {
    const other = new URL(await secretFile(file));
    requireThat(databaseIdentity(own.href) !== databaseIdentity(other.href), 'DATABASE_BOUNDARIES_REQUIRED');
    other.username = own.username; other.password = own.password;
    // A Neon database-level denial (42501) can take 15-30 s to return; a timeout is never counted as a denial.
    const cross = new pg.Client({ connectionString: other.href, connectionTimeoutMillis: 60000 });
    let denied = false;
    try { await cross.connect(); }
    catch (error) { denied = ['42501', '28P01', '28000'].includes(error.code); }
    finally { await cross.end(); }
    requireThat(denied, 'CROSS_DATABASE_DENIAL_NOT_PROVEN');
  }
  return true;
}

export async function peerDatabaseTargets(manifest, registry, resource, appTargets, kindTargets = []) {
  const peers = registry.filter(entry => entry.installationId !== manifest.installationId);
  const peerApps = peers.map(entry => entry.resources?.appDatabase);
  requireThat(peers.length >= 2 && new Set(peers.map(entry => entry.installationId)).size === peers.length &&
    peerApps.every(identity => typeof identity === 'string' && identity.length > 0) && new Set(peerApps).size === peers.length,
    'PEER_APP_DATABASE_BOUNDARIES_REQUIRED');

  // An existing chat-only or owner peer may not have the specialized database. Its app boundary still counts.
  const expected = new Set([...peerApps, ...peers.map(entry => entry.resources[resource]).filter(identity => identity != null)]);
  const files = [...new Set([...appTargets, ...kindTargets])];
  const observed = new Set(await Promise.all(files.map(async file => databaseIdentity(await secretFile(file)))));
  requireThat(expected.size === observed.size && [...expected].every(identity => observed.has(identity)),
    'ALL_OTHER_INSTALLATION_BOUNDARIES_REQUIRED_' + resource);
  return files;
}

/** Compose versioned installation hooks with canonical database/configuration operations. No second Work engine. */
export async function createAdapters(config) {
  requireThat(!config.ownerHooksModule, 'VERSIONED_INSTALLATION_HOOKS_REQUIRED');
  const { createInstallationHooks } = await import('./hooks/index.mjs');
  const hooks = await createInstallationHooks(config);
  const accounting = async () => {
    const requests = await hooks.deriveProbeRequests(config.manifest), sourceSha256 = requests[0].project.sourceSha256;
    requireThat(!config.accounting.sourceSha256 || config.accounting.sourceSha256 === sourceSha256, 'ACCOUNTING_DERIVED_SOURCE_MISMATCH');
    return accountingAdapter({ ...config.accounting, sourceSha256 });
  };
  const adapters = {
    identity: identityAdapter({ ...config.identity, readExistingIdentity: hooks.readExistingIdentity, inspectArtifacts: hooks.inspectArtifacts, ensureArtifacts: hooks.ensureArtifacts }),
    snapshot: snapshotAdapter({ ...config.snapshot, quiescent: hooks.quiescent }),
    database: migrationAdapter(config.database),
    accounting: { inspect: async context => (await accounting()).inspect(context), apply: async context => (await accounting()).apply(context) },
    environment: environmentAdapter({ ...config.environment, publish: hooks.publishEnvironment, readback: hooks.environmentReadback }),
    isolation: async manifest => {
      for (const [kind, resource] of Object.entries({ app: 'appDatabase', accounting: 'accountingDatabase', journal: 'journalDatabase', witness: 'witnessDatabase' })) {
        // Witness custody applies to full TESTER installations; the OWNER profile does not claim independent custody.
        if (kind === 'witness' && manifest.role === 'OWNER') continue;
        const boundary = kind === 'app' ? config.isolation : config.isolation[kind];
        requireThat(boundary?.identity === manifest.resources[resource], 'ISOLATION_BOUNDARY_REQUIRED_' + kind);
        const runtimeFile = config.environment.files[{ app: 'appRuntimeUrl', accounting: 'accountingRuntimeUrl', journal: 'journalRuntimeUrl', witness: 'witnessRuntimeUrl' }[kind]];
        requireThat(await secretFile(boundary.runtimeUrlFile) === await secretFile(runtimeFile) && (kind !== 'app' || boundary.runtimeRole === manifest.resources.runtimeRole), 'DEPLOYED_RUNTIME_CREDENTIAL_BINDING_REQUIRED_' + kind);
        const otherDatabaseUrlFiles = await peerDatabaseTargets(manifest, config.registry, resource,
          config.isolation.otherDatabaseUrlFiles ?? [], boundary.otherDatabaseUrlFiles);
        await databaseIsolation({ ...boundary, kind, otherDatabaseUrlFiles });
      }
      return true;
    },
    ledgerProbe: async manifest => {
      requireThat(config.ledger.identity === manifest.resources.accountingDatabase &&
        await secretFile(config.ledger.runtimeUrlFile) === await secretFile(config.environment.files.accountingRuntimeUrl) &&
        await secretFile(config.ledger.credentialFile) === await secretFile(config.environment.files.accountingCredential), 'DEPLOYED_ACCOUNTING_PROBE_BINDING_REQUIRED');
      return ledgerProbe({ ...config.ledger, manifest, requests: await hooks.deriveProbeRequests(manifest) });
    },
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
