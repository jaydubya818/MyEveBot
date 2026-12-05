import { readFile, mkdir, stat, rename, open } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { hash, requireThat } from './workflow.mjs';
import { privateJson } from './store.mjs';

const run = promisify(execFile);
const quote = value => '"' + value.replaceAll('"', '""') + '"';
function libpqEnv(connectionString) {
  const u = new URL(connectionString);
  requireThat([...u.searchParams.keys()].every(k => ['sslmode', 'channel_binding'].includes(k)), 'LIBPQ_URL_OPTIONS_UNSUPPORTED');
  return { PATH: process.env.PATH, PGHOST: u.hostname, PGPORT: u.port || '5432', PGDATABASE: decodeURIComponent(u.pathname.slice(1)),
    PGUSER: decodeURIComponent(u.username), PGPASSWORD: decodeURIComponent(u.password), PGSSLMODE: u.searchParams.get('sslmode') || 'prefer',
    PGCHANNELBINDING: u.searchParams.get('channel_binding') || 'prefer' };
}

/** A pooled Neon URL and its direct URL identify the same database. Never persist URL credentials. */
export function databaseIdentity(connectionString) {
  const u = new URL(connectionString);
  requireThat(['postgres:', 'postgresql:'].includes(u.protocol) && u.pathname.length > 1, 'POSTGRES_URL_REQUIRED');
  return `${u.hostname.toLowerCase().replace(/-pooler(?=\.)/, '')}:${u.port || '5432'}${decodeURIComponent(u.pathname)}`;
}
export async function secretFile(path) {
  const s = await stat(path);
  requireThat(s.isFile() && (s.mode & 0o077) === 0, 'PRIVATE_CREDENTIAL_FILE_REQUIRED');
  return (await readFile(path, 'utf8')).trim();
}
export async function connect(file, expectedIdentity) {
  const url = await secretFile(file);
  requireThat(databaseIdentity(url) === expectedIdentity, 'DATABASE_TARGET_MISMATCH');
  const { default: pg } = await import('pg');
  const c = new pg.Client({ connectionString: url, connectionTimeoutMillis: 10000, statement_timeout: 60000 });
  await c.connect();
  return c;
}

/** Content hashes stay private; owner messages and raw history never leave PostgreSQL. Includes protected schemas. */
export async function fingerprint(client) {
  await client.query("SET TIME ZONE 'UTC'");
  const tables = (await client.query(`SELECT n.nspname, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE c.relkind='r' AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%'
    ORDER BY n.nspname,c.relname`)).rows;
  const out = {};
  for (const t of tables) {
    const name = quote(t.nspname) + '.' + quote(t.relname);
    out[name] = (await client.query(`SELECT count(*)::text AS rows, md5(COALESCE(string_agg(h,'' ORDER BY h),'')) AS digest
      FROM (SELECT md5(row_to_json(t)::text) h FROM ${name} t) s`)).rows[0];
  }
  return out;
}

/** Consistent archive + actual restore rehearsal on an EMPTY, isolated, pre-authorized database.
 * Caller must hold the existing admission/rollout lock and have authoritative quiescence, including UNKNOWN checks. */
