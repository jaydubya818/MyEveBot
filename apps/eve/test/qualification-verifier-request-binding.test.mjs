import test from 'node:test';
import assert from 'node:assert/strict';
import { authenticateRequestBinding } from '../lib/qualification/verifier-request-binding.ts';
import { digest } from '../lib/engineering/contract.ts';
import { requestFixture } from './verifier-request-fixture.mjs';
import { verifyMacBuildJob } from '../lib/qualification/hosted-mac-job.ts';

for(const [name,timing,code] of [
  ['Factory finishes 10s before execution deadline and packaging 90s after it',{factoryOffsetMs:590000,buildOffsetMs:690000},null],
  ['Factory finishes after the execution window',{factoryOffsetMs:600001,buildOffsetMs:690000},'QDEV_REQUEST_EXECUTION_DEADLINE'],
  ['packaging exceeds 10 minutes after the Factory Result',{factoryOffsetMs:60000,buildOffsetMs:660001},'QDEV_REQUEST_BUILD_DEADLINE'],
  ['packaging claims to precede the Factory Result',{factoryOffsetMs:60000,buildOffsetMs:59000},'QDEV_REQUEST_BUILD_DEADLINE'],
]) test(name,async()=>{
  const f=await requestFixture(undefined,undefined,undefined,timing);
  try {
    const check=()=>authenticateRequestBinding(f.pins,f.evidence,f.candidate,'handoff',f.artifact,f.now);
    if(code)await assert.rejects(check(),new RegExp(code));
    else {
      assert.equal((await check()).requestSha256,f.derived.requestSha256);
      const trust={installationId:f.pins.hosted.installationId,ownerId:f.pins.hosted.ownerId,resultKeys:f.pins.resultKeys,lockSha256:f.pins.hosted.build.lockSha256,buildProfileDigest:f.pins.hosted.build.buildProfileDigest};
      assert(verifyMacBuildJob(f.evidence.build.request,trust,Date.parse(f.builtAt)).claimKey);
      assert.throws(()=>verifyMacBuildJob(f.evidence.build.request,trust,Date.parse(f.factory.manifest.issuedAt)+600001),/MAC_JOB_EXPIRED/);
    }
  } finally {await f.cleanup();}
});

for(const installationId of ['tester-1','tester-2']) test(installationId+' accepts only its own signed Work and refuses another installation', async()=>{
  const f=await requestFixture(undefined,undefined,{role:'TESTER',ownerId:installationId+'-owner',installationId});
  const foreign=await requestFixture();
  try {
    assert.equal((await authenticateRequestBinding(f.pins,f.evidence,f.candidate,'handoff',f.artifact,f.now)).requestSha256,f.derived.requestSha256);
    await assert.rejects(authenticateRequestBinding(f.pins,foreign.evidence,foreign.candidate,'handoff',foreign.artifact,f.now));
    f.pins.hosted.installationId='tester-3';f.pins.enrollment.installationId='tester-3';
    await assert.rejects(authenticateRequestBinding(f.pins,f.evidence,f.candidate,'handoff',f.artifact,f.now),/QDEV_REQUEST_INSTALLATION/);
  } finally {await f.cleanup();await foreign.cleanup();}
});

test('an expired permit authenticates historical admission for the exact pinned request and completed signed build, without granting execution', async () => {
  const f = await requestFixture();
  try {
    assert(f.evidence.permit.document.expiresAt < f.now);
    const a = await authenticateRequestBinding(f.pins, f.evidence, f.candidate, 'handoff', f.artifact, f.now);
    assert.deepEqual(await authenticateRequestBinding(f.pins, f.evidence, f.candidate, 'staging', undefined, f.now), a, 'an upload retry uses historical signed evidence, not a fabricated completion time');
    assert.equal(a.requestSha256, f.derived.requestSha256); assert.deepEqual(a.expected, { ...f.derived.binding, protectedSpecificationSha256: f.derived.project.protectedSpecificationSha256 });
    assert.deepEqual(await authenticateRequestBinding(f.pins, f.evidence, f.candidate, 'handoff', f.artifact, f.now), a);
  } finally { await f.cleanup(); }
});
test('a final stage built on the previous stage candidate authenticates; its input is bound by the signed Factory Result', async () => {
  const f = await requestFixture(undefined, undefined, undefined, { templateInput: { commit: '7'.repeat(40), tree: '8'.repeat(40) } });
  try {
    assert.notEqual(f.pins.bundle.template.installation.inputCommit, f.evidence.build.request.binding.inputCommit);
    const a = await authenticateRequestBinding(f.pins, f.evidence, f.candidate, 'handoff', f.artifact, f.now);
    assert.equal(a.requestSha256, f.derived.requestSha256);
  } finally { await f.cleanup(); }
});
test('a no-change final stage (candidate == its signed input, the prior stage candidate) authenticates for the build and verifier', async () => {
  const f = await requestFixture(undefined, undefined, undefined, { templateInput: { commit: '7'.repeat(40), tree: '8'.repeat(40) }, noChange: true });
  try {
    const b = f.evidence.build.request.binding;
    assert.equal(f.candidate.commit, b.inputCommit); assert.equal(f.candidate.tree, b.inputTree);
    const a = await authenticateRequestBinding(f.pins, f.evidence, f.candidate, 'handoff', f.artifact, f.now);
    assert.equal(a.requestSha256, f.derived.requestSha256);
  } finally { await f.cleanup(); }
});
for (const [name, mutate] of [
  ['wrong permit signature', f => { f.evidence.permit.signature = 'A'.repeat(86); }],
  ['tampered Work tuple material', f => { f.evidence.tupleMaterial.objective += ' extra'; }],
  ['a permit for another Work', f => { f.permit.document.work.id = 'another-work'; f.resign(); }],
  ['foreign installation', f => { f.evidence.currentEnrollment.installationId = 'other'; }],
  ['revoked MC key', f => { f.evidence.currentEnrollment.permitKeys[0].revokedAt = f.now - 1; }],
  ['revoked enrollment', f => { f.evidence.currentEnrollment.revokedAt = f.now - 1; }],
  ['recorded permit revocation', f => { f.evidence.revoked = true; }],
  ['a receipt outside the permit window', f => { f.permit.document.expiresAt = f.permit.now - 1; f.resign(); }],
  ['a Factory Result after its approved duration', f => { f.permit.document.admission.maxDurationSeconds = 59; f.evidence.work.maxDurationSeconds = 59; f.evidence.tupleMaterial.maxDurationSeconds = 59;
    f.permit.document.work.tupleSha256 = digest(f.evidence.tupleMaterial); f.resign(); }],
  ['candidate not bound to the retained build', f => { f.evidence.build.request.binding.workId = 'another-work'; }],
  ['unverified build', f => { f.evidence.build.state = 'REQUESTED'; }],
  ['a build input that differs from the signed Factory Result', f => { f.evidence.build.request.binding.inputCommit = '9'.repeat(40); }],
]) test('refuses ' + name + ' before producing a verdict', async () => {
  const f = await requestFixture();
  try { mutate(f); await assert.rejects(authenticateRequestBinding(f.pins, f.evidence, f.candidate, 'handoff', f.artifact, f.now)); }
  finally { await f.cleanup(); }
});
