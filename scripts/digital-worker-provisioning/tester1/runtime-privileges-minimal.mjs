// Tester 1 runtime-role MINIMUM privileges for the normal login, signed Work, result and private-preview routes.
// Run from the reviewed operator checkout (scripts/digital-worker-provisioning/postgres.mjs) as:
//   MYEVE_SOURCE_APP=<release checkout>/apps/eve MYEVE_RECEIPT_DIR=<private 0700 dir> node <this> <provisioning.json> --rehearse|--apply
// MYEVE_REHEARSAL_DATABASE (localhost only) defaults to the isolated restore. No secret is read from or written to this file.
//   --rehearse : isolated restore only (127.0.0.1:55441/restore_tester_1_app). Recreates the live role's exact privilege set there, proves the
//                traced statements are denied before and allowed after the 7 grants, and that excluded statements stay denied.
//   --apply    : once, after review PASS, on the Tester 1 app DB (one transaction, exact readback). A 0600 pending record with the
//                preflight fingerprint and approved grant set is written before any grant; the receipt replaces it after COMMIT.
//   --recover  : read-only. Compares current rights with the pending record: APPLIED -> receipt, NOT_APPLIED -> aborted record,
//                anything else -> RECOVERY_DRIFT (nothing changed). Never grants, never retries.
// The target is pinned to Tester 1 (tester1/guard.mjs) and checked before any database connection.
// Never: ownership, CREATE, TRUNCATE/REFERENCES/TRIGGER, role attributes, other schemas/databases, peer access, REVOKE on live.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
const need = k => { const v = process.env[k]; if (!v) throw Error('ENV_REQUIRED ' + k); return v; };
const W = process.cwd(), SRC = need('MYEVE_SOURCE_APP'), OUT = need('MYEVE_RECEIPT_DIR'), mode = process.argv[3];
const REHEARSAL = process.env.MYEVE_REHEARSAL_DATABASE ?? 'postgres://postgres@127.0.0.1:55441/restore_tester_1_app';
if (!['127.0.0.1', 'localhost'].includes(new URL(REHEARSAL).hostname)) throw Error('REHEARSAL_DATABASE_MUST_BE_LOCAL');
const req = createRequire(import.meta.url), pg = req('pg'), ts = createRequire(SRC + '/package.json')('typescript');
const { secretFile } = await import('../postgres.mjs');
const G = await import('./guard.mjs');
const c = JSON.parse(readFileSync(process.argv[2], 'utf8')), target = G.verifyTester1Config(c), ROLE = target.role; // before any connection
const paths = G.receiptPaths(OUT, 'runtime-privileges-minimal');
if (mode === '--apply') G.assertReceiptDestination(paths); // before any connection or grant
if (mode === '--recover' && !existsSync(paths.pending)) throw Error('PENDING_RECORD_REQUIRED');
const sha = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const connect = async url => { const d = new pg.Client({ connectionString: url, connectionTimeoutMillis: 60000 }); await d.connect(); return d; };
export const PLAN = [
  ['TABLE', 'web_auth_attempts', 'SELECT'], ['TABLE', 'web_auth_attempts', 'INSERT'], ['TABLE', 'web_auth_attempts', 'UPDATE'], ['TABLE', 'web_auth_attempts', 'DELETE'],
  ['TABLE', 'web_password_credentials', 'SELECT'], ['TABLE', 'engineering_work_model_budget', 'INSERT'], ['TABLE', 'engineering_route_runs', 'INSERT'], ['TABLE', 'engineering_native_runtime', 'UPDATE'],
  ['TABLE', 'missioncontrol_control_attempts', 'UPDATE']]; // control/revocation audit: recordControlAttempt upsert
