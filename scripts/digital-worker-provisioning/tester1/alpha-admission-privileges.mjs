// Tester 1 runtime-role privileges for the LEGACY external-alpha CHAT admission (MyEveBot #128).
// Run from the reviewed operator checkout (scripts/digital-worker-provisioning/postgres.mjs) as:
//   MYEVE_RECEIPT_DIR=<private 0700 dir> node <this> <provisioning.json> --rehearse | --apply A | --recover
// MYEVE_REHEARSAL_DATABASE (localhost only) defaults to the isolated restore. No secret is read from or written to this file.
//   --rehearse   isolated restore only, ONE transaction, always ROLLBACK. Mirrors the live role's EFFECTIVE external_alpha_*
//                table/column/function rights (catalog read on live inside READ ONLY), then EXECUTES the real functions as
//                the mirror: denied before, allowed after each tier.
//   --apply A    live, once, after review PASS: one transaction; readback must equal the preflight rights plus exactly tier A
//                (minus only column grants a new table grant subsumes). A 0600 pending record (preflight fingerprint + approved
//                grant set + expected fingerprint) is written before any grant; the receipt replaces it after COMMIT.
//                Tier B (ordinary chat) is outside the authorized two-build scope and cannot be applied by this script.
//   --recover    read-only: APPLIED -> receipt, NOT_APPLIED -> aborted record, anything else -> RECOVERY_DRIFT. Never grants or retries.
// The target is pinned to Tester 1 (tester1/guard.mjs) and checked before any database connection.
// Tier A  = journey Plan/Confirm + chat-usage: ingress.ts authorizeHostedTesterTurn -> allowance.ts admit/assertActive (local
//           external_alpha_admit + chat-only allowance trigger), usage.ts readAlphaChatUsage.
// Tier B  = ordinary chat on the legacy Sofie model (turn-route.ts ownerMessageRoute CHAT -> model.ts): model_reserve/transition/finish.
// Never: ownership, CREATE, TRUNCATE/REFERENCES/TRIGGER, role attributes, other schemas/databases, REVOKE on live.
import { existsSync, readFileSync, writeFileSync } from 'node:fs'; import { createHash, randomUUID } from 'node:crypto'; import { createRequire } from 'node:module';
const need = k => { const v = process.env[k]; if (!v) throw Error('ENV_REQUIRED ' + k); return v; };
const W = process.cwd(), OUT = need('MYEVE_RECEIPT_DIR'), [, , configPath, mode, tiers] = process.argv;
const REHEARSAL = process.env.MYEVE_REHEARSAL_DATABASE ?? 'postgres://postgres@127.0.0.1:55441/restore_tester_1_app';
if (!['127.0.0.1', 'localhost'].includes(new URL(REHEARSAL).hostname)) throw Error('REHEARSAL_DATABASE_MUST_BE_LOCAL');
const pg = createRequire(import.meta.url)('pg');
const { secretFile } = await import('../postgres.mjs');
const G = await import('./guard.mjs');
const c = JSON.parse(readFileSync(configPath, 'utf8')), target = G.verifyTester1Config(c), ROLE = target.role, MIRROR = 'rehearsal_runtime_mirror_79'; // before any connection
const paths = G.receiptPaths(OUT, 'alpha-admission-privileges');
if (mode === '--apply') { if (tiers !== 'A') throw Error('TIER_B_REQUIRES_SEPARATE_APPROVAL: only --apply A is in scope'); G.assertReceiptDestination(paths); }
if (mode === '--recover' && !existsSync(paths.pending)) throw Error('PENDING_RECORD_REQUIRED');
export const TIER_A = [['external_alpha_chat_only', 'SELECT'], ['external_alpha_allowance', 'INSERT']];
export const TIER_B = [['external_alpha_allowance', 'UPDATE'], ['external_alpha_operation', 'INSERT'], ['external_alpha_operation', 'UPDATE']];
const sha = x => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const q = s => '"' + s.replaceAll('"', '""') + '"';
const connect = async url => { const d = new pg.Client({ connectionString: url, connectionTimeoutMillis: 60000 }); await d.connect(); return d; };
const key = e => [e.k, e.n, e.p, e.col ?? ''].join('|');
async function effective(d, who) { // effective table/column/function rights of `who` on public external_alpha_* objects (text, never `name`)
  return (await d.query(`
   SELECT 'TABLE'::text k, cl.relname::text n, pr::text p, NULL::text col FROM pg_class cl JOIN pg_namespace ns ON ns.oid=cl.relnamespace CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) pr
    WHERE ns.nspname='public' AND cl.relkind='r' AND cl.relname LIKE 'external\\_alpha\\_%' AND has_table_privilege($1,cl.oid,pr)
   UNION ALL SELECT 'COLUMN', cl.relname::text, pr::text, a.attname::text FROM pg_class cl JOIN pg_namespace ns ON ns.oid=cl.relnamespace JOIN pg_attribute a ON a.attrelid=cl.oid AND a.attnum>0 AND NOT a.attisdropped
    CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE']) pr WHERE ns.nspname='public' AND cl.relkind='r' AND cl.relname LIKE 'external\\_alpha\\_%'
    AND NOT has_table_privilege($1,cl.oid,pr) AND has_column_privilege($1,cl.oid,a.attnum,pr)
   UNION ALL SELECT 'FUNCTION', p.oid::regprocedure::text, 'EXECUTE', NULL FROM pg_proc p JOIN pg_namespace ns ON ns.oid=p.pronamespace
    WHERE ns.nspname='public' AND p.proname LIKE 'external\\_alpha\\_%' AND has_function_privilege($1,p.oid,'EXECUTE') ORDER BY 1,2,3,4`, [who])).rows;
}
const ownerUrl = G.verifyTester1Url(await secretFile(c.database.urlFile), target); // identity checked before connecting
const live = await connect(ownerUrl);
await live.query('BEGIN READ ONLY'); const liveSet = await effective(live, ROLE); await live.query('ROLLBACK');
const receipt = { at: new Date().toISOString(), mode: [mode, tiers].filter(Boolean).join(' '), role: ROLE, live: { entries: liveSet.length, digest: sha(liveSet) }, tierA: TIER_A, tierB: TIER_B, planDigest: sha({ TIER_A, TIER_B }) };
if (mode === '--rehearse') {
  await live.end();
  const R = await connect(REHEARSAL), probes = {};
  try {
    await R.query('BEGIN');
    await R.query(`CREATE ROLE ${q(MIRROR)} NOLOGIN`);
    for (const e of liveSet) {
      const s = e.k === 'TABLE' ? `GRANT ${e.p} ON TABLE public.${q(e.n)} TO ${q(MIRROR)}` : e.k === 'COLUMN' ? `GRANT ${e.p} (${q(e.col)}) ON TABLE public.${q(e.n)} TO ${q(MIRROR)}`
        : `GRANT EXECUTE ON FUNCTION public.${e.n} TO ${q(MIRROR)}`;
      try { await R.query(s); } catch (x) { throw Error('MIRROR_GRANT_FAILED ' + key(e) + ' :: ' + x.message); }
    }
    // The restore keeps PUBLIC EXECUTE on functions live revokes from PUBLIC; match live inside this rolled-back transaction.
    for (const e of await effective(R, MIRROR)) if (e.k === 'FUNCTION' && !liveSet.some(l => l.k === 'FUNCTION' && l.n === e.n)) await R.query(`REVOKE EXECUTE ON FUNCTION public.${e.n} FROM PUBLIC`);
    const mirrorSet = await effective(R, MIRROR), lk = new Set(liveSet.map(key)), mk = new Set(mirrorSet.map(key));
    receipt.mirror = { entries: mirrorSet.length, digest: sha(mirrorSet), equalsLive: sha(mirrorSet) === sha(liveSet), onlyLive: [...lk].filter(k => !mk.has(k)), onlyMirror: [...mk].filter(k => !lk.has(k)) };
    if (!receipt.mirror.equalsLive) throw Error('MIRROR_NOT_EQUAL_LIVE');
    const [pol] = (await R.query('SELECT owner_id, policy_sha256 FROM external_alpha_policy')).rows;
    // Fixture-only, inside this rolled-back transaction: the existing 0111 app-DB window, so admission reaches its privilege checks.
    await R.query(`SELECT external_alpha_approve_access_extension(jsonb_build_object('approvalId',$1::text,'ownerId',$2::text,'policySha256',$3::text,
      'extendedUntil',clock_timestamp()+interval '168 hours','approvedBy','rehearsal','reason','rehearsal only; rolled back'))`, [randomUUID(), pol.owner_id, pol.policy_sha256]);
    const base = { ownerId: pol.owner_id, policySha256: pol.policy_sha256 };
    const probe = async (name, fn) => {
      await R.query('SAVEPOINT p'); await R.query(`SET LOCAL ROLE ${q(MIRROR)}`);
      try { const v = await fn(); await R.query('RESET ROLE'); await R.query('RELEASE SAVEPOINT p'); probes[name] = 'ALLOWED'; return v; }
      catch (e) { await R.query('ROLLBACK TO SAVEPOINT p'); probes[name] = 'DENIED: ' + String(e.message).slice(0, 160); return null; }
    };
    const admit = () => R.query('SELECT external_alpha_admit($1::jsonb) r', [JSON.stringify({ ...base, id: randomUUID(), kind: 'CHAT', bindingId: 'rehearsal:' + randomUUID(), requestSha256: 'f'.repeat(64) })]).then(r => r.rows[0].r);
    const usage = () => R.query(`SELECT p.activated_at FROM external_alpha_policy p JOIN external_alpha_chat_only n ON n.owner_id=p.owner_id AND n.policy_sha256=p.policy_sha256 WHERE p.singleton`).then(r => r.rowCount);
    await probe('A.before.admit', admit); await probe('A.before.usage', usage);
    for (const [t, p] of TIER_A) await R.query(`GRANT ${p} ON TABLE public.${q(t)} TO ${q(MIRROR)}`);
    const allowance = await probe('A.after.admit', admit);
    await probe('A.after.usage', usage);
    await probe('A.after.assertActive', () => R.query(`SELECT a.id FROM external_alpha_allowance a JOIN external_alpha_policy p ON p.owner_id=a.owner_id WHERE a.id=$1 AND a.state='OPEN'
      AND clock_timestamp()<external_alpha_access_until(p.activated_at,p.extended_until)`, [allowance?.id]).then(r => { if (r.rowCount !== 1) throw Error('NOT_ACTIVE'); }));
    const reserve = () => R.query('SELECT external_alpha_model_reserve($1::jsonb) r', [JSON.stringify({ ...base, id: randomUUID(), allowanceId: allowance?.id, stepKey: 'rehearsal:0', requestSha256: 'e'.repeat(64), microusd: 10000 })]).then(r => r.rows[0].r);
    await probe('B.before.model_reserve', reserve);
    for (const [t, p] of TIER_B) await R.query(`GRANT ${p} ON TABLE public.${q(t)} TO ${q(MIRROR)}`);
    const op = await probe('B.after.model_reserve', reserve);
    await probe('B.after.model_transition', () => R.query('SELECT external_alpha_model_transition($1::jsonb) r', [JSON.stringify({ ...base, allowanceId: allowance?.id, operationId: op?.id, requestSha256: op?.request_sha256, state: 'DISPATCHED' })]));
    await probe('B.after.model_finish', () => R.query('SELECT external_alpha_model_finish($1::jsonb) r', [JSON.stringify({ ...base, allowanceId: allowance?.id, operationId: op?.id, requestSha256: op?.request_sha256, state: 'SETTLED', microusd: 5000, result: {} })]));
    receipt.probes = probes;
  } finally { await R.query('ROLLBACK').catch(() => {}); receipt.rolledBack = (await R.query('SELECT count(*)::int n FROM pg_roles WHERE rolname=$1', [MIRROR])).rows[0].n === 0; await R.end(); }
  writeFileSync(`${OUT}/alpha-admission-privileges-rehearsal.json`, JSON.stringify(receipt, null, 1) + '\n', { mode: 0o600 });
} else if (mode === '--apply' && tiers === 'A') {
  const plan = TIER_A, liveKeys = liveSet.map(key);
  const expected = [...new Set([...liveKeys.filter(k => { const [kind, t, p] = k.split('|'); return !(kind === 'COLUMN' && plan.some(([pt, pp]) => pt === t && pp === p)); }),
    ...plan.map(([t, p]) => `TABLE|${t}|${p}|`)])].sort();
  G.writePending(paths, { ...receipt, plan, before: { entries: liveKeys.length, digest: sha([...liveKeys].sort()) }, expectedAfter: { entries: expected.length, digest: sha(expected) } });
  let commitSent = false;
  try {
    await live.query('BEGIN');
    for (const [t, p] of plan) await live.query(`GRANT ${p} ON TABLE public.${q(t)} TO ${q(ROLE)}`);
    const after = (await effective(live, ROLE)).map(key).sort();
    if (sha(after) !== sha(expected)) throw Error('GRANT_READBACK_MISMATCH');
    commitSent = true; await live.query('COMMIT'); receipt.liveAfter = { entries: after.length, digest: sha(after), added: after.filter(k => !liveKeys.includes(k)) };
  } catch (e) {
    if (commitSent) throw Error('COMMIT_OUTCOME_UNKNOWN: run --recover (read-only) :: ' + e.message);
    await live.query('ROLLBACK').catch(() => {}); G.abortPending(paths, e); throw e;
  }
  try { G.finalizeReceipt(paths, { ...G.readPending(paths), ...receipt, state: 'APPLIED' }); }
  catch (e) { throw Error('COMMITTED_RECEIPT_PENDING: grants are committed; run --recover (read-only) :: ' + e.message); }
  await live.end();
} else if (mode === '--recover') {
  const current = [...liveSet.map(key)].sort();
  receipt.recovery = G.settleRecovery(paths, G.readPending(paths), { entries: current.length, digest: sha(current) });
  await live.end();
} else { await live.end(); throw Error('usage: <provisioning.json> --rehearse | --apply A | --recover'); }
console.log(JSON.stringify(receipt, null, 1));
