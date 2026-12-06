-- Forward-only, owner-approved ONE-TIME Tester 1 (slot 1) access window for the shared accounting DB.
-- Apply only over the hash-pinned shared-accounting-chat-only.sql entry point. Never combine with the
-- cohort-wide shared-accounting-access-extension.sql. Authorized scope: MyEveBot #128 7461208790 and
-- 7461299516 (one window, slot 1 only, at most 168 hours from its own opening, no extension).
-- Unchanged: every cohort/member/admission/dispatch row, column, constraint and trigger;
-- external_alpha_cohort_guard(); the CHAT-only rule and every daily/lifetime cap; UNKNOWN and
-- dispatch fences; cohort revocation; restricted logins keep EXECUTE on external_alpha_cohort_call only.
-- 1. Observation: each successful slot-1 call after a mode's authentication (not `status`) records,
--    once, which database login presented the slot-1 credential (existing scheduled reconciliation
--    supplies this with zero charge). No other slot is recorded.
-- 2. One window: at most one approval per cohort, ever (no second window, extension or shortening
--    other than revocation); slot 1 only; closes_at <= opens_at + 168 hours (server clock).
--    Approval is refused unless exactly one login has been observed for slot 1, it is the login
--    being bound, and it passes the least-privilege check below.
-- 3. Binding: inside the window only that exact login (session_user) is admitted for slot 1; any
--    other login, including the owner, still sees the original activated_at+120h expiry (fenced).
-- 4. Revocation: one append-only revocation ends the window immediately and permanently.
-- Rollback: re-apply hash-pinned shared-accounting-chat-only.sql; the new tables stay, inert.
-- Re-applying this exact file is a no-op (no row changes; recorded rows are kept).
DO $pre$
DECLARE call_sha text; guard_sha text;
BEGIN
 SELECT encode(sha256(convert_to(prosrc,'UTF8')),'hex') INTO call_sha FROM pg_proc WHERE oid='public.external_alpha_cohort_call(jsonb)'::regprocedure;
 SELECT encode(sha256(convert_to(prosrc,'UTF8')),'hex') INTO guard_sha FROM pg_proc WHERE oid='public.external_alpha_cohort_guard()'::regprocedure;
 IF call_sha IS DISTINCT FROM '81dd1b5bd5b052e172f3d42297431291dfa509836020128e797dbc8539b890e5' AND call_sha IS DISTINCT FROM '1a206265d805aeed9d8de8775c85a2639f606cf9ccfa03d67a90327ba1636da8'
  AND call_sha IS DISTINCT FROM '0201767827e2f3ce2869d2d0db39dd6be6e32998ea8c15e52dfafe3868358752' -- r1 (status did not record), superseded in place
 THEN RAISE EXCEPTION 'EXTERNAL_ALPHA_SLOT_WINDOW_BASE_DRIFT: call'; END IF;
 IF guard_sha IS DISTINCT FROM 'cffafe85a62dc4706995d9febe3a36d7725f5b0e4161a30f26cf16d8fbb736be' THEN RAISE EXCEPTION 'EXTERNAL_ALPHA_SLOT_WINDOW_BASE_DRIFT: guard'; END IF;
 IF EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='external_alpha_cohort' AND column_name='extended_until')
  OR to_regclass('public.external_alpha_cohort_access_extension') IS NOT NULL
 THEN RAISE EXCEPTION 'EXTERNAL_ALPHA_SLOT_WINDOW_COHORT_WIDE_EXTENSION_PRESENT'; END IF;
