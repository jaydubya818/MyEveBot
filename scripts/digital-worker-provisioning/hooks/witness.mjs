// Capability recovery witness enrollment as a resumable #130 step (MyEveBot #128, increment 2).
// The Tester 1 defect left this as a manual custodian step that was never run, and derived its binding from a stale policy.
// Now: the binding is derived only from the canonical installed policy (policy-binding.mjs); the app recovery enrollment and the
// first enrollment + head in the configured witness store are written check-then-act; inspect reads back through the runtime path.
// Enrollments are immutable and unique per store, so renewal or replacement is a manifest revision naming a NEW store (same epoch,
// later expiry): this step enrolls there and never touches the old store. Store creation (database, schema, restricted role) stays
// with the custodian; this step refuses a store that is not the reviewed schema with an EXECUTE-only runtime role.
import { requireThat, hash } from '../workflow.mjs';
import { databaseIdentity, secretFile } from '../postgres.mjs';
import { receipt } from './common.mjs';
import { createRequire } from 'node:module';

const app = path => import(new URL('../../../' + path, import.meta.url).href);

export function witnessHook(config, deps = {}) {
  const m = config.manifest, files = config.environment.files, cfg = config.witness ?? {};
  const scope = { ownerId: `myeve.hosted:${m.installationId}:${m.ownerId}`, organizationId: config.capability.organizationId, installationId: m.installationId };
  const pg = () => createRequire(import.meta.url)('pg');
  const connect = deps.connect ?? (async url => { const c = new (pg().Client)({ connectionString: url, connectionTimeoutMillis: 30000 }); await c.connect(); return c; });
  const RW = async () => deps.recovery ?? app('packages/capability-enforcement/src/recovery-witness.ts');
  const canonical = async () => {
    if (deps.canonical) return deps.canonical();
    const { assertCanonicalPolicy, readInstalledPolicy } = await import('../policy-binding.mjs');
    return assertCanonicalPolicy({ manifest: m, policy: JSON.parse(await secretFile(files.alphaPolicy)),
      ...await readInstalledPolicy(files.appDirectUrl, m.resources.appDatabase), witnessInstallationDigest: await secretFile(files.witnessInstallationDigest) });
  };
  async function expected() {
    const binding = await canonical(); // refuses any policy other than the installed one, before any write
    const runtimeUrl = await secretFile(files.witnessRuntimeUrl);
    requireThat(databaseIdentity(runtimeUrl) === m.resources.witnessDatabase, 'WITNESS_DATABASE_MISMATCH');
    const qualification = JSON.parse(await secretFile(cfg.qualificationFile));
    requireThat(qualification.installationId === m.installationId && Date.parse(qualification.expiresAt) > Date.now()
      && Date.parse(qualification.expiresAt) <= Date.parse(config.capability.authorizedUntil), 'WITNESS_QUALIFICATION_NOT_CURRENT');
    return { enrollmentId: await secretFile(files.witnessEnrollment), epoch: await secretFile(files.recoveryEpoch),
      qualificationDigest: await secretFile(files.witnessQualificationDigest), installationDigest: binding.installationDigest,
      runtimeRole: decodeURIComponent(new URL(runtimeUrl).username), expiresAt: new Date(qualification.expiresAt).toISOString(), runtimeUrl };
  }
  const witnessOf = e => ({ kind: 'postgres', databaseUrl: e.runtimeUrl, epoch: e.epoch, enrollmentId: e.enrollmentId,
    qualificationDigest: e.qualificationDigest, installationDigest: e.installationDigest });
  const row = e => [e.enrollmentId, scope.organizationId, scope.installationId, scope.ownerId, e.epoch, e.runtimeRole, e.qualificationDigest, e.installationDigest];
  const same = (r, e) => r && hash([r.enrollment_id, r.organization_id, r.installation_id, r.owner_id, r.epoch, String(r.runtime_role), r.qualification_digest,
    r.installation_digest]) === hash(row(e)) && new Date(r.expires_at).getTime() === Date.parse(e.expiresAt);
  async function appState(e) {
    const a = await connect(await secretFile(config.database.urlFile));
    try {
      await a.query('BEGIN READ ONLY');
      const epochs = (await a.query('SELECT epoch FROM capability_control.recovery_enrollments WHERE installation_id=$1 AND owner_id=$2', [scope.installationId, scope.ownerId])).rows.map(r => r.epoch);
      const head = epochs.length ? await (await RW()).recoveryHead(a, scope, witnessOf(e)) : null;
      return { epochs, head };
    } finally { await a.query('ROLLBACK').catch(() => {}); await a.end(); }
  }
  async function storeState(w) {
    const fns = (await w.query("SELECT proname::text FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='capability_witness' AND prosecdef")).rows.map(r => r.proname);
    requireThat(['advance_head', 'assert_enrollment', 'read_head'].every(f => fns.includes(f)), 'WITNESS_SCHEMA_REQUIRED');
    const enrollment = (await w.query(`SELECT enrollment_id,organization_id,installation_id,owner_id,epoch,runtime_role::text,qualification_digest,installation_digest,expires_at
      FROM capability_witness.enrollments WHERE installation_id=$1 AND owner_id=$2`, [scope.installationId, scope.ownerId])).rows;
    const head = (await w.query('SELECT revision,digest FROM capability_witness.heads WHERE installation_id=$1 AND owner_id=$2', [scope.installationId, scope.ownerId])).rows;
    return { enrollment, head };
  }
  async function runtimeRoleRestricted(w, role) {
    const [r] = (await w.query(`SELECT NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)
      AND NOT has_table_privilege(rolname,'capability_witness.enrollments','SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
      AND NOT has_table_privilege(rolname,'capability_witness.heads','SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
      AND NOT EXISTS (SELECT 1 FROM pg_roles x WHERE x.rolname<>r.rolname AND pg_has_role(r.rolname,x.oid,'MEMBER')) AS ok FROM pg_roles r WHERE rolname=$1`, [role])).rows;
    requireThat(r?.ok === true, 'WITNESS_RUNTIME_ROLE_NOT_RESTRICTED');
  }
  async function readback(e, head) {
    try { await (await RW()).assertRecoveryHead(witnessOf(e), head); return 'MATCH'; }
    catch (error) { return /UNAVAILABLE/.test(String(error?.message)) ? 'MISSING' : 'DRIFT'; }
  }
  return {
    /** Read-only; MATCH only when the runtime path reads back the app head under the canonical binding. */
    async inspect() {
      const e = await expected(), s = await appState(e);
      if (!s.epochs.length) return { status: 'MISSING' };
      requireThat(s.epochs.length === 1 && s.epochs[0] === e.epoch, 'APP_RECOVERY_ENROLLMENT_DRIFT');
      const r = await readback(e, s.head);
      requireThat(r !== 'DRIFT', 'WITNESS_DRIFT');
      return r === 'MATCH' ? receipt(m, { witnessDatabase: m.resources.witnessDatabase, enrollmentId: e.enrollmentId, installationDigest: e.installationDigest,
        expiresAt: e.expiresAt, head: s.head }) : r === 'MISSING' ? { status: 'MISSING' } : r;
    },
    /** Check-then-act, resumable after an interruption at any point; never updates or deletes a witness or app row.
     * `head` (renewal only): seed the replacement store with the exact head the app will hold after an already computed, not yet
     * committed re-date of its capability evidence (same epoch/scope). Readback then proves the store holds exactly that head. */
    async ensure({ head: planned } = {}) {
      const e = await expected();
      if (planned) requireThat(planned.schema === 'capability-control.recovery-head.v1' && planned.epoch === e.epoch && planned.ownerId === scope.ownerId &&
        planned.organizationId === scope.organizationId && planned.installationId === scope.installationId && Number.isSafeInteger(planned.revision) && planned.revision >= 1 &&
        /^[a-f0-9]{64}$/.test(planned.digest), 'WITNESS_PLANNED_HEAD_INVALID');
      const w = await connect(await secretFile(cfg.adminUrlFile));
      try {
        requireThat(databaseIdentity(await secretFile(cfg.adminUrlFile)) === m.resources.witnessDatabase, 'WITNESS_ADMIN_TARGET_REQUIRED');
        await runtimeRoleRestricted(w, e.runtimeRole);
        const before = await storeState(w);
        requireThat(before.enrollment.length === 0 ? before.head.length === 0 : before.enrollment.length === 1 && same(before.enrollment[0], e), 'WITNESS_ENROLLMENT_DRIFT');
        let s = await appState(e);
        requireThat(s.epochs.length === 0 || (s.epochs.length === 1 && s.epochs[0] === e.epoch), 'APP_RECOVERY_ENROLLMENT_DRIFT');
        if (!s.epochs.length) {
          const a = await connect(await secretFile(config.database.urlFile));
          try { await a.query('BEGIN'); await a.query('INSERT INTO capability_control.recovery_enrollments(installation_id,owner_id,epoch) VALUES($1,$2,$3)', [scope.installationId, scope.ownerId, e.epoch]); await a.query('COMMIT'); }
          catch (error) { await a.query('ROLLBACK').catch(() => {}); throw error; } finally { await a.end(); }
          s = await appState(e);
        }
        if (planned) {
          requireThat(s.epochs.length === 1 && planned.revision === s.head.revision, 'WITNESS_PLANNED_HEAD_INVALID');
          s = { ...s, head: planned };
        }
        if (before.head.length) requireThat(Number(before.head[0].revision) === s.head.revision && before.head[0].digest === s.head.digest, 'WITNESS_HEAD_DRIFT');
        if (!before.enrollment.length) {
          await w.query('BEGIN');
          try {
            await w.query('INSERT INTO capability_witness.enrollments VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::timestamptz)', [...row(e), e.expiresAt]);
            await w.query('INSERT INTO capability_witness.heads VALUES($1,$2,$3,$4,$5,$6)', [e.enrollmentId, scope.organizationId, scope.installationId, scope.ownerId, s.head.revision, s.head.digest]);
            await w.query('COMMIT');
          } catch (error) { await w.query('ROLLBACK').catch(() => {}); throw error; }
        }
        requireThat(await readback(e, s.head) === 'MATCH', 'WITNESS_READBACK_REQUIRED');
      } finally { await w.end(); }
    },
  };
}
