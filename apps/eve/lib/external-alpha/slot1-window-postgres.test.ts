import { afterEach, describe, expect, it } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { digest } from "../engineering/contract.ts";
import { ExternalAlphaAllowance } from "./allowance.ts";
import { SharedAlphaAccounting } from "./shared-accounting.ts";
import { readAlphaChatUsage } from "./usage.ts";
import { connection, Env } from "./work-test-fixture.ts";

// Candidate pin (MyEveBot #128 7461208790 / 7461299516). Earlier shared-accounting*.sql files stay byte-identical.
export const SLOT1_WINDOW_SHA256 = "b7d021830a774c968e55b795f644cc03634a7878a78c0bf927950f5bde457d9e";
// r2: r1 (live since 2026-12-06 19:32Z, prosrc 0201767…) recorded the observation only on non-status calls.
const SLOT1_CALL_PROSRC_SHA256 = "1a206265d805aeed9d8de8775c85a2639f606cf9ccfa03d67a90327ba1636da8";
const CHAT_ONLY_CALL_PROSRC_SHA256 = "81dd1b5bd5b052e172f3d42297431291dfa509836020128e797dbc8539b890e5";
const WEEK = 604800;
const base = ["shared-accounting.sql", "shared-accounting-recovery.sql", "shared-accounting-zero-gap.sql", "shared-accounting-chat-only.sql"];
const sql = (file: string) => readFile(new URL(file, import.meta.url), "utf8");
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const REASON = "Tester 1-only qualification window (MyEveBot #128)";
const pg = createRequire(import.meta.url)("pg");
type Db = { query: (q: string, p?: unknown[]) => Promise<any[]> };

describe("pinned slot-1 window candidate", () => {
  it("pins the candidate and leaves every earlier shared-accounting file unchanged", async () => {
    expect(sha(await sql("shared-accounting-slot1-window.sql"))).toBe(SLOT1_WINDOW_SHA256);
    expect(sha(await sql("shared-accounting-chat-only.sql"))).toBe("c1ee56e72f20fae8e277a2bcada1644583dd3de0e9c69114f5d2b20eaca3cb14");
    expect(sha(await sql("shared-accounting-access-extension.sql"))).toBe("e41013ed05f6ab1b1e9b0b30200a10cdd6631088bfe400e04890be505ba86380");
  });
  it("changes only the four expiry expressions and adds the two slot-1 observation lines to the chat-only entry point", async () => {
    const chatOnly = (await sql("shared-accounting-chat-only.sql")).split("\n").slice(8, 146);
    const text = await sql("shared-accounting-slot1-window.sql");
    const start = text.indexOf("CREATE OR REPLACE FUNCTION external_alpha_cohort_call(");
    const body = text.slice(start, text.indexOf("\nREVOKE ALL ON external_alpha_cohort_slot_login_seen")).split("\n");
    const observation = body.filter(l => l.includes("INSERT INTO external_alpha_cohort_slot_login_seen"));
    expect(observation).toEqual([
      "  IF m.slot='1' THEN INSERT INTO external_alpha_cohort_slot_login_seen(cohort_id,slot,login_role,first_seen_at) VALUES(m.cohort_id,m.slot,session_user,clock_timestamp()) ON CONFLICT DO NOTHING; END IF; -- only write: append-only login observation",
      " IF m.slot='1' THEN INSERT INTO external_alpha_cohort_slot_login_seen(cohort_id,slot,login_role,first_seen_at) VALUES(m.cohort_id,m.slot,session_user,n) ON CONFLICT DO NOTHING; END IF;"]);
    expect(body[body.indexOf(observation[0]) - 1]).toBe(" IF p->>'mode'='status' THEN");
    expect(body[body.indexOf(observation[1]) - 1]).toBe(" mode=p->>'mode'; n=clock_timestamp();");
    const rest = body.filter(l => !observation.includes(l));
    expect(rest.length).toBe(chatOnly.length);
    expect(chatOnly.filter((l, i) => rest[i] !== l).map(l => l.includes("interval '120 hours'"))).toEqual([true, true, true, true]);
  });
});