END $pre$;
CREATE TABLE IF NOT EXISTS external_alpha_cohort_slot_login_seen (
 cohort_id uuid NOT NULL REFERENCES external_alpha_cohort(id),
 slot text NOT NULL CHECK(slot='1'),
 login_role text NOT NULL,
 first_seen_at timestamptz NOT NULL,
 PRIMARY KEY(cohort_id,slot,login_role),
 FOREIGN KEY(cohort_id,slot) REFERENCES external_alpha_cohort_member(cohort_id,slot)
);
CREATE TABLE IF NOT EXISTS external_alpha_cohort_slot_window (
 id uuid PRIMARY KEY,
 cohort_id uuid NOT NULL UNIQUE REFERENCES external_alpha_cohort(id),
 slot text NOT NULL CHECK(slot='1'),
 owner_id uuid NOT NULL,
 login_role text NOT NULL CHECK(length(login_role) BETWEEN 1 AND 63),
 activated_at timestamptz NOT NULL,
 duration_seconds integer NOT NULL CHECK(duration_seconds BETWEEN 1 AND 604800),
 opens_at timestamptz NOT NULL,
 closes_at timestamptz NOT NULL,
 approved_by text NOT NULL CHECK(length(btrim(approved_by)) BETWEEN 1 AND 200),
 reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 10 AND 2000),
 approval_txid bigint NOT NULL,
 FOREIGN KEY(cohort_id,slot) REFERENCES external_alpha_cohort_member(cohort_id,slot),
 FOREIGN KEY(cohort_id,owner_id) REFERENCES external_alpha_cohort_member(cohort_id,owner_id),
 CHECK(closes_at=opens_at+duration_seconds*interval '1 second' AND closes_at<=opens_at+interval '168 hours' AND closes_at>activated_at+interval '120 hours')
);
CREATE TABLE IF NOT EXISTS external_alpha_cohort_slot_window_revocation (
 window_id uuid PRIMARY KEY REFERENCES external_alpha_cohort_slot_window(id),
 revoked_at timestamptz NOT NULL,
 revoked_by text NOT NULL CHECK(length(btrim(revoked_by)) BETWEEN 1 AND 200),
 reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 10 AND 2000),
 revocation_txid bigint NOT NULL
);
CREATE OR REPLACE FUNCTION external_alpha_cohort_slot_window_immutable() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 RAISE EXCEPTION 'EXTERNAL_ALPHA_SLOT_WINDOW_IMMUTABLE';
END $$;
DROP TRIGGER IF EXISTS external_alpha_cohort_slot_login_seen_immutable ON external_alpha_cohort_slot_login_seen;
CREATE TRIGGER external_alpha_cohort_slot_login_seen_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON external_alpha_cohort_slot_login_seen FOR EACH STATEMENT EXECUTE FUNCTION external_alpha_cohort_slot_window_immutable();
DROP TRIGGER IF EXISTS external_alpha_cohort_slot_window_immutable ON external_alpha_cohort_slot_window;
CREATE TRIGGER external_alpha_cohort_slot_window_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON external_alpha_cohort_slot_window FOR EACH STATEMENT EXECUTE FUNCTION external_alpha_cohort_slot_window_immutable();
DROP TRIGGER IF EXISTS external_alpha_cohort_slot_window_revocation_immutable ON external_alpha_cohort_slot_window_revocation;
CREATE TRIGGER external_alpha_cohort_slot_window_revocation_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON external_alpha_cohort_slot_window_revocation FOR EACH STATEMENT EXECUTE FUNCTION external_alpha_cohort_slot_window_immutable();
-- Least privilege for the login a window binds. Owner-only. The read-only preflight file carries the
-- same predicates so they can be checked before this file is applied.
CREATE OR REPLACE FUNCTION external_alpha_cohort_slot_login_violations(login text) RETURNS text[] LANGUAGE sql STABLE SET search_path=pg_catalog,public,pg_temp AS $$
 WITH l AS (SELECT r.* FROM pg_roles r WHERE r.rolname=login)
 SELECT COALESCE(array_agg(v ORDER BY v),'{}'::text[]) FROM (
  SELECT 'missing'::text AS v WHERE NOT EXISTS(SELECT 1 FROM l)
  UNION ALL SELECT 'attributes' FROM l WHERE l.rolsuper OR l.rolcreaterole OR l.rolcreatedb OR l.rolreplication OR l.rolbypassrls OR NOT l.rolcanlogin
  UNION ALL SELECT 'member:'||r.rolname FROM l, pg_roles r WHERE r.oid<>l.oid AND pg_has_role(l.oid,r.oid,'MEMBER')
  UNION ALL SELECT 'owns_objects' FROM l WHERE EXISTS(SELECT 1 FROM pg_class c WHERE c.relowner=l.oid) OR EXISTS(SELECT 1 FROM pg_proc p WHERE p.proowner=l.oid)
   OR EXISTS(SELECT 1 FROM pg_namespace n WHERE n.nspowner=l.oid) OR EXISTS(SELECT 1 FROM pg_database d WHERE d.datdba=l.oid)
  UNION ALL SELECT 'no_execute_call' FROM l WHERE NOT has_function_privilege(l.oid,'public.external_alpha_cohort_call(jsonb)'::regprocedure,'EXECUTE')
  UNION ALL SELECT 'execute:'||p.proname FROM l, pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
   WHERE n.nspname='public' AND p.proname LIKE 'external\_alpha\_%' AND p.proname<>'external_alpha_cohort_call' AND has_function_privilege(l.oid,p.oid,'EXECUTE')
  UNION ALL SELECT 'table:'||c.relname FROM l, pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
   WHERE n.nspname='public' AND c.relname LIKE 'external\_alpha\_%' AND c.relkind IN('r','p','v','m','f') AND has_table_privilege(l.oid,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
  UNION ALL SELECT 'column:'||c.relname FROM l, pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
   WHERE n.nspname='public' AND c.relname LIKE 'external\_alpha\_%' AND c.relkind IN('r','p','v','m','f')
   AND NOT has_table_privilege(l.oid,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AND has_any_column_privilege(l.oid,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')
  UNION ALL SELECT 'schema_create' FROM l WHERE has_schema_privilege(l.oid,'public','CREATE')
  UNION ALL SELECT 'database_create' FROM l WHERE has_database_privilege(l.oid,current_database(),'CREATE')
 ) q
$$;
-- Validated and server-stamped on EVERY insert path, under the cohort row lock the entry point takes.
CREATE OR REPLACE FUNCTION external_alpha_cohort_slot_window_stamp() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE c external_alpha_cohort%ROWTYPE; m external_alpha_cohort_member%ROWTYPE; seen text[]; bad text[];
BEGIN
 SELECT * INTO STRICT c FROM external_alpha_cohort WHERE id=NEW.cohort_id FOR UPDATE;
 SELECT * INTO m FROM external_alpha_cohort_member WHERE cohort_id=NEW.cohort_id AND slot=NEW.slot;
 IF NOT FOUND OR m.owner_id IS DISTINCT FROM NEW.owner_id THEN RAISE EXCEPTION 'EXTERNAL_ALPHA_SLOT_WINDOW_MEMBER'; END IF;
 IF c.activated_at IS NULL OR c.revoked_at IS NOT NULL THEN RAISE EXCEPTION 'EXTERNAL_ALPHA_SLOT_WINDOW_NOT_ACTIVE'; END IF;
 IF EXISTS(SELECT 1 FROM external_alpha_cohort_slot_window WHERE cohort_id=NEW.cohort_id) THEN RAISE EXCEPTION 'EXTERNAL_ALPHA_SLOT_WINDOW_ALREADY_USED'; END IF;
 SELECT array_agg(login_role ORDER BY login_role) INTO seen FROM external_alpha_cohort_slot_login_seen WHERE cohort_id=NEW.cohort_id AND slot=NEW.slot;
 IF seen IS DISTINCT FROM ARRAY[NEW.login_role] THEN
  RAISE EXCEPTION 'EXTERNAL_ALPHA_SLOT_WINDOW_LOGIN_NOT_OBSERVED: % observed login(s)', COALESCE(cardinality(seen),0); END IF;
 bad=external_alpha_cohort_slot_login_violations(NEW.login_role);
 IF cardinality(bad)>0 THEN RAISE EXCEPTION 'EXTERNAL_ALPHA_SLOT_WINDOW_LOGIN_NOT_RESTRICTED: %', array_to_string(bad,','); END IF;
 IF NEW.duration_seconds IS NULL OR NEW.duration_seconds<1 OR NEW.duration_seconds>604800 THEN RAISE EXCEPTION 'EXTERNAL_ALPHA_SLOT_WINDOW_OUT_OF_BOUNDS'; END IF;
 -- closes_at is always derived from the exact requested integer duration; a caller-supplied value is ignored.
 NEW.activated_at=c.activated_at; NEW.opens_at=clock_timestamp(); NEW.approval_txid=txid_current();
 NEW.closes_at=NEW.opens_at+NEW.duration_seconds*interval '1 second';
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS external_alpha_cohort_slot_window_stamp ON external_alpha_cohort_slot_window;
CREATE TRIGGER external_alpha_cohort_slot_window_stamp BEFORE INSERT ON external_alpha_cohort_slot_window FOR EACH ROW EXECUTE FUNCTION external_alpha_cohort_slot_window_stamp();
CREATE OR REPLACE FUNCTION external_alpha_cohort_slot_window_revocation_stamp() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 PERFORM 1 FROM external_alpha_cohort c JOIN external_alpha_cohort_slot_window w ON w.cohort_id=c.id WHERE w.id=NEW.window_id FOR UPDATE OF c;
 NEW.revoked_at=clock_timestamp(); NEW.revocation_txid=txid_current();
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS external_alpha_cohort_slot_window_revocation_stamp ON external_alpha_cohort_slot_window_revocation;
CREATE TRIGGER external_alpha_cohort_slot_window_revocation_stamp BEFORE INSERT ON external_alpha_cohort_slot_window_revocation FOR EACH ROW EXECUTE FUNCTION external_alpha_cohort_slot_window_revocation_stamp();
-- Effective expiry for the CALLER: the bound window only for its exact login and slot, ended early by
-- revocation; otherwise the original activated_at+120h. Read only inside external_alpha_cohort_call.
CREATE OR REPLACE FUNCTION external_alpha_cohort_slot_access_until(cohort uuid, member_slot text, activated timestamptz) RETURNS timestamptz LANGUAGE sql STABLE SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT GREATEST(activated+interval '120 hours',COALESCE((SELECT LEAST(w.closes_at,COALESCE(r.revoked_at,w.closes_at))
  FROM public.external_alpha_cohort_slot_window w LEFT JOIN public.external_alpha_cohort_slot_window_revocation r ON r.window_id=w.id
  WHERE w.cohort_id=cohort AND w.slot=member_slot AND w.activated_at=activated AND w.login_role=session_user::text),activated+interval '120 hours'))
$$;
-- The only supported way to open the window. Owner-run (no PUBLIC grant). durationSeconds 1..604800.
-- Exact replay of the same approvalId returns the recorded row; anything else is refused.
CREATE OR REPLACE FUNCTION external_alpha_cohort_open_slot_window(p jsonb) RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE c external_alpha_cohort%ROWTYPE; w external_alpha_cohort_slot_window%ROWTYPE; d integer;
BEGIN
 -- Bounds first, on every call including replay: a JSON integer 1..604800, nothing else.
 IF jsonb_typeof(p->'durationSeconds') IS DISTINCT FROM 'number' OR (p->>'durationSeconds') !~ '^[1-9][0-9]{0,5}$'
  OR (p->>'durationSeconds')::integer>604800 THEN RAISE EXCEPTION 'EXTERNAL_ALPHA_SLOT_WINDOW_OUT_OF_BOUNDS'; END IF;
 d=(p->>'durationSeconds')::integer;
 SELECT * INTO STRICT c FROM external_alpha_cohort WHERE id=(p->>'cohortId')::uuid FOR UPDATE;
 SELECT * INTO w FROM external_alpha_cohort_slot_window WHERE id=(p->>'approvalId')::uuid;
 IF FOUND THEN
  IF w.cohort_id IS DISTINCT FROM c.id OR w.slot IS DISTINCT FROM p->>'slot' OR w.owner_id IS DISTINCT FROM (p->>'ownerId')::uuid
   OR w.login_role IS DISTINCT FROM p->>'loginRole' OR w.approved_by IS DISTINCT FROM p->>'approvedBy' OR w.reason IS DISTINCT FROM p->>'reason'
   OR w.duration_seconds IS DISTINCT FROM d
  THEN RAISE EXCEPTION 'EXTERNAL_ALPHA_SLOT_WINDOW_APPROVAL_REUSED'; END IF;
  RETURN to_jsonb(w)||jsonb_build_object('replayed',true);
 END IF;
 INSERT INTO external_alpha_cohort_slot_window(id,cohort_id,slot,owner_id,login_role,activated_at,duration_seconds,opens_at,closes_at,approved_by,reason,approval_txid)
 VALUES((p->>'approvalId')::uuid,c.id,p->>'slot',(p->>'ownerId')::uuid,p->>'loginRole',c.activated_at,d,clock_timestamp(),
  clock_timestamp()+d*interval '1 second',p->>'approvedBy',p->>'reason',txid_current()) RETURNING * INTO w;
 RETURN to_jsonb(w)||jsonb_build_object('replayed',false);
END $$;
CREATE OR REPLACE FUNCTION external_alpha_cohort_revoke_slot_window(p jsonb) RETURNS jsonb LANGUAGE plpgsql SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE w external_alpha_cohort_slot_window%ROWTYPE; r external_alpha_cohort_slot_window_revocation%ROWTYPE;
BEGIN
 SELECT * INTO STRICT w FROM external_alpha_cohort_slot_window WHERE id=(p->>'approvalId')::uuid;
 PERFORM 1 FROM external_alpha_cohort WHERE id=w.cohort_id FOR UPDATE;
 SELECT * INTO r FROM external_alpha_cohort_slot_window_revocation WHERE window_id=w.id;
 IF FOUND THEN
  IF r.revoked_by IS DISTINCT FROM p->>'revokedBy' OR r.reason IS DISTINCT FROM p->>'reason' THEN RAISE EXCEPTION 'EXTERNAL_ALPHA_SLOT_WINDOW_APPROVAL_REUSED'; END IF;
  RETURN to_jsonb(r)||jsonb_build_object('replayed',true);
 END IF;
 INSERT INTO external_alpha_cohort_slot_window_revocation(window_id,revoked_at,revoked_by,reason,revocation_txid)
 VALUES(w.id,clock_timestamp(),p->>'revokedBy',p->>'reason',txid_current()) RETURNING * INTO r;
 RETURN to_jsonb(r)||jsonb_build_object('replayed',false);
END $$;
-- Body = shared-accounting-chat-only.sql lines 9-146 verbatim, except: its four 120-hour expiry
-- expressions become external_alpha_cohort_slot_access_until(cohort, m.slot, activated_at), and two
-- lines record the slot-1 login observation after member authentication: the first line of the `status`
-- branch (the hosted usage read on sign-in, MyEveBot #128) and the line after `mode=...; n=...;`.
CREATE OR REPLACE FUNCTION external_alpha_cohort_call(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE c external_alpha_cohort%ROWTYPE; m external_alpha_cohort_member%ROWTYPE; prior external_alpha_cohort_admission%ROWTYPE;
 n timestamptz; day integer; amount bigint; owner_day bigint; owner_total bigint; global_day bigint; global_total bigint; kinds integer; mode text;
BEGIN
 SELECT * INTO m FROM external_alpha_cohort_member
 WHERE owner_id=(p->>'ownerId')::uuid AND cohort_id=(p->>'cohortId')::uuid AND slot=p->>'slot'
  AND policy_sha256=p->>'policySha256'
  AND credential_sha256=encode(sha256(convert_to(p->>'credential','UTF8')),'hex');
 IF NOT FOUND THEN RAISE EXCEPTION 'EXTERNAL_ALPHA_SHARED_DENIED'; END IF;
 -- Observational only: no row locks, writes, reconciliation, or authority.
 -- One statement snapshot includes central-only reservations after a lost
 -- local acknowledgment. Never expose the other tester's totals or identity.
 IF p->>'mode'='status' THEN
  IF m.slot='1' THEN INSERT INTO external_alpha_cohort_slot_login_seen(cohort_id,slot,login_role,first_seen_at) VALUES(m.cohort_id,m.slot,session_user,clock_timestamp()) ON CONFLICT DO NOTHING; END IF; -- only write: append-only login observation
  RETURN (WITH timing AS (SELECT statement_timestamp() AS now), totals AS (
   SELECT count(*) FILTER(WHERE a.owner_id=m.owner_id AND a.day_index=floor(extract(epoch FROM t.now)/86400) AND a.kind='CHAT') AS turns,
    COALESCE(sum(a.ceiling_microusd) FILTER(WHERE a.owner_id=m.owner_id AND a.day_index=floor(extract(epoch FROM t.now)/86400)),0) AS owner_day,
    COALESCE(sum(a.ceiling_microusd) FILTER(WHERE a.owner_id=m.owner_id),0) AS owner_total,
    COALESCE(sum(a.ceiling_microusd) FILTER(WHERE a.day_index=floor(extract(epoch FROM t.now)/86400)),0) AS cohort_day,
    COALESCE(sum(a.ceiling_microusd),0) AS cohort_total
   FROM external_alpha_cohort_admission a CROSS JOIN timing t WHERE a.cohort_id=m.cohort_id
  ) SELECT jsonb_build_object(
   'version',1,'checkedAt',t.now,'dayIndex',floor(extract(epoch FROM t.now)/86400),
   'resetsAt',to_timestamp((floor(extract(epoch FROM t.now)/86400)+1)*86400),
   'activatedAt',co.activated_at,'expiresAt',external_alpha_cohort_slot_access_until(co.id,m.slot,co.activated_at),
   'state',CASE WHEN co.revoked_at IS NOT NULL THEN 'revoked' WHEN co.activated_at IS NULL OR t.now<co.activated_at THEN 'inactive'
    WHEN t.now>=external_alpha_cohort_slot_access_until(co.id,m.slot,co.activated_at) THEN 'expired'
    WHEN EXISTS(SELECT 1 FROM external_alpha_cohort_admission a WHERE a.cohort_id=co.id AND a.state='UNKNOWN')
     OR EXISTS(SELECT 1 FROM external_alpha_cohort_dispatch d JOIN external_alpha_cohort_admission a ON a.id=d.admission_id WHERE a.cohort_id=co.id AND d.state IN('UNKNOWN','DISPATCHED','RUNNING','FENCED'))
     OR EXISTS(SELECT 1 FROM external_alpha_cohort_admission a WHERE a.cohort_id=co.id AND a.kind='WORK' AND a.state IN('RESERVED','BOUND') AND a.deadline>t.now AND NOT EXISTS(SELECT 1 FROM external_alpha_cohort_dispatch d WHERE d.admission_id=a.id)) THEN 'paused'
    ELSE 'active' END,
   'dailyTurnsUsed',x.turns,'dailyReservedMicrousd',x.owner_day,'trialReservedMicrousd',x.owner_total,
   'quotaRemaining',greatest(0,least(10-x.turns,(1000000-x.owner_day)/100000,(5000000-x.owner_total)/100000,(2000000-x.cohort_day)/100000,(10000000-x.cohort_total)/100000)),
   'limits',jsonb_build_object('dailyTurns',10,'perTurnMicrousd',100000,'dailyMicrousd',1000000,'trialMicrousd',5000000,'sharedDailyMicrousd',2000000,'sharedTrialMicrousd',10000000)
  ) FROM external_alpha_cohort co CROSS JOIN timing t CROSS JOIN totals x WHERE co.id=m.cohort_id);
 END IF;
 SELECT * INTO STRICT c FROM external_alpha_cohort WHERE id=m.cohort_id FOR UPDATE;
 mode=p->>'mode'; n=clock_timestamp();
 IF m.slot='1' THEN INSERT INTO external_alpha_cohort_slot_login_seen(cohort_id,slot,login_role,first_seen_at) VALUES(m.cohort_id,m.slot,session_user,n) ON CONFLICT DO NOTHING; END IF;
 -- New Work observations cannot keep execution alive in this release.
 IF mode='running_work' THEN RAISE EXCEPTION 'EXTERNAL_ALPHA_SHARED_CHAT_ONLY'; END IF;
 IF mode='hold_work' THEN
  SELECT * INTO prior FROM external_alpha_cohort_admission WHERE owner_id=m.owner_id AND id=(p->>'id')::uuid;
  IF NOT FOUND OR prior.kind<>'WORK' OR prior.local_allowance_id IS DISTINCT FROM (p->>'allowanceId')::uuid
   OR p->>'operationSha256' IS NULL OR p->>'operationSha256' !~ '^[a-f0-9]{64}$' THEN RAISE EXCEPTION 'EXTERNAL_ALPHA_SHARED_DENIED'; END IF;
  UPDATE external_alpha_cohort_dispatch SET state='FENCED' WHERE admission_id=prior.id AND operation_sha256=p->>'operationSha256' AND state IN('DISPATCHED','RUNNING');
  IF NOT EXISTS(SELECT 1 FROM external_alpha_cohort_dispatch WHERE admission_id=prior.id AND operation_sha256=p->>'operationSha256' AND state IN('FENCED','SETTLED','UNKNOWN')) THEN RAISE EXCEPTION 'EXTERNAL_ALPHA_SHARED_DENIED'; END IF;
  RETURN to_jsonb(prior);
 END IF;
 IF mode='fence' THEN
  UPDATE external_alpha_cohort_admission SET state='UNKNOWN' WHERE owner_id=m.owner_id AND id=(p->>'id')::uuid RETURNING * INTO prior;
  IF NOT FOUND THEN RAISE EXCEPTION 'EXTERNAL_ALPHA_SHARED_DENIED'; END IF;
  UPDATE external_alpha_cohort_dispatch SET state='UNKNOWN' WHERE admission_id=prior.id AND state IN('DISPATCHED','RUNNING','FENCED');
  RETURN to_jsonb(prior);
 END IF;
 -- Proven local settlement can be recorded after revocation/deadline. Expiry
 -- itself never settles a dispatch and UNKNOWN is never changed back to known.
 -- An exact no-send tombstone also rejects a late shared lease request whose
 -- acknowledgment was lost. UNKNOWN and measured settlement remain immutable.
 IF mode='cancel_unsent' THEN
  SELECT * INTO prior FROM external_alpha_cohort_admission WHERE owner_id=m.owner_id AND id=(p->>'id')::uuid;
  IF NOT FOUND OR prior.local_allowance_id IS DISTINCT FROM (p->>'allowanceId')::uuid
   OR p->>'operationSha256' IS NULL OR p->>'operationSha256' !~ '^[a-f0-9]{64}$' THEN RAISE EXCEPTION 'EXTERNAL_ALPHA_SHARED_DENIED'; END IF;
  INSERT INTO external_alpha_cohort_dispatch(admission_id,operation_sha256,state)
   VALUES(prior.id,p->>'operationSha256','NOT_DISPATCHED') ON CONFLICT DO NOTHING;
  UPDATE external_alpha_cohort_dispatch SET state='NOT_DISPATCHED' WHERE admission_id=prior.id AND operation_sha256=p->>'operationSha256' AND state='DISPATCHED';
  IF NOT EXISTS(SELECT 1 FROM external_alpha_cohort_dispatch WHERE admission_id=prior.id AND operation_sha256=p->>'operationSha256' AND state='NOT_DISPATCHED') THEN RAISE EXCEPTION 'EXTERNAL_ALPHA_SHARED_DENIED'; END IF;
  RETURN to_jsonb(prior);
 END IF;
 IF mode='settle' THEN
  SELECT * INTO prior FROM external_alpha_cohort_admission WHERE owner_id=m.owner_id AND id=(p->>'id')::uuid;
  IF NOT FOUND OR prior.local_allowance_id IS DISTINCT FROM (p->>'allowanceId')::uuid THEN RAISE EXCEPTION 'EXTERNAL_ALPHA_SHARED_DENIED'; END IF;
  UPDATE external_alpha_cohort_dispatch SET state='SETTLED' WHERE admission_id=prior.id AND operation_sha256=p->>'operationSha256' AND state IN('DISPATCHED','RUNNING','FENCED');
  IF NOT EXISTS(SELECT 1 FROM external_alpha_cohort_dispatch WHERE admission_id=prior.id AND operation_sha256=p->>'operationSha256' AND state='SETTLED')
   THEN RAISE EXCEPTION 'EXTERNAL_ALPHA_SHARED_DENIED'; END IF;
  RETURN to_jsonb(prior);
 END IF;
 IF current_setting('transaction_isolation')<>'read committed'
 THEN RAISE EXCEPTION 'EXTERNAL_ALPHA_CHAT_ONLY_ISOLATION'; END IF;
 IF c.activated_at IS NULL OR c.revoked_at IS NOT NULL OR n<c.activated_at OR n>=external_alpha_cohort_slot_access_until(c.id,m.slot,c.activated_at)
  OR EXISTS(SELECT 1 FROM external_alpha_cohort_admission WHERE cohort_id=c.id AND state='UNKNOWN')
 THEN RAISE EXCEPTION 'EXTERNAL_ALPHA_SHARED_FENCED'; END IF;
 IF mode='reserve' AND p->>'kind' IS DISTINCT FROM 'CHAT' THEN
  RAISE EXCEPTION 'EXTERNAL_ALPHA_SHARED_CHAT_ONLY';
 END IF;
 IF mode IN('bind','assert','dispatch') THEN
  SELECT * INTO prior FROM external_alpha_cohort_admission WHERE owner_id=m.owner_id AND id=(p->>'id')::uuid FOR UPDATE;
  IF NOT FOUND OR prior.kind<>'CHAT' OR prior.policy_sha256<>m.policy_sha256 OR prior.deadline<=n THEN RAISE EXCEPTION 'EXTERNAL_ALPHA_SHARED_DENIED'; END IF;
  IF mode='bind' AND prior.state='RESERVED' THEN
   UPDATE external_alpha_cohort_admission SET state='BOUND',local_allowance_id=(p->>'allowanceId')::uuid WHERE id=prior.id RETURNING * INTO prior;
  END IF;
  IF prior.state<>'BOUND' OR prior.local_allowance_id IS DISTINCT FROM (p->>'allowanceId')::uuid THEN RAISE EXCEPTION 'EXTERNAL_ALPHA_SHARED_DENIED'; END IF;
  IF mode='dispatch' THEN
   IF EXISTS(SELECT 1 FROM external_alpha_cohort_dispatch WHERE admission_id=prior.id AND operation_sha256=p->>'operationSha256' AND state='NOT_DISPATCHED') THEN RAISE EXCEPTION 'EXTERNAL_ALPHA_SHARED_NOT_DISPATCHED'; END IF;
   IF p->>'operationSha256' IS NULL OR p->>'operationSha256' !~ '^[a-f0-9]{64}$' THEN RAISE EXCEPTION 'EXTERNAL_ALPHA_SHARED_DENIED'; END IF;
   IF EXISTS(SELECT 1 FROM external_alpha_cohort_dispatch WHERE admission_id=prior.id AND operation_sha256=p->>'operationSha256' AND state IN('DISPATCHED','RUNNING','FENCED','SETTLED')) THEN RETURN to_jsonb(prior); END IF;
   IF EXISTS(SELECT 1 FROM external_alpha_cohort_dispatch d JOIN external_alpha_cohort_admission a ON a.id=d.admission_id WHERE a.cohort_id=c.id AND (d.state IN('UNKNOWN','FENCED') OR (d.state IN('DISPATCHED','RUNNING') AND a.id<>prior.id))) THEN RAISE EXCEPTION 'EXTERNAL_ALPHA_SHARED_FENCED'; END IF;
   -- An admitted Work that has not dispatched yet is already the active Work: another
   -- admission's paid call cannot slip in between the Work's reservation and its dispatch
   -- (that would fence the Work's own dispatch after it was charged). Ends at dispatch or deadline.
   IF EXISTS(SELECT 1 FROM external_alpha_cohort_admission w WHERE w.cohort_id=c.id AND w.kind='WORK' AND w.id<>prior.id
     AND w.state IN('RESERVED','BOUND') AND w.deadline>n
     AND NOT EXISTS(SELECT 1 FROM external_alpha_cohort_dispatch d WHERE d.admission_id=w.id)) THEN RAISE EXCEPTION 'EXTERNAL_ALPHA_SHARED_FENCED'; END IF;
   INSERT INTO external_alpha_cohort_dispatch(admission_id,operation_sha256,state) VALUES(prior.id,p->>'operationSha256','DISPATCHED');
  END IF;
  RETURN to_jsonb(prior);
 END IF;
 IF mode IS DISTINCT FROM 'reserve' OR p->>'kind' IS NULL OR p->>'kind'<>'CHAT'
  OR p->>'bindingSha256' IS NULL OR p->>'requestSha256' IS NULL THEN RAISE EXCEPTION 'EXTERNAL_ALPHA_SHARED_DENIED'; END IF;
 SELECT * INTO prior FROM external_alpha_cohort_admission WHERE owner_id=m.owner_id AND binding_sha256=p->>'bindingSha256';
 IF FOUND THEN
  IF prior.request_sha256 IS DISTINCT FROM p->>'requestSha256' OR prior.kind IS DISTINCT FROM p->>'kind' OR prior.policy_sha256<>m.policy_sha256
   THEN RAISE EXCEPTION 'EXTERNAL_ALPHA_SHARED_BINDING_CHANGED'; END IF;
  RETURN to_jsonb(prior);
 END IF;
 day=floor(extract(epoch FROM n)/86400); amount=100000;
 SELECT COALESCE(sum(ceiling_microusd) FILTER(WHERE owner_id=m.owner_id AND day_index=day),0),
  COALESCE(sum(ceiling_microusd) FILTER(WHERE owner_id=m.owner_id),0),
  COALESCE(sum(ceiling_microusd) FILTER(WHERE day_index=day),0),COALESCE(sum(ceiling_microusd),0),
  count(*) FILTER(WHERE owner_id=m.owner_id AND day_index=day AND kind=p->>'kind')
 INTO owner_day,owner_total,global_day,global_total,kinds FROM external_alpha_cohort_admission WHERE cohort_id=c.id;
 IF owner_day+amount>1000000 OR owner_total+amount>5000000 OR global_day+amount>2000000 OR global_total+amount>10000000
  OR kinds>=10 THEN RAISE EXCEPTION 'EXTERNAL_ALPHA_SHARED_EXHAUSTED'; END IF;
 -- Zero-gap UNKNOWN fencing: every unresolved lease, including authenticated
 -- RUNNING Work, fences new cohort admission. A RUNNING row is never evidence
 -- that its exposure is still known: the owning app may already hold a local
 -- UNKNOWN whose central record failed or is in flight. Only SETTLED (proven
 -- known) releases the fence; no reservation is refunded. Checked last so a
 -- Work request blocked by the active Work is told CAPACITY; every path denies.
 IF EXISTS(SELECT 1 FROM external_alpha_cohort_dispatch d JOIN external_alpha_cohort_admission a ON a.id=d.admission_id WHERE a.cohort_id=c.id AND d.state IN('UNKNOWN','DISPATCHED','RUNNING','FENCED')) THEN RAISE EXCEPTION 'EXTERNAL_ALPHA_SHARED_FENCED'; END IF;
 -- Likewise an admitted, not-yet-dispatched Work fences new admissions, so no owner is
 -- charged for a call that could not dispatch while that Work is active.
 IF EXISTS(SELECT 1 FROM external_alpha_cohort_admission w WHERE w.cohort_id=c.id AND w.kind='WORK'
   AND w.state IN('RESERVED','BOUND') AND w.deadline>n
   AND NOT EXISTS(SELECT 1 FROM external_alpha_cohort_dispatch d WHERE d.admission_id=w.id)) THEN RAISE EXCEPTION 'EXTERNAL_ALPHA_SHARED_FENCED'; END IF;
 INSERT INTO external_alpha_cohort_admission(id,cohort_id,owner_id,policy_sha256,kind,binding_sha256,request_sha256,day_index,ceiling_microusd,deadline)
 VALUES((p->>'id')::uuid,c.id,m.owner_id,m.policy_sha256,p->>'kind',p->>'bindingSha256',p->>'requestSha256',day,amount,
  LEAST(n+interval '180 seconds',external_alpha_cohort_slot_access_until(c.id,m.slot,c.activated_at))) RETURNING * INTO prior;
 RETURN to_jsonb(prior);
END $$;
REVOKE ALL ON external_alpha_cohort_slot_login_seen,external_alpha_cohort_slot_window,external_alpha_cohort_slot_window_revocation FROM PUBLIC;
REVOKE ALL ON FUNCTION external_alpha_cohort_slot_window_immutable(),external_alpha_cohort_slot_login_violations(text),external_alpha_cohort_slot_window_stamp(),
 external_alpha_cohort_slot_window_revocation_stamp(),external_alpha_cohort_slot_access_until(uuid,text,timestamptz),
 external_alpha_cohort_open_slot_window(jsonb),external_alpha_cohort_revoke_slot_window(jsonb) FROM PUBLIC;
DO $post$
BEGIN
 IF (SELECT encode(sha256(convert_to(prosrc,'UTF8')),'hex') FROM pg_proc WHERE oid='public.external_alpha_cohort_call(jsonb)'::regprocedure) IS DISTINCT FROM '1a206265d805aeed9d8de8775c85a2639f606cf9ccfa03d67a90327ba1636da8'
  OR (SELECT encode(sha256(convert_to(prosrc,'UTF8')),'hex') FROM pg_proc WHERE oid='public.external_alpha_cohort_guard()'::regprocedure) IS DISTINCT FROM 'cffafe85a62dc4706995d9febe3a36d7725f5b0e4161a30f26cf16d8fbb736be'
 THEN RAISE EXCEPTION 'EXTERNAL_ALPHA_SLOT_WINDOW_READBACK'; END IF;
END $post$;
