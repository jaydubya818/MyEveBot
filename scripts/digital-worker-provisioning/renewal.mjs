// Authorized hosted-access renewal as a versioned configuration revision (MyEveBot #128 7465524877).
// A renewal never widens authority. It moves only time windows and the identities that cannot be extended in place:
//  - MissionControl caps one connection at 7 days and has no extend, so each renewal binds a NEW connection id;
//  - a witness enrollment is immutable, so a replacement names ONE new store (same epoch, later expiry);
//  - Relay never extends a workload, so a renewal generation issues the next one.
// Windows: everything that names the MissionControl connection ends at that connection's expiry (C). Independently
// authorized windows (price, keys, Relay Passport/workload, capability evidence, accounting, witness) end at the
// approved cutoff (F) on the renewal that sets them, so later renewals only re-bind the connection.
import { hash, requireThat } from './workflow.mjs';

export const MAX_CONNECTION_MS = 7 * 24 * 3600 * 1000;

/** The requested connection expiry: the 7-day cap less one minute, never past the approved cutoff. */
export function plannedConnectionExpiry(now, cutoff) {
  const F = Date.parse(cutoff);
  requireThat(Number.isFinite(F) && F > now && new Date(F).toISOString() === cutoff, 'RENEWAL_CUTOFF_INVALID');
  return Math.min(now + MAX_CONNECTION_MS - 60000, F);
}

/** Second-precision window bound to the connection, as tester-config derived the original one. */
export function connectionWindow(connectionExpiresAt, cutoff, now = Date.now()) {
  requireThat(Number.isSafeInteger(connectionExpiresAt) && connectionExpiresAt > now && connectionExpiresAt <= now + MAX_CONNECTION_MS &&
    connectionExpiresAt <= Date.parse(cutoff), 'RENEWAL_CONNECTION_WINDOW_INVALID');
  const ms = Math.floor(connectionExpiresAt / 1000) * 1000;
  return { ms, iso: new Date(ms).toISOString() };
}

const flatten = (value, path = '', out = {}) => {
  if (Array.isArray(value)) { out[path + '.length'] = value.length; value.forEach((v, i) => flatten(v, `${path}[${i}]`, out)); }
  else if (value && typeof value === 'object') { const keys = Object.keys(value); if (!keys.length) out[path] = '{}'; for (const k of keys) flatten(value[k], path ? `${path}.${k}` : k, out); }
  else out[path] = value;
  return out;
};
// Everything else (identity, limits, ports, sources, authority, capabilities, destinations, keys, peers) must be byte-identical.
const ALLOWED = [
  /^manifest\.resources\.(mcConnection|witnessDatabase)$/, /^manifest\.rollbackDeploymentId$/, /^registry\[0\]\.resources\.(mcConnection|witnessDatabase)$/,
  /^stateDirectory$/, /^snapshot\.directory$/, /^snapshot\.restoreDatabases\.app\.(identity|urlFile)$/, /^publication\.previousEnvironmentFile$/,
  /^isolation\.witness\.(identity|runtimeUrlFile|runtimeRole)$/, /^witness\.(adminUrlFile|qualificationFile)$/, /^environment\.stagePath$/,
  /^environment\.files\.(profile|bundle|runtime|enrollment|mcLease|relayToken|witnessRuntimeUrl|witnessEnrollment|witnessQualificationDigest)$/,
  /^missioncontrol\.(authorizedUntil|previousEnrollmentDigest)$/, /^missioncontrol\.resultPins\.(sourceDigest|configurationDigest|profileHash|verifierPolicySha256)$/,
  /^generation\.(authorizedUntil|enrollmentRevision|pinsFile|factoryPublicFile|priceCardFile|keyNotAfter)$/,
  /^generation\.qualification\.spendReview\.(expiresAt|factoryVersion|pricing\.(revision|validUntil))$/, /^generation\.spendPlan\.pricingRevision$/,
  /^generation\.enrollmentTemplate\.(connectionId|revision|activeFrom|expiresAt)$/, /^generation\.enrollmentTemplate\.permitKeys\[\d+\]\.(activeFrom|notAfter)$/,
  /^generation\.(mcLeaseTemplate|relayEnrollment)\.(connectionId|workloadId|expiresAt)$/,
  /^relay\.(authorizedUntil|workloadGeneration|allowPassportRenewal|workloadKeyFile|bootstrapSecretFile|bootstrapRecordFile|stateFile|enrollmentFile|mcLeaseTemplateFile)$/,
  /^capability\.(authorizedUntil|evidence\.expiresAt)$/, /^accounting\.validUntil$/, /^mac\.verifier\.profileFile$/,
];
export function renewalDiff(before, after) {
  const a = flatten(before), b = flatten(after), changed = [];
  for (const path of new Set([...Object.keys(a), ...Object.keys(b)])) if (hash(a[path] ?? null) !== hash(b[path] ?? null)) changed.push(path);
  return changed.sort();
}
export function assertRenewalDiff(before, after) {
  const changed = renewalDiff(before, after), refused = changed.filter(p => !ALLOWED.some(r => r.test(p)));
  requireThat(refused.length === 0, 'RENEWAL_AUTHORITY_CHANGE_REFUSED');
  return changed;
}

