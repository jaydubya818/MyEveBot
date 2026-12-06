-- READ-ONLY preflight for shared-accounting-slot1-window.sql. One SELECT; no writes, locks or
-- grants. Run as the ledger owner before the apply and again before the approval. It prints no
-- credential, password or connection string (credential16 = first 16 hex of the stored sha256).
-- The login predicates are the same as external_alpha_cohort_slot_login_violations().
WITH
call_fn AS (SELECT p.oid,p.proowner FROM pg_proc p WHERE p.oid='public.external_alpha_cohort_call(jsonb)'::regprocedure),
shas AS (SELECT p.proname,encode(sha256(convert_to(p.prosrc,'UTF8')),'hex') AS sha FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
 WHERE n.nspname='public' AND p.proname IN('external_alpha_cohort_call','external_alpha_cohort_guard')),
hist AS (SELECT encode(sha256(convert_to(string_agg(x,'|' ORDER BY x),'UTF8')),'hex') AS digest,count(*) AS rows FROM (
 SELECT 'c'||to_jsonb(c)::text x FROM external_alpha_cohort c UNION ALL SELECT 'm'||to_jsonb(m)::text FROM external_alpha_cohort_member m
 UNION ALL SELECT 'a'||to_jsonb(a)::text FROM external_alpha_cohort_admission a UNION ALL SELECT 'd'||to_jsonb(d)::text FROM external_alpha_cohort_dispatch d) q),
logins AS (SELECT r.* , r.oid AS roid FROM pg_roles r, call_fn f WHERE has_function_privilege(r.oid,f.oid,'EXECUTE') AND NOT r.rolsuper AND r.oid<>f.proowner
 AND r.rolname NOT LIKE 'pg\_%'),
violations AS (SELECT l.rolname,COALESCE((SELECT array_agg(v ORDER BY v) FROM (
  SELECT 'attributes'::text AS v WHERE l.rolsuper OR l.rolcreaterole OR l.rolcreatedb OR l.rolreplication OR l.rolbypassrls OR NOT l.rolcanlogin
  UNION ALL SELECT 'member:'||r.rolname FROM pg_roles r WHERE r.oid<>l.roid AND pg_has_role(l.roid,r.oid,'MEMBER')
  UNION ALL SELECT 'owns_objects' WHERE EXISTS(SELECT 1 FROM pg_class c WHERE c.relowner=l.roid) OR EXISTS(SELECT 1 FROM pg_proc p WHERE p.proowner=l.roid)
   OR EXISTS(SELECT 1 FROM pg_namespace n WHERE n.nspowner=l.roid) OR EXISTS(SELECT 1 FROM pg_database d WHERE d.datdba=l.roid)
  UNION ALL SELECT 'no_execute_call' WHERE NOT has_function_privilege(l.roid,'public.external_alpha_cohort_call(jsonb)'::regprocedure,'EXECUTE')
  UNION ALL SELECT 'execute:'||p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
   WHERE n.nspname='public' AND p.proname LIKE 'external\_alpha\_%' AND p.proname<>'external_alpha_cohort_call' AND has_function_privilege(l.roid,p.oid,'EXECUTE')
  UNION ALL SELECT 'table:'||c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
   WHERE n.nspname='public' AND c.relname LIKE 'external\_alpha\_%' AND c.relkind IN('r','p','v','m','f') AND has_table_privilege(l.roid,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
  UNION ALL SELECT 'column:'||c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
   WHERE n.nspname='public' AND c.relname LIKE 'external\_alpha\_%' AND c.relkind IN('r','p','v','m','f')
   AND NOT has_table_privilege(l.roid,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') AND has_any_column_privilege(l.roid,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')
  UNION ALL SELECT 'schema_create' WHERE has_schema_privilege(l.roid,'public','CREATE')
  UNION ALL SELECT 'database_create' WHERE has_database_privilege(l.roid,current_database(),'CREATE')) q),'{}'::text[]) AS violations,
 (SELECT count(*) FROM pg_stat_activity s WHERE s.usename=l.rolname) AS connections_now FROM logins l)
SELECT jsonb_pretty(jsonb_build_object(
 'checkedAt',clock_timestamp(),'runAs',current_user,'serverVersion',current_setting('server_version'),
 'callSha256',(SELECT sha FROM shas WHERE proname='external_alpha_cohort_call'),
 'callIs',CASE (SELECT sha FROM shas WHERE proname='external_alpha_cohort_call')
   WHEN '81dd1b5bd5b052e172f3d42297431291dfa509836020128e797dbc8539b890e5' THEN 'chat-only (expected before apply)'
   WHEN '1a206265d805aeed9d8de8775c85a2639f606cf9ccfa03d67a90327ba1636da8' THEN 'slot1-window candidate r2 (expected after apply)'
   WHEN '0201767827e2f3ce2869d2d0db39dd6be6e32998ea8c15e52dfafe3868358752' THEN 'slot1-window candidate r1 (status does not record; upgrade with the r2 transition)' ELSE 'UNEXPECTED' END,
 'guardIsRecovery',(SELECT sha FROM shas WHERE proname='external_alpha_cohort_guard')='cffafe85a62dc4706995d9febe3a36d7725f5b0e4161a30f26cf16d8fbb736be',
 'callOwnerIsRunAs',(SELECT pg_get_userbyid(proowner) FROM call_fn)=current_user,
 'cohortWideExtensionPresent',to_regclass('public.external_alpha_cohort_access_extension') IS NOT NULL
   OR EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='external_alpha_cohort' AND column_name='extended_until'),
 'slotWindowObjectsPresent',to_regclass('public.external_alpha_cohort_slot_window') IS NOT NULL,
 'cohorts',(SELECT jsonb_agg(jsonb_build_object('id8',left(id::text,8),'activatedAt',activated_at,'baseExpiry',activated_at+interval '120 hours','revokedAt',revoked_at)) FROM external_alpha_cohort),
 'members',(SELECT jsonb_agg(jsonb_build_object('slot',slot,'owner8',left(owner_id::text,8),'policy8',left(policy_sha256,8),'credential16',left(credential_sha256,16)) ORDER BY slot) FROM external_alpha_cohort_member),
 'admissionsBySlot',(SELECT jsonb_agg(jsonb_build_object('slot',m.slot,'kind',a.kind,'state',a.state,'count',a.n,'microusd',a.s,'latest',a.latest) ORDER BY m.slot,a.kind,a.state)
   FROM (SELECT cohort_id,owner_id,kind,state,count(*) n,sum(ceiling_microusd) s,max(created_at) latest FROM external_alpha_cohort_admission GROUP BY 1,2,3,4) a
   JOIN external_alpha_cohort_member m ON m.cohort_id=a.cohort_id AND m.owner_id=a.owner_id),
 'unknownAdmissions',(SELECT count(*) FROM external_alpha_cohort_admission WHERE state='UNKNOWN'),
 'unresolvedDispatches',(SELECT count(*) FROM external_alpha_cohort_dispatch WHERE state IN('UNKNOWN','DISPATCHED','RUNNING','FENCED')),
 'historyDigest',(SELECT digest FROM hist),'historyRows',(SELECT rows FROM hist),
 'restrictedLogins',(SELECT jsonb_agg(jsonb_build_object('login',rolname,'violations',violations,'connectionsNow',connections_now) ORDER BY rolname) FROM violations)
)) AS preflight;
