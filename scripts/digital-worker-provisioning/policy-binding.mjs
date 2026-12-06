// Canonical locked policy binding for hosted TESTER installations (MyEveBot #128, Tester 1 defect of 2026-12-05).
// The defect: a prepared policy with the same owner and project but a different cohort/digest passed the owner/project
// check, was published to the provider and derived the capability-witness installation digest, so accounting (app
// singleton, retained allowances, shared ledger member) and capability control (witness) bound different policies.
// Rule: the installed app-DB singleton is canonical. Before staging, publication or any witness enrollment the requested
// policy must equal it (digest, owner, slot, cohort), every retained allowance must carry it, and the witness
// installation digest must be the one derived from it. A fresh installation (no singleton yet) has no retained rows.
import { hash, requireThat } from './workflow.mjs';
import { databaseIdentity, secretFile } from './postgres.mjs';
import { createRequire } from 'node:module';

const app = path => import(new URL('../../apps/eve/lib/' + path, import.meta.url).href);

/** Hosted capability installation digest, exactly as apps/eve/lib/capability-control/runtime.ts derives it. */
export async function capabilityInstallationDigest(manifest, policy) {
  const { digest } = await app('engineering/contract.ts');
  return digest({ schema: 'myeve-hosted-capability-installation/v1', installationId: manifest.installationId, origin: manifest.origin,
    ownerId: policy.ownerId, projectId: policy.projectId, policyDigest: digest(policy), sourceDigest: policy.sourceDigest,
    factoryVersion: policy.factoryVersion, mode: 'APPROVED_NONPRODUCTION' });
}

/** Pure decision. `installed` = { policySha256, policy } | null, `allowancePolicies` = distinct retained digests. */
export async function assertCanonicalPolicy({ manifest, policy, installed, allowancePolicies = [], witnessInstallationDigest }) {
  const { externalAlphaPolicySchema } = await app('external-alpha/policy.ts');
  const { digest } = await app('engineering/contract.ts');
  const requested = externalAlphaPolicySchema.parse(policy), requestedSha = digest(requested);
  requireThat(requested.ownerId === manifest.ownerId && requested.projectId === manifest.projectId, 'TESTER_POLICY_MISMATCH');
  if (installed) {
    const canonical = externalAlphaPolicySchema.parse(installed.policy);
    requireThat(digest(canonical) === installed.policySha256, 'TESTER_INSTALLED_POLICY_CORRUPT');
    requireThat(requestedSha === installed.policySha256 && requested.ownerId === canonical.ownerId && requested.slot === canonical.slot
      && requested.cohortId === canonical.cohortId, 'TESTER_POLICY_NOT_INSTALLED_POLICY');
  } else requireThat(allowancePolicies.length === 0, 'TESTER_RETAINED_ROWS_WITHOUT_INSTALLED_POLICY');
  requireThat(allowancePolicies.every(sha => sha === requestedSha), 'TESTER_POLICY_ALLOWANCE_MISMATCH');
  const installationDigest = await capabilityInstallationDigest(manifest, requested);
  if (witnessInstallationDigest !== undefined)
    requireThat(witnessInstallationDigest === installationDigest, 'TESTER_WITNESS_BINDING_MISMATCH');
  return { policySha256: requestedSha, cohortId: requested.cohortId, installationDigest, evidenceDigest: hash([requestedSha, installationDigest, allowancePolicies]) };
}

/** Read-only lookup on the already verified installation database (runtime role: SELECT only on these relations). */
export async function readInstalledPolicy(urlFile, expectedIdentity) {
  const url = await secretFile(urlFile);
  requireThat(databaseIdentity(url) === expectedIdentity, 'APP_DATABASE_IDENTITY_MISMATCH');
  const pg = createRequire(import.meta.url)('pg');
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 30000 });
  await client.connect();
  try {
    await client.query('BEGIN READ ONLY');
    const present = (await client.query("SELECT to_regclass('public.external_alpha_policy') IS NOT NULL AS p")).rows[0].p;
    if (!present) return { installed: null, allowancePolicies: [] };
    const [row] = (await client.query('SELECT policy_sha256, policy FROM external_alpha_policy WHERE singleton')).rows;
    const allowancePolicies = (await client.query('SELECT DISTINCT policy_sha256 FROM external_alpha_allowance ORDER BY 1')).rows.map(r => r.policy_sha256);
    return { installed: row ? { policySha256: row.policy_sha256, policy: row.policy } : null, allowancePolicies };
  } finally { await client.query('ROLLBACK').catch(() => {}); await client.end(); }
}