// Exact statement literals from the deployed source (9fd0a6fe), located by file and line.
function literalAt(file, line) {
  const text = readFileSync(`${SRC}/${file}`, 'utf8'), sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true); let found = null;
  const visit = n => { if (!found && (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) && sf.getLineAndCharacterOfPosition(n.getStart()).line + 1 === line) found = n.text; ts.forEachChild(n, visit); };
  visit(sf); if (!found) throw Error('STATEMENT_NOT_FOUND ' + file + ':' + line); return found;
}
const S = (route, file, line, needs, inPlan = true) => ({ route, at: `${file}:${line}`, sql: literalAt(file, line), needs, inPlan });
const statements = [
  S('login', 'lib/password-store.ts', 88, 'web_auth_attempts DELETE+SELECT (consumeInstallationAttempt)'),
  S('login', 'lib/password-store.ts', 73, 'web_auth_attempts INSERT+UPDATE+SELECT (consumeAuthAttempt)'),
  S('login', 'lib/password-store.ts', 26, 'web_password_credentials SELECT (credentialFor)'),
  S('session', 'lib/password-store.ts', 47, 'web_password_credentials SELECT (credentialVersion, every authenticated route incl. preview)'),
  S('signedWork', 'lib/qualification/owner-local-confirmation.ts', 132, 'engineering_work_model_budget INSERT (ensureRequestStageWorks via hosted-confirmation)'),
  S('signedWork', 'lib/engineering/route-admission.ts', 152, 'engineering_route_runs INSERT + engineering_native_runtime UPDATE (the writer CTE is planned even when $29 is NULL; existing routing_decisions UPDATE, route_transitions INSERT)'),
  S('signedWork', 'lib/engineering/routing-store.ts', 182, 'routing proposal (existing privileges only)'),
  S('excluded', 'lib/password-store.ts', 36, 'bootstrapCredential INSERT: not reached (credential row exists)', false),
  S('excluded', 'lib/password-store.ts', 58, 'replacePassword UPDATE: password change/reset, not normal login', false),
  S('control', 'lib/missioncontrol/permit-store.ts', 166, 'missioncontrol_control_attempts UPDATE (recordControlAttempt ON CONFLICT DO UPDATE; revocation/fence delivery audit)'),
  S('control', 'lib/missioncontrol/permit-store.ts', 175, 'missioncontrol_control_acknowledgments INSERT (retainControlAcknowledgment; existing privileges)'),
  S('control', 'lib/missioncontrol/permit-store.ts', 194, 'missioncontrol_permit_controls INSERT (fence; existing privileges)'),
  S('control', 'lib/missioncontrol/permit-store.ts', 130, 'controlCandidates (existing privileges)'),
  S('excluded', 'lib/engineering/direct-development.ts', 184, 'native direct-development route (Mac-local), not the hosted factory route', false),
];
const params = sql => Math.max(0, ...[...sql.matchAll(/\$(\d+)/g)].map(x => Number(x[1])));
async function probe(db, s) { // EXPLAIN checks table/function privileges at executor start without executing anything.
  await db.query('SAVEPOINT probe');
  try { await db.query('EXPLAIN ' + s.sql, Array(params(s.sql)).fill(null)); await db.query('RELEASE SAVEPOINT probe'); return 'ALLOWED'; }
  catch (e) { await db.query('ROLLBACK TO SAVEPOINT probe'); return e.code === '42501' ? 'DENIED ' + e.message.replace(/ for (table|function) /, ':') : 'ERROR ' + e.code + ' ' + e.message.slice(0, 80); }
}
const PRIVS = `SELECT 'TABLE'::text kind, cl.relname::text name, pr::text priv FROM pg_class cl JOIN pg_namespace n ON n.oid=cl.relnamespace CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) pr
  WHERE n.nspname='public' AND cl.relkind IN ('r','p','v') AND has_table_privilege($1, cl.oid, pr)
 UNION ALL SELECT 'SEQUENCE', cl.relname, pr FROM pg_class cl JOIN pg_namespace n ON n.oid=cl.relnamespace CROSS JOIN unnest(ARRAY['USAGE','SELECT','UPDATE']) pr
  WHERE n.nspname='public' AND cl.relkind='S' AND CASE WHEN cl.relkind='S' THEN has_sequence_privilege($1, cl.oid, pr) ELSE false END
 UNION ALL SELECT 'FUNCTION', p.oid::regprocedure::text, 'EXECUTE' FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public' AND has_function_privilege($1, p.oid, 'EXECUTE')`;