export function snapshotAdapter({ directory, databases, restoreDatabases, pgDump = 'pg_dump', pgRestore = 'pg_restore', quiescent }) {
  const receiptPath = join(directory, 'snapshot.json');
  return {
    async inspect({ binding, manifest }) {
      let receipt;
      try { receipt = JSON.parse(await readFile(receiptPath, 'utf8')); }
      catch (error) { if (error.code === 'ENOENT') return { status: 'MISSING' }; throw error; }
      requireThat(receipt.binding === binding && receipt.restored === true, 'SNAPSHOT_BINDING_MISMATCH');
      requireThat(receipt.archives?.length > 0 && receipt.archives.some(a => a.databaseIdentity === manifest.resources.appDatabase), 'APP_SNAPSHOT_REQUIRED');
      for (const archive of receipt.archives) requireThat(hash(await readFile(archive.path)) === archive.sha256, 'SNAPSHOT_ARCHIVE_CHANGED');
      return { status: 'MATCH', binding, evidenceDigest: hash(receipt) };
    },
    async apply({ binding, manifest, idempotencyKey }) {
      requireThat(await quiescent(manifest) === true, 'ACTIVE_OR_UNKNOWN_WORK_HELD');
      requireThat(databases.length > 0 && restoreDatabases, 'SNAPSHOT_TARGETS_REQUIRED');
      const all = databases.map(d => d.identity);
      requireThat(all.includes(manifest.resources.appDatabase) && all.every(d => Object.values(manifest.resources).includes(d)), 'SNAPSHOT_DATABASE_BINDING_REQUIRED');
      const targets = databases.map(d => restoreDatabases[d.name]?.identity);
      requireThat(targets.every(t => t && !all.includes(t)) && new Set(targets).size === targets.length, 'RESTORE_TARGET_MUST_BE_ISOLATED');
      await mkdir(directory, { recursive: true, mode: 0o700 });
      requireThat(((await stat(directory)).mode & 0o077) === 0, 'PRIVATE_SNAPSHOT_DIRECTORY_REQUIRED');
      const archives = [];
      for (const d of databases) {
        const restoreDatabase = restoreDatabases[d.name];
        requireThat(/^[A-Za-z0-9_-]+$/.test(d.name), 'INVALID_DATABASE_NAME');
        const source = await connect(d.urlFile, d.identity);
        let before;
        try { await source.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'); before = await fingerprint(source); await source.query('COMMIT'); }
        finally { await source.end(); }
        const path = join(directory, `${idempotencyKey}-${d.name}.dump`);
        const partial = path + '.partial-' + randomUUID();
        const archiveFile = await open(partial, 'wx', 0o600); await archiveFile.close();
        // libpq reads PGDATABASE as a connection string; credentials never enter argv or our logs.
        const env = libpqEnv(await secretFile(d.urlFile));
        await run(pgDump, ['--format=custom', '--file', partial], { env, timeout: 120000, maxBuffer: 1024 * 1024 });
        await run(pgRestore, ['--list', partial], { timeout: 30000, maxBuffer: 8 * 1024 * 1024 });
        await rename(partial, path);
        const target = await connect(restoreDatabase.urlFile, restoreDatabase.identity);
        try {
          const restored = await fingerprint(target);
          if (Object.keys(restored).length === 0) {
            const restoreEnv = libpqEnv(await secretFile(restoreDatabase.urlFile));
            await run(pgRestore, ['--exit-on-error', '--no-owner', '--no-privileges', '--dbname', restoreEnv.PGDATABASE, path],
              { env: restoreEnv, timeout: 120000, maxBuffer: 1024 * 1024 });
          } else requireThat(hash(restored) === hash(before), 'RESTORE_TARGET_NOT_EMPTY');
          requireThat(hash(await fingerprint(target)) === hash(before), 'RESTORE_HISTORY_MISMATCH');
          // Rehearsal schemas are retained. The owner supplies a separate empty target for each database; never DROP user data.
        } finally { await target.end(); }
        archives.push({ name: d.name, path, sha256: hash(await readFile(path)), databaseIdentity: d.identity, historyDigest: hash(before) });
      }
      requireThat(await quiescent(manifest) === true, 'QUIESCENCE_CHANGED_DURING_SNAPSHOT');
      await privateJson(receiptPath, { binding, restored: true, archives });
    },
  };
}

/** Reuses the canonical migration runner and checksum ledger. No replacement migration history. */
export function migrationAdapter({ urlFile, identity }) {
  return {
    async inspect({ binding, manifest }) {
      requireThat(identity === manifest.resources.appDatabase, 'MIGRATION_DATABASE_BINDING_REQUIRED');
      const { loadMigrations } = await import('../../apps/eve/scripts/migration-runner.ts');
      const migrations = await loadMigrations();
      const c = await connect(urlFile, identity);
      try {
        const present = (await c.query("SELECT to_regclass('sofie_schema_migrations') AS present")).rows[0].present;
        if (!present) return { status: 'MISSING' };
        const ledger = (await c.query('SELECT name,checksum FROM sofie_schema_migrations ORDER BY name')).rows;
        const expected = new Map(migrations.map(m => [m.name, m.checksum]));
        for (const row of ledger) requireThat(expected.get(row.name) === row.checksum, 'MIGRATION_LINEAGE_REQUIRES_CANONICAL_REVIEW');
        return ledger.length === migrations.length ? { status: 'MATCH', binding, evidenceDigest: hash(ledger) } : { status: 'MISSING' };
      } finally { await c.end(); }
    },
    async apply({ manifest }) {
      requireThat(identity === manifest.resources.appDatabase, 'MIGRATION_DATABASE_BINDING_REQUIRED');
      const { loadMigrations, runMigrations } = await import('../../apps/eve/scripts/migration-runner.ts');
      const c = await connect(urlFile, identity);
      try {
        await runMigrations({ query: async (q, p) => (await c.query(q, p)).rows, transaction: async statements => {
          await c.query('BEGIN');
          try { for (const s of statements) await c.query(s.sql, s.params); await c.query('COMMIT'); }
          catch (error) { await c.query('ROLLBACK'); throw error; }
        } }, await loadMigrations(), () => {});
      } finally { await c.end(); }
    },
  };
}

/** Register once in the existing owner-cohorts schema (#129). Never replace credentials, renew authority or reset counters. */
export function accountingAdapter({ urlFile, identity, credentialFile, accountingOwnerId, sourceSha256, validUntil, initializeEmptyDatabase = false, runtimeRole }) {
  const expected = async m => {
    requireThat(identity === m.resources.accountingDatabase, 'ACCOUNTING_DATABASE_BINDING_REQUIRED');
    const { qdevAccountingOwnerId } = await import('../../apps/eve/lib/qualification/qdev-owner.ts');
    const credential = await secretFile(credentialFile);
    requireThat(/^[a-f0-9]{64}$/.test(credential) && accountingOwnerId === qdevAccountingOwnerId(m.ownerId), 'ACCOUNTING_OWNER_BINDING_REQUIRED');
    return { owner_id: accountingOwnerId, credential_sha256: hash(credential), source_sha256: sourceSha256,
      journey_ceiling_microusd: Math.min(m.limits.perWorkMicrousd * m.limits.maxWorks, 5200000), max_works: m.limits.maxWorks,
      per_work_ceiling_microusd: m.limits.perWorkMicrousd, valid_until: new Date(validUntil).toISOString() };
  };
  return {
    async inspect({ binding, manifest }) {
      const e = await expected(manifest), c = await connect(urlFile, identity);
      try {
        if (!(await c.query("SELECT to_regclass('qdev_owner') AS present")).rows[0].present) {
          requireThat(initializeEmptyDatabase && Object.keys(await fingerprint(c)).length === 0, 'EXISTING_ACCOUNTING_SCHEMA_REQUIRED');
          return { status: 'MISSING' };
        }
        const row = (await c.query('SELECT * FROM qdev_owner WHERE owner_id=$1', [accountingOwnerId])).rows[0];
        if (!row) return { status: 'MISSING' };
        for (const [k, v] of Object.entries(e)) {
          const actual = row[k] instanceof Date ? row[k].toISOString() : typeof v === 'number' ? Number(row[k]) : row[k];
          requireThat(actual === v, 'ACCOUNTING_REGISTRATION_CONFLICT');
        }
        requireThat(!row.revoked_at && Date.parse(validUntil) > Date.now(), 'ACCOUNTING_REGISTRATION_INACTIVE');
        return { status: 'MATCH', binding, evidenceDigest: hash(e) };
      } finally { await c.end(); }
    },
    async apply({ manifest }) {
      const e = await expected(manifest);
      requireThat(Date.parse(validUntil) > Date.now(), 'ACCOUNTING_REGISTRATION_INACTIVE');
      const c = await connect(urlFile, identity);
      try {
        await c.query('BEGIN');
        await c.query("SELECT pg_advisory_xact_lock(hashtext('myeve.digital-worker.accounting/v1'))");
        if (!(await c.query("SELECT to_regclass('qdev_owner') AS present")).rows[0].present) {
          requireThat(initializeEmptyDatabase && Object.keys(await fingerprint(c)).length === 0, 'EXISTING_ACCOUNTING_SCHEMA_REQUIRED');
          const role = (await c.query('SELECT rolsuper,rolbypassrls,rolcreaterole,rolcreatedb FROM pg_roles WHERE rolname=$1', [runtimeRole])).rows[0];
          requireThat(role && !role.rolsuper && !role.rolbypassrls && !role.rolcreaterole && !role.rolcreatedb, 'EXISTING_RESTRICTED_ACCOUNTING_ROLE_REQUIRED');
          const schemas = [
            ['qualification-accounting.sql', 'f52677729d9e50ad7361273bfa8732b33fbe091ca77ce522736599081957671d'],
            ['owner-cohorts.sql', '5bc6057903f245ce45ea2d1ced6b707aa17ea8930a0821396e33345f4c2c7fb3'],
          ];
          for (const [name, digest] of schemas) {
            const sql = await readFile(new URL('../../apps/eve/lib/external-alpha/' + name, import.meta.url));
            requireThat(hash(sql) === digest, 'ACCOUNTING_SCHEMA_PIN_MISMATCH');
            await c.query(sql.toString('utf8'));
          }
          await c.query(`GRANT USAGE ON SCHEMA public TO ${quote(runtimeRole)}; GRANT EXECUTE ON FUNCTION qdev_owner_open(jsonb),qdev_cohort_call(jsonb) TO ${quote(runtimeRole)}`);
        }
        await c.query(`INSERT INTO qdev_owner(owner_id,credential_sha256,source_sha256,journey_ceiling_microusd,max_works,per_work_ceiling_microusd,valid_until)
          VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(owner_id) DO NOTHING`, Object.values(e));
        await c.query('COMMIT');
      } catch (error) {
        await c.query('ROLLBACK'); throw error;
      } finally { await c.end(); }
    },
  };
}

/** Parameterized owner-open-probe.mjs: two existing derived requests, runtime credentials, no reserve/dispatch/provider calls. */
export async function ledgerProbe({ manifest, runtimeUrlFile, adminUrlFile, identity, credentialFile, requests }) {
  requireThat(identity === manifest.resources.accountingDatabase, 'ACCOUNTING_DATABASE_BINDING_REQUIRED');
  requireThat(requests.length === 2 && new Set(requests.map(r => r.charter.id)).size === 2, 'TWO_DERIVED_REQUESTS_REQUIRED');
  const { QualificationAccounting } = await import('../../apps/eve/lib/external-alpha/qualification-accounting.ts');
  const { qdevAccountingOwnerId } = await import('../../apps/eve/lib/qualification/qdev-owner.ts');
  requireThat(requests.every(d => d.member.ownerId === qdevAccountingOwnerId(manifest.ownerId)), 'LEDGER_PROBE_OWNER_MISMATCH');
  const admin = await connect(adminUrlFile, identity), runtime = await connect(runtimeUrlFile, identity);
  try {
    const exposure = async () => (await admin.query('SELECT count(*)::text n, COALESCE(sum(ceiling_microusd),0)::text amount FROM qdev_work')).rows[0];
    const before = await exposure(), credential = await secretFile(credentialFile), cohortIds = [];
    for (const d of requests) {
      const accounting = new QualificationAccounting({ query: async (q, p) => (await runtime.query(q, p)).rows }, credential,
        { cohortId: d.charter.id, ownerId: d.member.ownerId, slot: d.member.slot }, { projectSha256: d.project.projectSha256, sourceSha256: d.project.sourceSha256 });
      const limits = { journeyCeilingMicrousd: d.charter.journeyCeilingMicrousd, maxWorks: d.charter.maxWorks };
      await accounting.open(limits);
      requireThat((await accounting.open(limits)).opened === false, 'COHORT_OPEN_NOT_IDEMPOTENT');
      requireThat((await accounting.status()).state === 'active', 'COHORT_NOT_ACTIVE');
      cohortIds.push(d.charter.id);
    }
    requireThat(hash(await exposure()) === hash(before), 'LEDGER_PROBE_CHANGED_EXPOSURE');
    const denied = (await runtime.query("SELECT has_table_privilege(current_user,'qdev_owner','SELECT') OR has_table_privilege(current_user,'qdev_owner','INSERT') OR has_table_privilege(current_user,'qdev_work','UPDATE') AS allowed")).rows[0].allowed === false;
    requireThat(denied, 'RUNTIME_TABLE_ACCESS_NOT_DENIED');
    return { ownerId: manifest.ownerId, chargedMicrousd: 0, operatorStepsBetween: 0, duplicateOpenWasNoop: true, cohortIds, runtimeTableAccessDenied: denied };
  } finally { await runtime.end(); await admin.end(); }
}
