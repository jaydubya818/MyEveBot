-- Owner-opened cohorts for the hosted private beta. Apply AFTER qualification-accounting.sql, on a NEW accounting database only.
--
-- Replaces the per-request operator step (a new accounting database plus a hand-issued charter for each exact request) with ONE
-- operator registration per owner (qdev_owner). The runtime, holding only the owner's accounting credential, may open exactly the
-- cohort derived from an owner-confirmed plan, inside the registered limits and pinned frozen sources. Nothing about spending inside
-- a cohort changes: qdev_cohort_call keeps per-Work ceilings, charge-at-reservation, single-use dispatch and fencing on unknown exposure.
-- An unknown or fenced cohort no longer blocks the owner's NEXT confirmed request; its exposure stays bounded by its own ceilings.
ALTER TABLE qdev_charter DROP CONSTRAINT qdev_charter_singleton_key;
ALTER TABLE qdev_member DROP CONSTRAINT qdev_member_owner_id_key;
ALTER TABLE qdev_member DROP CONSTRAINT qdev_member_credential_sha256_key;
ALTER TABLE qdev_project DROP CONSTRAINT qdev_project_owner_id_key;
ALTER TABLE qdev_project ADD CONSTRAINT qdev_project_cohort_owner_key UNIQUE(cohort_id, owner_id);

-- Operator-registered once per owner; renewal updates valid_until (and source_sha256 when the frozen sources are re-pinned).
CREATE TABLE qdev_owner (
 owner_id uuid PRIMARY KEY,
 credential_sha256 text NOT NULL UNIQUE CHECK(credential_sha256 ~ '^[a-f0-9]{64}$'),
 source_sha256 text NOT NULL CHECK(source_sha256 ~ '^[a-f0-9]{64}$'),
 journey_ceiling_microusd bigint NOT NULL CHECK(journey_ceiling_microusd BETWEEN 1 AND 5200000),
 max_works integer NOT NULL CHECK(max_works BETWEEN 1 AND 4),
 per_work_ceiling_microusd bigint NOT NULL CHECK(per_work_ceiling_microusd BETWEEN 1 AND 1300000),
 valid_until timestamptz NOT NULL,
 revoked_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK(per_work_ceiling_microusd<=journey_ceiling_microusd)
);

-- Opens (or re-reads) exactly the derived cohort of one owner-confirmed plan. Idempotent per cohort id; a different binding is refused.
CREATE FUNCTION qdev_owner_open(p jsonb) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE o qdev_owner%ROWTYPE; n timestamptz; cid uuid; journey bigint; works integer; label text;
BEGIN
 SELECT * INTO o FROM qdev_owner WHERE owner_id=(p->>'ownerId')::uuid
  AND credential_sha256=encode(sha256(convert_to(p->>'credential','UTF8')),'hex') FOR UPDATE;   -- serializes opens per owner
 IF NOT FOUND THEN RAISE EXCEPTION 'QDEV_DENIED'; END IF;
 n=clock_timestamp();
 IF o.revoked_at IS NOT NULL OR n>=o.valid_until THEN RAISE EXCEPTION 'QDEV_OWNER_INACTIVE'; END IF;
 IF p->>'slot' IS DISTINCT FROM 'Q1' OR p->>'cohortId' IS NULL
  OR p->>'policySha256' IS NULL OR p->>'policySha256' !~ '^[a-f0-9]{64}$'
  OR p->>'projectSha256' IS NULL OR p->>'projectSha256' !~ '^[a-f0-9]{64}$'
  OR p->>'journeyCeilingMicrousd' IS NULL OR p->>'journeyCeilingMicrousd' !~ '^[1-9][0-9]{0,9}$'
  OR p->>'maxWorks' IS NULL OR p->>'maxWorks' !~ '^[1-4]$' THEN RAISE EXCEPTION 'QDEV_DENIED'; END IF;
 IF p->>'sourceSha256' IS DISTINCT FROM o.source_sha256 THEN RAISE EXCEPTION 'QDEV_PARENT_BINDING_MISMATCH'; END IF;
 cid=(p->>'cohortId')::uuid; journey=(p->>'journeyCeilingMicrousd')::bigint; works=(p->>'maxWorks')::integer;
 IF journey>o.journey_ceiling_microusd OR works>o.max_works THEN RAISE EXCEPTION 'QDEV_WORK_CEILING_EXCEEDED'; END IF;
 IF EXISTS(SELECT 1 FROM qdev_charter WHERE id=cid) THEN
  IF NOT EXISTS(SELECT 1 FROM qdev_member m JOIN qdev_project pr ON pr.cohort_id=m.cohort_id AND pr.owner_id=m.owner_id
    WHERE m.cohort_id=cid AND m.owner_id=o.owner_id AND m.slot='Q1' AND m.policy_sha256=p->>'policySha256'
     AND pr.project_sha256=p->>'projectSha256' AND pr.source_sha256=o.source_sha256)
  THEN RAISE EXCEPTION 'QDEV_BINDING_CHANGED'; END IF;
  RETURN jsonb_build_object('cohortId',cid,'opened',false);
 END IF;
 -- Concurrency one per owner across cohorts: no new cohort while one of the owner's paid calls is in flight.
 IF EXISTS(SELECT 1 FROM qdev_dispatch d JOIN qdev_work w ON w.id=d.work_id WHERE w.owner_id=o.owner_id AND d.state IN('DISPATCHED','RUNNING'))
 THEN RAISE EXCEPTION 'QDEV_OWNER_BUSY'; END IF;
 label=encode(sha256(convert_to('myeve hosted owner cohort '||cid::text,'UTF8')),'hex');
 INSERT INTO qdev_charter(id,proposal_id,charter_sha256,funding_sha256,hold_disposition_sha256,price_revision_sha256,
   journey_ceiling_microusd,max_works,per_work_ceiling_microusd,concurrency,valid_until,activated_at)
 VALUES(cid,'qdev-20261029-01',label,label,label,label,journey,works,LEAST(o.per_work_ceiling_microusd,journey),1,o.valid_until,n);
 INSERT INTO qdev_member(cohort_id,slot,owner_id,policy_sha256,credential_sha256,paid_works) VALUES(cid,'Q1',o.owner_id,p->>'policySha256',o.credential_sha256,works);
 INSERT INTO qdev_project(id,cohort_id,owner_id,project_sha256,source_sha256) VALUES(gen_random_uuid(),cid,o.owner_id,p->>'projectSha256',o.source_sha256);
 RETURN jsonb_build_object('cohortId',cid,'opened',true);
END $$;
REVOKE ALL ON qdev_owner FROM PUBLIC;
REVOKE ALL ON FUNCTION qdev_owner_open(jsonb) FROM PUBLIC;