const key = r => `${r.kind}|${r.name}|${r.priv}`;
const live = await connect(G.verifyTester1Url(await secretFile(c.database.urlFile), target)); // identity checked before connecting
await live.query('BEGIN READ ONLY');
const liveSet = (await live.query(PRIVS, [ROLE])).rows.map(key).sort();
const liveMember = (await live.query("SELECT string_agg(b.rolname, ',' ORDER BY b.rolname) m FROM pg_auth_members am JOIN pg_roles b ON b.oid=am.roleid JOIN pg_roles u ON u.oid=am.member WHERE u.rolname=$1", [ROLE])).rows[0].m;
await live.query('ROLLBACK');
const receipt = { at: new Date().toISOString(), mode, role: ROLE, liveBefore: { grants: liveSet.length, digest: sha(liveSet), memberOf: liveMember }, plan: PLAN.map(p => p.join(':')), planDigest: sha(PLAN) };
if (mode === '--rehearse') {
  const R = await connect(REHEARSAL);
  const q = s => '"' + s.replaceAll('"', '""') + '"';
  await R.query('BEGIN');
  try {
    if (!(await R.query('SELECT 1 FROM pg_roles WHERE rolname=$1', [ROLE])).rows.length)
      await R.query(`CREATE ROLE ${q(ROLE)} NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`);
    for (const g of (liveMember ?? '').split(',').filter(Boolean)) await R.query(`GRANT ${q(g)} TO ${q(ROLE)}`);
    // Restore used --no-privileges: reset PUBLIC function EXECUTE, then recreate the live role's exact public-schema grants.
    await R.query('REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC'); await R.query(`GRANT USAGE ON SCHEMA public TO ${q(ROLE)}`);
    for (const k of liveSet) { const [kind, name, priv] = k.split('|');
      const sql = kind === 'FUNCTION' ? `GRANT EXECUTE ON FUNCTION ${name.startsWith('public.') ? name : 'public.' + name} TO ${q(ROLE)}` : `GRANT ${priv} ON ${kind === 'SEQUENCE' ? 'SEQUENCE ' : 'TABLE '}public.${q(name)} TO ${q(ROLE)}`;
      try { await R.query(sql); } catch (e) { throw Error('MIRROR_GRANT_FAILED ' + JSON.stringify(k) + ' :: ' + e.message); } }
    const mirror = (await R.query(PRIVS, [ROLE])).rows.map(key).sort();
    receipt.restoreMirror = { grants: mirror.length, digest: sha(mirror), equalsLive: sha(mirror) === sha(liveSet), onlyInRestore: mirror.filter(k => !liveSet.includes(k)).slice(0, 10), onlyInLive: liveSet.filter(k => !mirror.includes(k)).slice(0, 10) };
    const run = async () => { await R.query(`SET LOCAL ROLE ${q(ROLE)}`); const out = {}; for (const s of statements) out[s.at] = await probe(R, s); await R.query('RESET ROLE'); return out; };
    await R.query('SAVEPOINT s'); receipt.before = await run(); await R.query('ROLLBACK TO SAVEPOINT s');
    for (const [kind, name, priv] of PLAN) await R.query(`GRANT ${priv} ON TABLE public.${q(name)} TO ${q(ROLE)}`);
    await R.query('SAVEPOINT t'); receipt.after = await run(); await R.query('ROLLBACK TO SAVEPOINT t');
    const afterSet = (await R.query(PRIVS, [ROLE])).rows.map(key).sort();
    receipt.restoreAfter = { grants: afterSet.length, added: afterSet.filter(k => !mirror.includes(k)), removed: mirror.filter(k => !afterSet.includes(k)) };
    receipt.statements = statements.map(s => ({ route: s.route, at: s.at, needs: s.needs, inPlan: s.inPlan, before: receipt.before[s.at], after: receipt.after[s.at] }));
  } finally { await R.query('ROLLBACK'); await R.end(); } // the rehearsal leaves the restore unchanged
  delete receipt.before; delete receipt.after;
  writeFileSync(`${OUT}/runtime-privileges-minimal-rehearsal.json`, JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600 });
} else if (mode === '--apply') {
  const q = s => '"' + s.replaceAll('"', '""') + '"', planKeys = PLAN.map(([k, n, p]) => `${k}|${n}|${p}`);
  const expected = [...new Set([...liveSet, ...planKeys])].sort();
  G.writePending(paths, { ...receipt, before: { entries: liveSet.length, digest: sha(liveSet) }, expectedAfter: { entries: expected.length, digest: sha(expected) } });
  let commitSent = false;
  try {
    await live.query('BEGIN');
    for (const [, name, priv] of PLAN) await live.query(`GRANT ${priv} ON TABLE public.${q(name)} TO ${q(ROLE)}`);
    const after = (await live.query(PRIVS, [ROLE])).rows.map(key).sort(), added = after.filter(k => !liveSet.includes(k));
    if (sha(after) !== sha(expected) || sha(added) !== sha([...planKeys].sort())) throw Error('GRANT_READBACK_MISMATCH');
    commitSent = true; await live.query('COMMIT'); receipt.liveAfter = { grants: after.length, digest: sha(after), added };
  } catch (e) {
    if (commitSent) throw Error('COMMIT_OUTCOME_UNKNOWN: run --recover (read-only) :: ' + e.message);
    await live.query('ROLLBACK').catch(() => {}); G.abortPending(paths, e); throw e;
  }
  try { G.finalizeReceipt(paths, { ...G.readPending(paths), ...receipt, state: 'APPLIED' }); }
  catch (e) { throw Error('COMMITTED_RECEIPT_PENDING: grants are committed; run --recover (read-only) :: ' + e.message); }
} else if (mode === '--recover') {
  receipt.recovery = G.settleRecovery(paths, G.readPending(paths), { grants: liveSet.length, digest: sha(liveSet) });
} else throw Error('usage: <provisioning.json> --rehearse|--apply|--recover');
await live.end();
console.log(JSON.stringify(receipt, null, 1));
