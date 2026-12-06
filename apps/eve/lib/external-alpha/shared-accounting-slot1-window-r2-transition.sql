DO $tester1_r2$
-- Tester 1 ledger r1->r2: status also records the slot-1 login (MyEveBot #128). One statement, one transaction: any mismatch raises and changes nothing.
DECLARE src text; acl text; fn_owner name; fn_definer boolean; fn_config text[]; fn_strict boolean; fn_volatility "char"; fn_parallel "char";
  history_before text; seen_before text;
BEGIN
  PERFORM set_config('lock_timeout','5s',true);
  LOCK TABLE public.external_alpha_cohort, public.external_alpha_cohort_member, public.external_alpha_cohort_admission,
    public.external_alpha_cohort_dispatch, public.external_alpha_cohort_slot_window, public.external_alpha_cohort_slot_window_revocation,
    public.external_alpha_cohort_slot_login_seen IN SHARE ROW EXCLUSIVE MODE;
  SELECT p.prosrc, p.proacl::text, pg_get_userbyid(p.proowner), p.prosecdef, p.proconfig, p.proisstrict, p.provolatile, p.proparallel
    INTO STRICT src, acl, fn_owner, fn_definer, fn_config, fn_strict, fn_volatility, fn_parallel
    FROM pg_catalog.pg_proc p WHERE p.oid='public.external_alpha_cohort_call(jsonb)'::regprocedure;
  IF current_database() IS DISTINCT FROM 'neondb' OR session_user IS DISTINCT FROM 'neondb_owner' OR fn_owner IS DISTINCT FROM session_user
    OR acl IS DISTINCT FROM '{neondb_owner=X/neondb_owner,ea_alpha_slot1_0f0c978339f5=X/neondb_owner,ea_alpha_slot2_5a4fab20bcf8=X/neondb_owner}' OR fn_definer IS DISTINCT FROM TRUE OR fn_strict IS DISTINCT FROM FALSE
    OR fn_volatility IS DISTINCT FROM 'v' OR fn_parallel IS DISTINCT FROM 'u'
    OR fn_config IS DISTINCT FROM ARRAY['search_path=pg_catalog, public, pg_temp']::text[]
  THEN RAISE EXCEPTION 'TESTER1_LEDGER_TARGET_MISMATCH'; END IF;
  IF (SELECT encode(sha256(convert_to(prosrc,'UTF8')),'hex') FROM pg_catalog.pg_proc WHERE oid='public.external_alpha_cohort_guard()'::regprocedure)
    IS DISTINCT FROM 'cffafe85a62dc4706995d9febe3a36d7725f5b0e4161a30f26cf16d8fbb736be' THEN RAISE EXCEPTION 'TESTER1_LEDGER_GUARD_MISMATCH'; END IF;
  IF encode(sha256(convert_to(src,'UTF8')),'hex') IS DISTINCT FROM '0201767827e2f3ce2869d2d0db39dd6be6e32998ea8c15e52dfafe3868358752' THEN RAISE EXCEPTION 'TESTER1_LEDGER_SOURCE_MISMATCH'; END IF;
  IF EXISTS (SELECT 1 FROM public.external_alpha_cohort_slot_window) OR EXISTS (SELECT 1 FROM public.external_alpha_cohort_slot_window_revocation)
  THEN RAISE EXCEPTION 'TESTER1_LEDGER_WINDOW_PRESENT'; END IF;
  IF EXISTS (SELECT 1 FROM public.external_alpha_cohort_admission WHERE state='UNKNOWN')
    OR EXISTS (SELECT 1 FROM public.external_alpha_cohort_dispatch WHERE state IN ('UNKNOWN','DISPATCHED','RUNNING','FENCED'))
  THEN RAISE EXCEPTION 'TESTER1_LEDGER_NOT_FRESH'; END IF;
  history_before := (SELECT encode(sha256(convert_to(string_agg(x,'|' ORDER BY x),'UTF8')),'hex')
  FROM (SELECT 'c'||to_jsonb(c)::text x FROM public.external_alpha_cohort c
    UNION ALL SELECT 'm'||to_jsonb(m)::text FROM public.external_alpha_cohort_member m
    UNION ALL SELECT 'a'||to_jsonb(a)::text FROM public.external_alpha_cohort_admission a
    UNION ALL SELECT 'd'||to_jsonb(d)::text FROM public.external_alpha_cohort_dispatch d) AS rows);
  seen_before := (SELECT COALESCE(string_agg(to_jsonb(s)::text,'|' ORDER BY s.slot,s.login_role),'') FROM public.external_alpha_cohort_slot_login_seen s);
  EXECUTE $r2_entry_point$CREATE OR REPLACE FUNCTION external_alpha_cohort_call(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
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
END $$;$r2_entry_point$;
  SELECT p.prosrc, p.proacl::text, pg_get_userbyid(p.proowner), p.prosecdef, p.proconfig, p.proisstrict, p.provolatile, p.proparallel
    INTO STRICT src, acl, fn_owner, fn_definer, fn_config, fn_strict, fn_volatility, fn_parallel
    FROM pg_catalog.pg_proc p WHERE p.oid='public.external_alpha_cohort_call(jsonb)'::regprocedure;
  IF current_database() IS DISTINCT FROM 'neondb' OR session_user IS DISTINCT FROM 'neondb_owner' OR fn_owner IS DISTINCT FROM session_user
    OR acl IS DISTINCT FROM '{neondb_owner=X/neondb_owner,ea_alpha_slot1_0f0c978339f5=X/neondb_owner,ea_alpha_slot2_5a4fab20bcf8=X/neondb_owner}' OR fn_definer IS DISTINCT FROM TRUE OR fn_strict IS DISTINCT FROM FALSE
    OR fn_volatility IS DISTINCT FROM 'v' OR fn_parallel IS DISTINCT FROM 'u'
    OR fn_config IS DISTINCT FROM ARRAY['search_path=pg_catalog, public, pg_temp']::text[]
  THEN RAISE EXCEPTION 'TESTER1_LEDGER_TARGET_MISMATCH'; END IF;
  IF (SELECT encode(sha256(convert_to(prosrc,'UTF8')),'hex') FROM pg_catalog.pg_proc WHERE oid='public.external_alpha_cohort_guard()'::regprocedure)
    IS DISTINCT FROM 'cffafe85a62dc4706995d9febe3a36d7725f5b0e4161a30f26cf16d8fbb736be' THEN RAISE EXCEPTION 'TESTER1_LEDGER_GUARD_MISMATCH'; END IF;
  IF encode(sha256(convert_to(src,'UTF8')),'hex') IS DISTINCT FROM '1a206265d805aeed9d8de8775c85a2639f606cf9ccfa03d67a90327ba1636da8' THEN RAISE EXCEPTION 'TESTER1_LEDGER_RESULT_MISMATCH'; END IF;
  IF history_before IS DISTINCT FROM (SELECT encode(sha256(convert_to(string_agg(x,'|' ORDER BY x),'UTF8')),'hex')
  FROM (SELECT 'c'||to_jsonb(c)::text x FROM public.external_alpha_cohort c
    UNION ALL SELECT 'm'||to_jsonb(m)::text FROM public.external_alpha_cohort_member m
    UNION ALL SELECT 'a'||to_jsonb(a)::text FROM public.external_alpha_cohort_admission a
    UNION ALL SELECT 'd'||to_jsonb(d)::text FROM public.external_alpha_cohort_dispatch d) AS rows) THEN RAISE EXCEPTION 'TESTER1_LEDGER_HISTORY_CHANGED'; END IF;
  IF seen_before IS DISTINCT FROM (SELECT COALESCE(string_agg(to_jsonb(s)::text,'|' ORDER BY s.slot,s.login_role),'') FROM public.external_alpha_cohort_slot_login_seen s) THEN RAISE EXCEPTION 'TESTER1_LEDGER_OBSERVATIONS_CHANGED'; END IF;
  IF EXISTS (SELECT 1 FROM public.external_alpha_cohort_slot_window) OR EXISTS (SELECT 1 FROM public.external_alpha_cohort_slot_window_revocation)
  THEN RAISE EXCEPTION 'TESTER1_LEDGER_UNEXPECTED_WINDOW'; END IF;
END
$tester1_r2$;