describe.skipIf(!connection)("one Tester 1 window on the shared ledger (slot 1 only, one approval, <=168h, bound login)", () => {
  const cleanups: Array<() => Promise<unknown>> = [];
  afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c().catch(() => {}); }, 120000);
  async function fixtureChange(p: any, text: string) {
    const c = await p.connect();
    try { await c.query("BEGIN"); await c.query("SET LOCAL session_replication_role=replica"); await c.query(text); await c.query("COMMIT"); }
    catch (error) { await c.query("ROLLBACK"); throw error; } finally { c.release(); }
  }
  async function make() {
    const admin = new pg.Pool({ connectionString: connection }); admin.on("error", () => {});
    const tag = randomUUID().replaceAll("-", "").slice(0, 12), pw = randomUUID().replaceAll("-", "");
    const names = { owner: `s1w_owner_${tag}`, slot1: `s1w_slot1_${tag}`, slot2: `s1w_slot2_${tag}`, loose: `s1w_loose_${tag}`, member: `s1w_member_${tag}`, colonly: `s1w_colonly_${tag}`, elevated: `s1w_elevated_${tag}` };
    const dbName = `ea_s1w_${tag}`, pools: any[] = [];
    cleanups.push(async () => {
      for (const p of pools) await p.end().catch(() => {});
      await admin.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      for (const n of Object.values(names)) await admin.query(`DROP ROLE IF EXISTS ${n}`);
      await admin.end();
    });
    for (const n of [names.owner, names.slot1, names.slot2, names.loose, names.member, names.colonly]) await admin.query(`CREATE ROLE ${n} LOGIN PASSWORD '${pw}'`);
    await admin.query(`CREATE ROLE ${names.elevated} NOLOGIN CREATEDB`);
    await admin.query(`GRANT ${names.elevated} TO ${names.member}`);
    await admin.query(`CREATE DATABASE ${dbName} OWNER ${names.owner}`);
    const url = (user?: string) => { const u = new URL(connection!); if (user) { u.username = user; u.password = pw; } u.pathname = "/" + dbName; return u.href; };
    const pool = (user?: string) => { const p = new pg.Pool({ connectionString: url(user), max: 4 }); p.on("error", () => {}); pools.push(p); return p; };
    const asDb = (p: any): Db => ({ query: async (q, v) => (await p.query(q, v)).rows });
    const owner = pool(names.owner), su = pool();
    for (const file of base) await owner.query(await sql(file));
    await owner.query(`GRANT EXECUTE ON FUNCTION external_alpha_cohort_call(jsonb) TO ${names.slot1},${names.slot2},${names.loose},${names.member},${names.colonly}`);
    await owner.query(`GRANT SELECT ON external_alpha_cohort_admission TO ${names.loose}`);
    await owner.query(`GRANT SELECT (id) ON external_alpha_cohort_admission TO ${names.colonly}`); // column-only right
    const cohortId = randomUUID();
    const a = await Env.create(true, { cohortId }); cleanups.push(() => a.close());
    const b = await Env.create(true, { cohortId, slot: "2", repository: a.policy.repository.slice(0, -1) + "2" }); cleanups.push(() => b.close());
    await owner.query("INSERT INTO external_alpha_cohort(id) VALUES($1)", [cohortId]);
    const token = { "1": "1".repeat(64), "2": "2".repeat(64) } as const;
    // Slot 2 is ALREADY enrolled before the candidate exists (the live ledger may have a slot-2 member).
    for (const e of [a, b]) {
      await owner.query("INSERT INTO external_alpha_cohort_member(cohort_id,slot,owner_id,policy_sha256,credential_sha256) VALUES($1,$2,$3,$4,encode(sha256(convert_to($5,'UTF8')),'hex'))",
        [cohortId, e.policy.slot, e.owner, digest(e.policy), token[e.policy.slot as "1" | "2"]]);
      await e.pool.query("INSERT INTO external_alpha_chat_only(owner_id,policy_sha256) VALUES($1,$2)", [e.owner, digest(e.policy)]);
    }
    await owner.query("UPDATE external_alpha_cohort SET activated_at=clock_timestamp()");
    const ledger = { owner: asDb(owner), slot1: asDb(pool(names.slot1)), slot2: asDb(pool(names.slot2)), loose: asDb(pool(names.loose)), member: asDb(pool(names.member)), colonly: asDb(pool(names.colonly)) };
    a.db.externalAlphaAccounting = new SharedAlphaAccounting(ledger.slot1, token["1"]);
    b.db.externalAlphaAccounting = new SharedAlphaAccounting(ledger.slot2, token["2"]);
    const budget = (e: Env) => new ExternalAlphaAllowance(e.db, e.policy);
    const chat = (e: Env, id: string = randomUUID()) => budget(e).admit({ kind: "CHAT", bindingId: id, requestSha256: digest(id) });
    const turn = async (e: Env) => {
      const allowance = await chat(e), step = `turn-${randomUUID()}:0`;
      const op = await budget(e).reserve({ allowanceId: allowance.id, stepKey: step, requestSha256: digest(step), microusd: 10000 });
      await budget(e).claimDispatch(op); await budget(e).settle(op, 5000, { known: true });
      return allowance;
    };
    // Historical usage on both slots while the cohort was active, then both installations expire (Oct 28 situation).
    await turn(a); await chat(b);
    const preIds = (await owner.query("SELECT id FROM external_alpha_cohort_admission")).rows.map((r: any) => r.id);
    for (const e of [a, b]) await fixtureChange(e.pool, "UPDATE external_alpha_policy SET created_at=clock_timestamp()-interval '50 days',activated_at=clock_timestamp()-interval '44 days'");
    await fixtureChange(su, "UPDATE external_alpha_cohort SET activated_at=clock_timestamp()-interval '44 days'");
    const history = async () => (await owner.query(`SELECT encode(sha256(convert_to(string_agg(x,'|' ORDER BY x),'UTF8')),'hex') AS d FROM (
      SELECT 'c'||to_jsonb(c)::text x FROM external_alpha_cohort c UNION ALL SELECT 'm'||to_jsonb(m)::text FROM external_alpha_cohort_member m
      UNION ALL SELECT 'a'||to_jsonb(a)::text FROM external_alpha_cohort_admission a WHERE a.id=ANY($1::uuid[])
      UNION ALL SELECT 'd'||to_jsonb(d)::text FROM external_alpha_cohort_dispatch d WHERE d.admission_id=ANY($1::uuid[])) q`, [preIds])).rows[0].d as string;
    const apply = async () => owner.query(await sql("shared-accounting-slot1-window.sql"));
    const open = async (over: Record<string, unknown> = {}) => (await owner.query("SELECT external_alpha_cohort_open_slot_window($1::jsonb) AS r", [JSON.stringify({
      approvalId: randomUUID(), cohortId, slot: "1", ownerId: a.owner, loginRole: names.slot1, durationSeconds: WEEK, approvedBy: "jay", reason: REASON, ...over })])).rows[0].r;
    const revoke = async (approvalId: string, over: Record<string, unknown> = {}) => (await owner.query("SELECT external_alpha_cohort_revoke_slot_window($1::jsonb) AS r",
      [JSON.stringify({ approvalId, revokedBy: "jay", reason: "Tester 1 window ended early by the owner", ...over })])).rows[0].r;
    // Existing Tester 1 app-DB extension (migration 0111), run by that database's owner, never the runtime role.
    const localOpen = async (e: Env) => (await e.pool.query(`SELECT external_alpha_approve_access_extension(jsonb_build_object('approvalId',$1::text,'ownerId',$2::text,
      'policySha256',$3::text,'extendedUntil',clock_timestamp()+interval '168 hours','approvedBy','jay','reason',$4::text)) AS r`, [randomUUID(), e.owner, digest(e.policy), REASON])).rows[0].r;
    // The existing scheduled path (operations-monitor -> runExternalAlphaReconciliation -> reconcile -> settle).
    const reconcile = (e: Env, via: Db, credential: string) => new SharedAlphaAccounting(via, credential).reconcile(e.db, e.policy);
    const seen = async () => (await owner.query("SELECT slot,login_role FROM external_alpha_cohort_slot_login_seen ORDER BY 1,2")).rows;
    const centralCount = async () => Number((await owner.query("SELECT count(*) AS n FROM external_alpha_cohort_admission")).rows[0].n);
    const windows = async () => Number((await owner.query("SELECT count(*) AS n FROM external_alpha_cohort_slot_window")).rows[0].n);
    const callSha = async () => (await owner.query("SELECT encode(sha256(convert_to(prosrc,'UTF8')),'hex') AS s FROM pg_proc WHERE oid='public.external_alpha_cohort_call(jsonb)'::regprocedure")).rows[0].s;
    const violations = async (login: string) => (await owner.query("SELECT external_alpha_cohort_slot_login_violations($1) AS v", [login])).rows[0].v as string[];
    return { owner, ledger, names, cohortId, token, a, b, chat, turn, history, apply, open, revoke, localOpen, reconcile, seen, centralCount, windows, callSha, violations };
  }

  it("is inert after apply: history, guard and fences unchanged; status records only the slot-1 login; exact re-apply is a no-op", async () => {
    const s = await make();
    const h0 = await s.history(), n0 = await s.centralCount();
    await expect(s.chat(s.a)).rejects.toThrow("SHARED_FENCED");
    await s.apply();
    expect(await s.callSha()).toBe(SLOT1_CALL_PROSRC_SHA256);
    expect(await s.history()).toBe(h0);
    await expect(s.chat(s.a)).rejects.toThrow("SHARED_FENCED");
    await expect(s.chat(s.b)).rejects.toThrow("SHARED_FENCED");
    expect((await readAlphaChatUsage(s.b.db, s.b.policy)).state).toBe("expired");
    expect(await s.seen()).toEqual([]); // Tester 2's status records nothing
    expect((await readAlphaChatUsage(s.a.db, s.a.policy)).state).toBe("expired");
    expect((await readAlphaChatUsage(s.a.db, s.a.policy)).state).toBe("expired");
    expect(await s.seen()).toEqual([{ slot: "1", login_role: s.names.slot1 }]); // once, as the restricted login
    expect(await s.history()).toBe(h0);
    await s.apply();
    expect(await s.callSha()).toBe(SLOT1_CALL_PROSRC_SHA256);
    expect([await s.centralCount(), await s.windows(), await s.history()]).toEqual([n0, 0, h0]);
  }, 120000);

  it("approves only the single restricted slot-1 login that scheduled reconciliation was observed using, with zero charge", async () => {
    const s = await make(); await s.apply();
    await expect(s.open()).rejects.toThrow("LOGIN_NOT_OBSERVED: 0");
    const n0 = await s.centralCount();
    await s.reconcile(s.b, s.ledger.slot2, s.token["2"]); // Tester 2's own path records nothing
    expect(await s.seen()).toEqual([]);
    await s.reconcile(s.a, s.ledger.slot1, s.token["1"]);
    await s.reconcile(s.a, s.ledger.slot1, s.token["1"]);
    expect(await s.seen()).toEqual([{ slot: "1", login_role: s.names.slot1 }]);
    expect(await s.centralCount()).toBe(n0);
    expect(await s.violations(s.names.slot1)).toEqual([]);
    for (const over of [{ loginRole: s.names.slot2 }, { loginRole: s.names.owner }, { slot: "2", ownerId: s.b.owner, loginRole: s.names.slot2 },
      { ownerId: s.b.owner }, { durationSeconds: WEEK + 1 }, { durationSeconds: 0 }, { durationSeconds: 1.5 }, { durationSeconds: null }, { durationSeconds: "604800" }, { durationSeconds: 604800.5 }, { reason: "short" }])
      await expect(s.open(over)).rejects.toThrow(/EXTERNAL_ALPHA_SLOT_WINDOW_|check constraint/);
    await expect(s.owner.query(`INSERT INTO external_alpha_cohort_slot_window(id,cohort_id,slot,owner_id,login_role,activated_at,duration_seconds,opens_at,closes_at,approved_by,reason,approval_txid)
      SELECT $1,$2,'1',$3,$4,now(),604801,now(),clock_timestamp()+interval '1 hour','jay',$5,0`, [randomUUID(), s.cohortId, s.a.owner, s.names.slot1, REASON])).rejects.toThrow(/OUT_OF_BOUNDS|check constraint/);
    expect(await s.windows()).toBe(0);
  }, 120000);

  it("a status-only observation (the hosted usage read on sign-in) is enough to approve and open the single window", async () => {
    const s = await make(); await s.apply();
    await expect(s.open()).rejects.toThrow("LOGIN_NOT_OBSERVED: 0");
    const n0 = await s.centralCount(), h0 = await s.history();
    await readAlphaChatUsage(s.a.db, s.a.policy);
    expect(await s.seen()).toEqual([{ slot: "1", login_role: s.names.slot1 }]);
    expect([await s.centralCount(), await s.history()]).toEqual([n0, h0]);
    await s.localOpen(s.a);
    expect(Number((await s.open()).duration_seconds)).toBe(WEEK);
    await s.chat(s.a);
    expect(await s.centralCount()).toBe(n0 + 1);
    await expect(s.chat(s.b)).rejects.toThrow("SHARED_FENCED");
  }, 120000);

  it("opens slot 1 once, for <=168h, for its bound login only; Tester 2, the owner, WORK and every cap stay fenced", async () => {
    const s = await make(); await s.apply(); await s.reconcile(s.a, s.ledger.slot1, s.token["1"]);
    const h0 = await s.history();
    const local = await s.localOpen(s.a); // app-DB window first: alone it admits and charges nothing anywhere
    const n0 = await s.centralCount();
    await expect(s.chat(s.a)).rejects.toThrow("SHARED_FENCED");
    expect(await s.centralCount()).toBe(n0);
    const approvalId = randomUUID(), w = await s.open({ approvalId });
    expect(w).toMatchObject({ replayed: false, id: approvalId, slot: "1", login_role: s.names.slot1 });
    expect([w.duration_seconds, Date.parse(w.closes_at) - Date.parse(w.opens_at)]).toEqual([WEEK, WEEK * 1000]);
    expect((await s.owner.query("SELECT extract(epoch FROM closes_at-opens_at)::numeric AS e FROM external_alpha_cohort_slot_window")).rows[0].e).toBe("604800.000000");
    expect(await s.open({ approvalId })).toMatchObject({ replayed: true, id: approvalId, closes_at: w.closes_at });
    await expect(s.open({ approvalId, reason: "a different reason for the same id" })).rejects.toThrow("APPROVAL_REUSED");
    await expect(s.open({ approvalId, durationSeconds: WEEK - 1 })).rejects.toThrow("APPROVAL_REUSED"); // exact, no tolerance
    for (const durationSeconds of [1.5, WEEK + 1, 0, "604800", null]) // bounds are checked before replay
      await expect(s.open({ approvalId, durationSeconds })).rejects.toThrow("OUT_OF_BOUNDS");
    await expect(s.open()).rejects.toThrow("ALREADY_USED");
    await expect(s.open({ durationSeconds: 60 })).rejects.toThrow("ALREADY_USED");
    const end = Math.min(Date.parse(w.closes_at), Date.parse(local.accessUntil));
    const allowance = await s.turn(s.a);
    expect(Date.parse(allowance.deadline)).toBeLessThanOrEqual(end);
    const usage = await readAlphaChatUsage(s.a.db, s.a.policy);
    expect([usage.state, usage.expiresAt]).toEqual(["active", new Date(end).toISOString()]);
    const n1 = await s.centralCount();
    for (const via of [s.ledger.slot2, s.ledger.owner]) {
      await expect(new SharedAlphaAccounting(via, s.token["1"]).reserve(s.a.policy, { kind: "CHAT", bindingId: randomUUID(), requestSha256: digest("x") })).rejects.toThrow("SHARED_FENCED");
      expect((await new SharedAlphaAccounting(via, s.token["1"]).status(s.a.policy)).state).toBe("expired");
    }
    await expect(s.chat(s.b)).rejects.toThrow("SHARED_FENCED");
    expect((await readAlphaChatUsage(s.b.db, s.b.policy)).state).toBe("expired");
    // r2: status records whichever login presented the slot-1 credential. Evidence only: the open window stays bound to its login above.
    expect([await s.centralCount(), await s.seen()]).toEqual([n1, [s.names.owner, s.names.slot1, s.names.slot2].sort().map(login_role => ({ slot: "1", login_role }))]);
    await expect(s.ledger.slot1.query("SELECT external_alpha_cohort_call($1::jsonb)", [JSON.stringify({ mode: "reserve", kind: "WORK", id: randomUUID(), cohortId: s.cohortId,
      ownerId: s.a.owner, slot: "1", policySha256: digest(s.a.policy), credential: s.token["1"], bindingSha256: digest("w"), requestSha256: digest("w") })])).rejects.toThrow("CHAT_ONLY");
    let admitted = 0;
    for (;;) { try { await s.chat(s.a); admitted++; } catch (error) { expect(String(error)).toMatch("EXHAUSTED"); break; } if (admitted > 20) throw Error("daily cap not enforced"); }
    const today = (await s.owner.query("SELECT count(*)::int AS n FROM external_alpha_cohort_admission WHERE owner_id=$1 AND day_index=floor(extract(epoch FROM clock_timestamp())/86400)", [s.a.owner])).rows[0].n;
    expect(today).toBe(10);
    expect(await s.history()).toBe(h0);
  }, 180000);

  it("revocation ends the window at once and permanently; reconciliation keeps settling", async () => {
    const s = await make(); await s.apply(); await s.reconcile(s.a, s.ledger.slot1, s.token["1"]); await s.localOpen(s.a);
    const approvalId = randomUUID(); await s.open({ approvalId });
    await s.turn(s.a);
    expect(await s.revoke(approvalId)).toMatchObject({ replayed: false, window_id: approvalId });
    expect(await s.revoke(approvalId)).toMatchObject({ replayed: true, window_id: approvalId });
    await expect(s.revoke(approvalId, { reason: "a different revocation reason" })).rejects.toThrow("APPROVAL_REUSED");
    await expect(s.chat(s.a)).rejects.toThrow("SHARED_FENCED");
    expect((await readAlphaChatUsage(s.a.db, s.a.policy)).state).toBe("expired");
    await expect(s.open()).rejects.toThrow("ALREADY_USED");
    await s.reconcile(s.a, s.ledger.slot1, s.token["1"]);
  }, 120000);

  it("closes by itself at closes_at and no admission outlives it", async () => {
    const s = await make(); await s.apply(); await s.reconcile(s.a, s.ledger.slot1, s.token["1"]); await s.localOpen(s.a);
    const [w] = (await s.owner.query(`INSERT INTO external_alpha_cohort_slot_window(id,cohort_id,slot,owner_id,login_role,activated_at,duration_seconds,opens_at,closes_at,approved_by,reason,approval_txid)
      SELECT $1,$2,'1',$3,$4,now(),4,now(),clock_timestamp()+interval '10 days','jay',$5,0 RETURNING *`, [randomUUID(), s.cohortId, s.a.owner, s.names.slot1, REASON])).rows;
    expect(w.closes_at.getTime() - w.opens_at.getTime()).toBe(4000); // derived from the integer duration, never the supplied closes_at
    const allowance = await s.chat(s.a);
    expect(Date.parse(allowance.deadline)).toBeLessThanOrEqual(w.closes_at.getTime());
    await new Promise(r => setTimeout(r, Math.max(0, w.closes_at.getTime() - Date.now()) + 750));
    await expect(s.chat(s.a)).rejects.toThrow("SHARED_FENCED");
    expect((await readAlphaChatUsage(s.a.db, s.a.policy)).state).toBe("expired");
    await expect(s.open()).rejects.toThrow("ALREADY_USED");
  }, 120000);

  it("rolls back to the pinned chat-only entry point (window inert) and re-applies to the same single window", async () => {
    const s = await make(); await s.apply(); await s.reconcile(s.a, s.ledger.slot1, s.token["1"]); await s.localOpen(s.a);
    await s.open(); await s.chat(s.a);
    const h0 = await s.history();
    await s.owner.query(await sql("shared-accounting-chat-only.sql"));
    expect(await s.callSha()).toBe(CHAT_ONLY_CALL_PROSRC_SHA256);
    await expect(s.chat(s.a)).rejects.toThrow("SHARED_FENCED");
    expect([await s.windows(), (await s.seen()).length]).toEqual([1, 1]);
    await s.apply();
    expect(await s.callSha()).toBe(SLOT1_CALL_PROSRC_SHA256);
    await s.chat(s.a);
    await expect(s.open()).rejects.toThrow("ALREADY_USED");
    expect(await s.history()).toBe(h0);
  }, 120000);

  it("refuses a login whose only ledger right is column-level, and the preflight reports it", async () => {
    const s = await make(); await s.apply();
    await s.reconcile(s.a, s.ledger.colonly, s.token["1"]);
    expect(await s.seen()).toEqual([{ slot: "1", login_role: s.names.colonly }]);
    expect(await s.violations(s.names.colonly)).toEqual(["column:external_alpha_cohort_admission"]);
    await expect(s.open({ loginRole: s.names.colonly })).rejects.toThrow("LOGIN_NOT_RESTRICTED: column:external_alpha_cohort_admission");
    const [{ preflight }] = (await s.owner.query(await sql("shared-accounting-slot1-window-preflight.sql"))).rows;
    const logins = Object.fromEntries(JSON.parse(preflight).restrictedLogins.map((l: any) => [l.login, l.violations]));
    expect(logins[s.names.colonly]).toEqual(["column:external_alpha_cohort_admission"]);
    expect(await s.windows()).toBe(0);
  }, 120000);

  it("refuses ambiguous or over-privileged logins, keeps new rows append-only and owner-only, and the read-only preflight agrees", async () => {
    const s = await make(); await s.apply();
    await s.reconcile(s.a, s.ledger.loose, s.token["1"]);
    await expect(s.open({ loginRole: s.names.loose })).rejects.toThrow("LOGIN_NOT_RESTRICTED: table:external_alpha_cohort_admission");
    await s.reconcile(s.a, s.ledger.slot1, s.token["1"]);
    await expect(s.open()).rejects.toThrow("LOGIN_NOT_OBSERVED: 2 observed");
    await s.reconcile(s.a, s.ledger.member, s.token["1"]);
    expect(await s.violations(s.names.member)).toEqual([`member:${s.names.elevated}`]);
    expect(await s.violations(s.names.owner)).toEqual(expect.arrayContaining(["owns_objects", "schema_create", "database_create"]));
    expect(await s.violations("s1w_no_such_role")).toEqual(["missing"]);
    const [{ preflight }] = (await s.owner.query(await sql("shared-accounting-slot1-window-preflight.sql"))).rows;
    const report = JSON.parse(preflight);
    expect(report).toMatchObject({ callIs: "slot1-window candidate r2 (expected after apply)", guardIsRecovery: true, callOwnerIsRunAs: true, cohortWideExtensionPresent: false,
      slotWindowObjectsPresent: true, unknownAdmissions: 0, unresolvedDispatches: 0 });
    expect(report.members.map((m: any) => m.slot)).toEqual(["1", "2"]);
    const logins = Object.fromEntries(report.restrictedLogins.map((l: any) => [l.login, l.violations]));
    expect(Object.keys(logins).sort()).toEqual([s.names.colonly, s.names.loose, s.names.member, s.names.slot1, s.names.slot2].sort());
    for (const login of Object.keys(logins)) expect(logins[login]).toEqual(await s.violations(login));
    const [{ readback }] = (await s.owner.query(await sql("shared-accounting-slot1-window-readback.sql"))).rows;
    expect(JSON.parse(readback)).toMatchObject({ callIsCandidate: true, guardIsRecovery: true, window: null });
    for (const t of ["external_alpha_cohort_slot_login_seen", "external_alpha_cohort_slot_window", "external_alpha_cohort_slot_window_revocation"]) {
      await expect(s.owner.query(`UPDATE ${t} SET ${t.endsWith("seen") ? "login_role=login_role" : "reason=reason"}`)).rejects.toThrow("IMMUTABLE");
      await expect(s.owner.query(`DELETE FROM ${t}`)).rejects.toThrow("IMMUTABLE");
      await expect(s.owner.query(`TRUNCATE ${t} CASCADE`)).rejects.toThrow(/IMMUTABLE|foreign key/);
      await expect(s.ledger.slot1.query(`SELECT 1 FROM ${t}`)).rejects.toThrow("permission denied");
      await expect(s.ledger.slot1.query(`INSERT INTO ${t} DEFAULT VALUES`)).rejects.toThrow("permission denied");
    }
    for (const f of ["external_alpha_cohort_open_slot_window('{}'::jsonb)", "external_alpha_cohort_revoke_slot_window('{}'::jsonb)",
      "external_alpha_cohort_slot_login_violations('x')", `external_alpha_cohort_slot_access_until('${s.cohortId}','1',now())`])
      await expect(s.ledger.slot1.query(`SELECT ${f}`)).rejects.toThrow("permission denied");
    expect((await s.owner.query("SELECT has_function_privilege($1,'external_alpha_cohort_call(jsonb)','EXECUTE') AS x", [s.names.slot1])).rows[0].x).toBe(true);
    expect(await s.windows()).toBe(0);
  }, 120000);

  it("refuses to install over any entry point other than pinned chat-only, or beside the cohort-wide extension", async () => {
    const s = await make();
    const [{ preflight }] = (await s.owner.query(await sql("shared-accounting-slot1-window-preflight.sql"))).rows;
    expect(JSON.parse(preflight)).toMatchObject({ callIs: "chat-only (expected before apply)", slotWindowObjectsPresent: false });
    await s.owner.query(await sql("shared-accounting-zero-gap.sql"));
    await expect(s.apply()).rejects.toThrow("EXTERNAL_ALPHA_SLOT_WINDOW_BASE_DRIFT");
    await s.owner.query(await sql("shared-accounting-chat-only.sql"));
    await s.owner.query(await sql("shared-accounting-access-extension.sql"));
    await expect(s.apply()).rejects.toThrow(/EXTERNAL_ALPHA_SLOT_WINDOW_(BASE_DRIFT|COHORT_WIDE)/);
    expect((await s.owner.query("SELECT to_regclass('public.external_alpha_cohort_slot_window') AS t")).rows[0].t).toBeNull();
  }, 120000);
});
