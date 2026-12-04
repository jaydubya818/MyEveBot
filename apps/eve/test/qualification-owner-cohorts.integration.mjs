/** Owner-opened cohorts (owner-cohorts.sql) over a disposable localhost PostgreSQL. No real owner, provider, Factory or spend.
 * Run: MYEVE_ISOLATED_COHORT_TEST_DATABASE=postgres://postgres@127.0.0.1:PORT/postgres node --import tsx --test apps/eve/test/qualification-owner-cohorts.integration.mjs */
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID,createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import pg from 'pg';
import {QualificationAccounting} from '../lib/external-alpha/qualification-accounting.ts';

const connection=process.env.MYEVE_ISOLATED_COHORT_TEST_DATABASE;
assert(connection,'Dedicated localhost PostgreSQL fixture URL required; never use DATABASE_URL');
const root=new URL(connection);
assert(['localhost','127.0.0.1'].includes(root.hostname)&&root.pathname==='/postgres','Dedicated localhost admin database required');
const h=t=>createHash('sha256').update(String(t)).digest('hex');
const suffix=randomBytes(6).toString('hex'),secret=randomBytes(24).toString('hex');
const name='myeve_qdev_oc_'+suffix,role='qdev_oc_'+suffix;
const base=await readFile(new URL('../lib/external-alpha/qualification-accounting.sql',import.meta.url),'utf8');
const owner=await readFile(new URL('../lib/external-alpha/owner-cohorts.sql',import.meta.url),'utf8');
const admin=new pg.Client({connectionString:connection});await admin.connect();
await admin.query("CREATE ROLE "+role+" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD '"+secret+"'");
await admin.query('CREATE DATABASE '+name);await admin.query('REVOKE CONNECT ON DATABASE '+name+' FROM PUBLIC');await admin.query('GRANT CONNECT ON DATABASE '+name+' TO '+role);
const at=(user)=>{const u=new URL(root);u.pathname='/'+name;if(user){u.username=user;u.password=secret;}return u.href;};
const db=new pg.Client({connectionString:at()});await db.connect();
await db.query(base);await db.query(owner);
await db.query('GRANT USAGE ON SCHEMA public TO '+role);
await db.query('GRANT EXECUTE ON FUNCTION qdev_cohort_call(jsonb) TO '+role);await db.query('GRANT EXECUTE ON FUNCTION qdev_owner_open(jsonb) TO '+role);
const rt=new pg.Client({connectionString:at(role)});await rt.connect();
const adapter={query:async(q,p)=>(await rt.query(q,p)).rows};
const ownerId=randomUUID(),credential=randomBytes(32).toString('hex'),source=h('frozen sources');
await db.query(`INSERT INTO qdev_owner(owner_id,credential_sha256,source_sha256,journey_ceiling_microusd,max_works,per_work_ceiling_microusd,valid_until)
 VALUES($1,$2,$3,5200000,4,1300000,clock_timestamp()+interval '1 hour')`,[ownerId,h(credential),source]);
/** One owner-confirmed request: its own cohort id (derived from the plan in production) and project digest. */
const request=(label,{cred=credential,src=source}={})=>new QualificationAccounting(adapter,cred,{cohortId:randomUUID(),ownerId,slot:'Q1'},{projectSha256:h('project '+label),sourceSha256:src});
const JOURNEY={journeyCeilingMicrousd:5200000,maxWorks:4};
const refused=async(promise,code)=>{await assert.rejects(promise,e=>e.message===code,'expected '+code);};

