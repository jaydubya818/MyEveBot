import test from 'node:test';
import assert from 'node:assert/strict';
import { authenticateRequestBinding } from '../lib/qualification/verifier-request-binding.ts';
import { digest } from '../lib/engineering/contract.ts';
import { requestFixture } from './verifier-request-fixture.mjs';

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
for (const [name, mutate] of [
  ['wrong permit signature', f => { f.evidence.permit.signature = 'A'.repeat(86); }],
  ['tampered Work tuple material', f => { f.evidence.tupleMaterial.objective += ' extra'; }],
  ['a permit for another Work', f => { f.permit.document.work.id = 'another-work'; f.resign(); }],
  ['foreign installation', f => { f.evidence.currentEnrollment.installationId = 'other'; }],
  ['revoked MC key', f => { f.evidence.currentEnrollment.permitKeys[0].revokedAt = f.now - 1; }],
  ['revoked enrollment', f => { f.evidence.currentEnrollment.revokedAt = f.now - 1; }],
  ['recorded permit revocation', f => { f.evidence.revoked = true; }],
  ['a receipt outside the permit window', f => { f.permit.document.expiresAt = f.permit.now - 1; f.resign(); }],
  ['a build after its approved duration', f => { f.permit.document.admission.maxDurationSeconds = 60; f.evidence.work.maxDurationSeconds = 60; f.evidence.tupleMaterial.maxDurationSeconds = 60;
    f.permit.document.work.tupleSha256 = digest(f.evidence.tupleMaterial); f.resign(); }],
  ['candidate not bound to the retained build', f => { f.evidence.build.request.binding.workId = 'another-work'; }],
  ['unverified build', f => { f.evidence.build.state = 'REQUESTED'; }],
]) test('refuses ' + name + ' before producing a verdict', async () => {
  const f = await requestFixture();
  try { mutate(f); await assert.rejects(authenticateRequestBinding(f.pins, f.evidence, f.candidate, 'handoff', f.artifact, f.now)); }
  finally { await f.cleanup(); }
});
