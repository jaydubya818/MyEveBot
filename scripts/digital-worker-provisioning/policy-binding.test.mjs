// Regression for the Tester 1 defect (MyEveBot #128 7463830464): same owner/project, different cohort/digest.
// Run: node --import tsx --test scripts/digital-worker-provisioning/policy-binding.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { assertCanonicalPolicy, capabilityInstallationDigest } from './policy-binding.mjs';

const { externalAlphaLimits } = await import(new URL('../../apps/eve/lib/external-alpha/policy.ts', import.meta.url).href);
const { digest } = await import(new URL('../../apps/eve/lib/engineering/contract.ts', import.meta.url).href);
const ownerId = randomUUID(), projectId = 'prj_policyBindingFixture';
const manifest = { installationId: 'tester-1', role: 'TESTER', ownerId, projectId, origin: 'https://myeve-alpha-tester-1.vercel.app' };
const sentinel = s => digest(s).slice(0, 64);
const policy = (cohortId, label) => ({ version: 1, kind: 'TWO_EXTERNAL_OWNERS_V1', cohortId, slot: '1', ownerId, projectId,
  clientId: 'external-alpha-' + sentinel('client' + label).slice(0, 32), repository: 'fixture/myeve-alpha-workspace-01',
  baseSha: sentinel('base' + label).slice(0, 40), treeSha: sentinel('tree' + label).slice(0, 40), workspacePolicy: 'ISOLATED_WORKSPACE_V1',
  dayBoundary: 'UTC_MIDNIGHT', model: 'openai/gpt-5.4-mini', provider: 'vercel-ai-gateway/openai', sourceDigest: sentinel('source' + label),
  factoryVersion: sentinel('factory' + label), limits: { ...externalAlphaLimits }, publication: false, automaticRepair: false, fallback: false });
const installedPolicy = policy(randomUUID(), 'installed-oct21'), preparedPolicy = policy(randomUUID(), 'prepared-oct22');
const installed = { policySha256: digest(installedPolicy), policy: installedPolicy };
const reorder = p => Object.fromEntries(Object.entries(p).reverse());

test('Tester 1 defect: a prepared policy with the same owner/project but another cohort/digest is refused before staging', async () => {
  assert.equal(preparedPolicy.ownerId, installedPolicy.ownerId); assert.equal(preparedPolicy.projectId, installedPolicy.projectId);
  assert.notEqual(digest(preparedPolicy), installed.policySha256);
  await assert.rejects(assertCanonicalPolicy({ manifest, policy: preparedPolicy, installed, allowancePolicies: [installed.policySha256],
    witnessInstallationDigest: await capabilityInstallationDigest(manifest, preparedPolicy) }), /TESTER_POLICY_NOT_INSTALLED_POLICY/);
});
test('a witness installation digest derived from any other policy is refused (no irreversible enrollment from a stale input)', async () => {
  await assert.rejects(assertCanonicalPolicy({ manifest, policy: installedPolicy, installed, allowancePolicies: [installed.policySha256],
    witnessInstallationDigest: await capabilityInstallationDigest(manifest, preparedPolicy) }), /TESTER_WITNESS_BINDING_MISMATCH/);
});
test('retained allowances under another policy, or without an installed singleton, are refused', async () => {
  await assert.rejects(assertCanonicalPolicy({ manifest, policy: installedPolicy, installed, allowancePolicies: [installed.policySha256, digest(preparedPolicy)] }),
    /TESTER_POLICY_ALLOWANCE_MISMATCH/);
  await assert.rejects(assertCanonicalPolicy({ manifest, policy: preparedPolicy, installed: null, allowancePolicies: [installed.policySha256] }),
    /TESTER_RETAINED_ROWS_WITHOUT_INSTALLED_POLICY/);
});
test('owner/project still bind, and a corrupt singleton is refused', async () => {
  await assert.rejects(assertCanonicalPolicy({ manifest: { ...manifest, ownerId: randomUUID() }, policy: installedPolicy, installed }), /TESTER_POLICY_MISMATCH/);
  await assert.rejects(assertCanonicalPolicy({ manifest, policy: installedPolicy, installed: { ...installed, policySha256: digest(preparedPolicy) } }),
    /TESTER_INSTALLED_POLICY_CORRUPT/);
});
test('the canonical policy passes whatever its key order, and returns the digests every system must share', async () => {
  const witnessInstallationDigest = await capabilityInstallationDigest(manifest, installedPolicy);
  const r = await assertCanonicalPolicy({ manifest, policy: reorder(installedPolicy), installed: { ...installed, policy: reorder(installedPolicy) },
    allowancePolicies: [installed.policySha256], witnessInstallationDigest });
  assert.deepEqual([r.policySha256, r.cohortId, r.installationDigest], [installed.policySha256, installedPolicy.cohortId, witnessInstallationDigest]);
});
test('a fresh installation (no singleton, no retained rows) binds the requested policy', async () => {
  const r = await assertCanonicalPolicy({ manifest, policy: preparedPolicy, installed: null, allowancePolicies: [],
    witnessInstallationDigest: await capabilityInstallationDigest(manifest, preparedPolicy) });
  assert.equal(r.policySha256, digest(preparedPolicy));
});