/**
 * Pure revision of a provisioning configuration. `r`:
 *   revision (>= 2), now, cutoff (F, ISO), connection { id, expiresAt (ms) }, rollbackDeploymentId, stateDirectory,
 *   previousEnvironmentFile, previousEnrollmentDigest, snapshot { directory, identity, urlFile }, generated { profile, bundle, runtime,
 *   enrollment, mcLease, pins }, verifierProfileFile, factoryPublicFile, priceCard { file, revision, validUntil } | null (keep),
 *   independent: true when this renewal moves the independently authorized windows to F,
 *   relay { generation, workloadKeyFile, bootstrapSecretFile, bootstrapRecordFile, stateFile, enrollmentFile, mcLeaseTemplateFile, tokenFile,
 *           enrollment?, mcLeaseTemplate? }, witness { identity, adminUrlFile, runtimeUrlFile, runtimeRole, enrollmentFile, qualificationFile,
 *           qualificationDigestFile } | null (keep), factory { factoryVersion } | null, resultPins? (filled after generation).
 */
export function reviseConfiguration(before, r) {
  requireThat(Number.isSafeInteger(r.revision) && r.revision >= 2 && r.revision === before.generation.enrollmentRevision + 1, 'RENEWAL_REVISION_REQUIRED');
  requireThat(/^[a-z0-9]{32}$/.test(r.connection?.id ?? '') && r.connection.id !== before.manifest.resources.mcConnection, 'RENEWAL_NEW_CONNECTION_REQUIRED');
  const C = connectionWindow(r.connection.expiresAt, r.cutoff, r.now), F = r.cutoff;
  const c = structuredClone(before), m = c.manifest, own = c.registry.find(e => e.installationId === m.installationId);
  m.resources.mcConnection = own.resources.mcConnection = r.connection.id;
  m.rollbackDeploymentId = r.rollbackDeploymentId;
  Object.assign(c, { stateDirectory: r.stateDirectory });
  c.snapshot.directory = r.snapshot.directory; c.snapshot.restoreDatabases.app = { identity: r.snapshot.identity, urlFile: r.snapshot.urlFile };
  c.publication.previousEnvironmentFile = r.previousEnvironmentFile;
  c.environment.stagePath = r.stateDirectory + '/environment-stage.json';
  for (const k of ['profile', 'bundle', 'runtime', 'enrollment', 'mcLease']) c.environment.files[k] = r.generated[k];
  if (r.witness) {
    requireThat(r.witness.identity !== before.manifest.resources.witnessDatabase && r.witness.identity !== m.resources.appDatabase, 'RENEWAL_WITNESS_STORE_MUST_BE_NEW');
    m.resources.witnessDatabase = own.resources.witnessDatabase = r.witness.identity;
    Object.assign(c.isolation.witness, { identity: r.witness.identity, runtimeUrlFile: r.witness.runtimeUrlFile, runtimeRole: r.witness.runtimeRole });
    Object.assign(c.witness, { adminUrlFile: r.witness.adminUrlFile, qualificationFile: r.witness.qualificationFile });
    Object.assign(c.environment.files, { witnessRuntimeUrl: r.witness.runtimeUrlFile, witnessEnrollment: r.witness.enrollmentFile,
      witnessQualificationDigest: r.witness.qualificationDigestFile });
  }
  // Connection-scoped: MissionControl enrollment/lease/permit keys, generated bundle and runtime qualification.
  c.missioncontrol.authorizedUntil = C.iso; c.missioncontrol.previousEnrollmentDigest = r.previousEnrollmentDigest;
  const g = c.generation;
  Object.assign(g, { authorizedUntil: C.iso, enrollmentRevision: r.revision, pinsFile: r.generated.pins, factoryPublicFile: r.factoryPublicFile });
  const activeFrom = r.now - 60000;
  Object.assign(g.enrollmentTemplate, { connectionId: r.connection.id, revision: r.revision, activeFrom, expiresAt: C.ms });
  g.enrollmentTemplate.permitKeys = g.enrollmentTemplate.permitKeys.map(k => ({ ...k, activeFrom, notAfter: C.ms }));
  // Independently authorized: moved to F once; a later renewal keeps them (they already outlive every connection up to F).
  if (r.independent) {
    requireThat(r.priceCard && r.factory, 'RENEWAL_INDEPENDENT_INPUTS_REQUIRED');
    Object.assign(g, { priceCardFile: r.priceCard.file, keyNotAfter: F });
    Object.assign(g.qualification.spendReview, { expiresAt: F, factoryVersion: r.factory.factoryVersion });
    Object.assign(g.qualification.spendReview.pricing, { revision: r.priceCard.revision, validUntil: new Date(r.priceCard.validUntil).toISOString() });
    g.spendPlan.pricingRevision = r.priceCard.revision;
    c.relay.authorizedUntil = F; c.capability.authorizedUntil = F; c.capability.evidence.expiresAt = F; c.accounting.validUntil = F;
  } else if (r.factory) g.qualification.spendReview.factoryVersion = r.factory.factoryVersion;
  for (const window of [g.keyNotAfter, g.qualification.spendReview.expiresAt, c.relay.authorizedUntil, c.capability.authorizedUntil, c.accounting.validUntil])
    requireThat(Date.parse(window) >= C.ms && Date.parse(window) <= Date.parse(F), 'RENEWAL_INDEPENDENT_WINDOW_INVALID');
  Object.assign(c.relay, { workloadGeneration: r.relay.generation, allowPassportRenewal: true, workloadKeyFile: r.relay.workloadKeyFile,
    bootstrapSecretFile: r.relay.bootstrapSecretFile, bootstrapRecordFile: r.relay.bootstrapRecordFile, stateFile: r.relay.stateFile,
    enrollmentFile: r.relay.enrollmentFile, mcLeaseTemplateFile: r.relay.mcLeaseTemplateFile });
  c.environment.files.relayToken = r.relay.tokenFile;
  for (const [key, value] of [['relayEnrollment', r.relay.enrollment], ['mcLeaseTemplate', r.relay.mcLeaseTemplate]]) {
    if (!value) { g[key] = { ...g[key], connectionId: r.connection.id }; continue; }
    requireThat(value.connectionId === r.connection.id && value.installationId === m.installationId && value.agentId === m.resources.relayAgent &&
      Number.isSafeInteger(value.expiresAt) && value.expiresAt >= C.ms && value.expiresAt <= Date.parse(c.relay.authorizedUntil), 'RENEWAL_RELAY_ENROLLMENT_MISMATCH');
    const { connectionId: _c, workloadId: _w, expiresAt: _e, ...rest } = value, { connectionId: _c0, workloadId: _w0, expiresAt: _e0, ...kept } = g[key];
    requireThat(hash(rest) === hash(kept), 'RENEWAL_RELAY_ENROLLMENT_MISMATCH');
    g[key] = { ...g[key], connectionId: value.connectionId, workloadId: value.workloadId, expiresAt: value.expiresAt };
  }
  c.mac.verifier.profileFile = r.verifierProfileFile;
  if (r.resultPins) Object.assign(c.missioncontrol.resultPins, r.resultPins);
  assertRenewalDiff(before, c);
  return c;
}
