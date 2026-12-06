-- READ-ONLY readback after shared-accounting-slot1-window.sql is applied. One SELECT; no writes.
-- Run as the ledger owner: after the apply, after Tester 1's scheduled reconciliation has run
-- (>= 10 minutes), immediately before the one approval, after it, and after any revocation.
WITH
w AS (SELECT w.*,r.revoked_at,r.revoked_by FROM external_alpha_cohort_slot_window w LEFT JOIN external_alpha_cohort_slot_window_revocation r ON r.window_id=w.id),
acl AS (SELECT c.relname,c.relacl::text AS acl FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
 WHERE n.nspname='public' AND c.relname IN('external_alpha_cohort_slot_login_seen','external_alpha_cohort_slot_window','external_alpha_cohort_slot_window_revocation')),
fnacl AS (SELECT p.proname,p.proacl::text AS acl FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
 WHERE n.nspname='public' AND p.proname LIKE 'external\_alpha\_cohort\_%' AND p.proname<>'external_alpha_cohort_call')
SELECT jsonb_pretty(jsonb_build_object(
 'checkedAt',clock_timestamp(),'runAs',current_user,
 'callIsCandidate',(SELECT encode(sha256(convert_to(prosrc,'UTF8')),'hex') FROM pg_proc WHERE oid='public.external_alpha_cohort_call(jsonb)'::regprocedure)
   ='0201767827e2f3ce2869d2d0db39dd6be6e32998ea8c15e52dfafe3868358752',
 'guardIsRecovery',(SELECT encode(sha256(convert_to(prosrc,'UTF8')),'hex') FROM pg_proc WHERE oid='public.external_alpha_cohort_guard()'::regprocedure)
   ='cffafe85a62dc4706995d9febe3a36d7725f5b0e4161a30f26cf16d8fbb736be',
 'callExecuteGrantees',(SELECT jsonb_agg(r.rolname ORDER BY r.rolname) FROM pg_roles r WHERE has_function_privilege(r.oid,'public.external_alpha_cohort_call(jsonb)'::regprocedure,'EXECUTE') AND NOT r.rolsuper),
 'newTableAcls',(SELECT jsonb_object_agg(relname,acl) FROM acl),
 'newFunctionAcls',(SELECT jsonb_object_agg(proname,acl) FROM fnacl),
 'slot1LoginsObserved',(SELECT jsonb_agg(jsonb_build_object('login',s.login_role,'firstSeenAt',s.first_seen_at,'violations',external_alpha_cohort_slot_login_violations(s.login_role)) ORDER BY s.first_seen_at)
   FROM external_alpha_cohort_slot_login_seen s),
 'window',(SELECT jsonb_build_object('approvalId',w.id,'slot',w.slot,'login',w.login_role,'durationSeconds',w.duration_seconds,'opensAt',w.opens_at,'closesAt',w.closes_at,
   'hours',round(extract(epoch FROM w.closes_at-w.opens_at)/3600,4),'revokedAt',w.revoked_at,'effectiveEnd',LEAST(w.closes_at,COALESCE(w.revoked_at,w.closes_at)),
   'open',clock_timestamp()>=w.opens_at AND clock_timestamp()<LEAST(w.closes_at,COALESCE(w.revoked_at,w.closes_at))) FROM w),
 'admissionsSinceWindow',(SELECT jsonb_agg(jsonb_build_object('slot',m.slot,'kind',a.kind,'state',a.state,'count',a.n,'microusd',a.s) ORDER BY m.slot,a.kind,a.state)
   FROM (SELECT a.cohort_id,a.owner_id,a.kind,a.state,count(*) n,sum(a.ceiling_microusd) s FROM external_alpha_cohort_admission a, w WHERE a.created_at>=w.opens_at GROUP BY 1,2,3,4) a
   JOIN external_alpha_cohort_member m ON m.cohort_id=a.cohort_id AND m.owner_id=a.owner_id),
 'slot1Remaining',(SELECT jsonb_build_object('ownerLifetimeMicrousd',5000000-COALESCE(sum(a.ceiling_microusd),0),'cohortLifetimeMicrousd',10000000-(SELECT COALESCE(sum(ceiling_microusd),0) FROM external_alpha_cohort_admission))
   FROM external_alpha_cohort_member m LEFT JOIN external_alpha_cohort_admission a ON a.cohort_id=m.cohort_id AND a.owner_id=m.owner_id WHERE m.slot='1'),
 'unknownAdmissions',(SELECT count(*) FROM external_alpha_cohort_admission WHERE state='UNKNOWN'),
 'unresolvedDispatches',(SELECT count(*) FROM external_alpha_cohort_dispatch WHERE state IN('UNKNOWN','DISPATCHED','RUNNING','FENCED'))
)) AS readback;