try{
 await test('repeat usage: two different confirmed requests each open their own active cohort with no operator step',async()=>{
  const a=request('a'),b=request('b');
  assert.equal((await a.open(JOURNEY)).opened,true);
  assert.equal((await a.status()).state,'active');
  assert.equal((await b.open(JOURNEY)).opened,true);
  assert.equal((await b.status()).state,'active');
  const wa=await a.reserveWork({bindingId:'a-s1',requestSha256:h('req a'),ceilingMicrousd:1300000});
  const wb=await b.reserveWork({bindingId:'b-s1',requestSha256:h('req b'),ceilingMicrousd:1300000});
  assert.notEqual(wa.cohort_id,wb.cohort_id);
  assert.equal((await db.query('SELECT count(*)::int n FROM qdev_charter')).rows[0].n,2);
 });
 await test('re-opening the same plan is idempotent; a changed binding for the same cohort is refused',async()=>{
  const a=request('idem');
  assert.equal((await a.open(JOURNEY)).opened,true);
  assert.equal((await a.open(JOURNEY)).opened,false);
  const changed=new QualificationAccounting(adapter,credential,{cohortId:(await a.open(JOURNEY)).cohortId,ownerId,slot:'Q1'},{projectSha256:h('other project'),sourceSha256:source});
  await refused(changed.open(JOURNEY),'QDEV_BINDING_CHANGED');
 });
 await test('the runtime cannot exceed the registration: wrong credential, unpinned sources, larger ceilings',async()=>{
  await refused(request('cred',{cred:randomBytes(32).toString('hex')}).open(JOURNEY),'QDEV_DENIED');
  await refused(request('src',{src:h('unapproved sources')}).open(JOURNEY),'QDEV_PARENT_BINDING_MISMATCH');
  await refused(request('big').open({journeyCeilingMicrousd:5200001,maxWorks:4}),'QDEV_WORK_CEILING_EXCEEDED');
  const unopened=request('unopened');
  await refused(unopened.reserveWork({bindingId:'u-s1',requestSha256:h('u'),ceilingMicrousd:1300000}),'QDEV_DENIED');
 });
 await test('concurrency one per owner: no new cohort while a paid call is in flight; an unknown cohort does not block the next request',async()=>{
  const a=request('busy');await a.open(JOURNEY);
  const w=await a.reserveWork({bindingId:'busy-s1',requestSha256:h('busy'),ceilingMicrousd:1300000});
  const allowance=randomUUID();await a.bind(w,allowance);
  await a.dispatch(w,allowance,'busy-s1-op1','CODING',600000);
  await refused(request('blocked').open(JOURNEY),'QDEV_OWNER_BUSY');
  await a.fence(w);                                   // lost acknowledgment: exposure stays charged, cohort a is fenced
  assert.equal((await a.status()).state,'paused');
  const next=request('after-unknown');
  assert.equal((await next.open(JOURNEY)).opened,true);
  assert.equal((await next.status()).state,'active');
  await refused(a.reserveWork({bindingId:'busy-s2',requestSha256:h('busy'),ceilingMicrousd:1300000}),'QDEV_FENCED');
 });
 await test('expired or revoked registration stops new cohorts; renewal restores them',async()=>{
  await db.query("UPDATE qdev_owner SET valid_until=clock_timestamp()-interval '1 second' WHERE owner_id=$1",[ownerId]);
  await refused(request('expired').open(JOURNEY),'QDEV_OWNER_INACTIVE');
  await db.query("UPDATE qdev_owner SET valid_until=clock_timestamp()+interval '1 hour',revoked_at=clock_timestamp() WHERE owner_id=$1",[ownerId]);
  await refused(request('revoked').open(JOURNEY),'QDEV_OWNER_INACTIVE');
  await db.query('UPDATE qdev_owner SET revoked_at=NULL WHERE owner_id=$1',[ownerId]);
  assert.equal((await request('renewed').open(JOURNEY)).opened,true);
 });
 await test('the runtime role holds no table privileges: it cannot read the registration or insert a charter',async()=>{
  await assert.rejects(rt.query('SELECT * FROM qdev_owner'),/permission denied/);
  await assert.rejects(rt.query("INSERT INTO qdev_charter(id) VALUES(gen_random_uuid())"),/permission denied/);
 });
}finally{
 await rt.end();await db.end();
 await admin.query('DROP DATABASE IF EXISTS '+name+' WITH (FORCE)');await admin.query('DROP ROLE IF EXISTS '+role);await admin.end();
}
