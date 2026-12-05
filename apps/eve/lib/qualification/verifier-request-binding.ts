import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { digest } from '../engineering/contract.ts';
import type { FactoryRuntime } from '../engineering/factory-routing.ts';
import type { Work } from '../engineering/types.ts';
import type { ResultKey } from '../engineering/factory-producer-protocol.ts';
import { ownerFactoryWorkMaterial } from '../missioncontrol/owner-factory-binding.ts';
import { admissionEnvelopeSchema, executionPermitEnvelopeSchema, ownerEnrollmentSchema, verifyExecutionPermit, verifyAdmissionReceipt,
  type OwnerEnrollment } from '../missioncontrol/execution-permit.ts';
import { StaticArtifactCandidate } from '../../../../packages/myapps/src/static-artifact.ts';
import { MAC_BUILD_WINDOW_MS, verifyStaticBuildClaim } from '../../../../packages/myapps/src/static-build-claim.ts';
import type { StagedArtifact } from './artifact-staging.ts';
import type { OwnerLocalBundle } from './host-source.ts';
import type { HostedProfile } from './hosted-profile.ts';
import type { MacBuildRequest, MacBuildSubmission } from './hosted-mac-build.ts';
import { verifyMacBuildJob } from './hosted-mac-job.ts';
import { deriveOwnerJourney } from './owner-request.ts';
import { ownerLocalRequestRuntime, requestObjective } from './owner-local-confirmation.ts';
import type { VerifierCandidate } from './verifier-service.ts';

/** Host-owned public pins. Neither a handoff nor a producer can replace them. */
export type RequestVerifierPins = { enrollment: OwnerEnrollment; bundle: OwnerLocalBundle;
  engineering: FactoryRuntime['engineering']; hosted: HostedProfile; resultKeys: ResultKey[] };
export type RequestVerifierEvidence = {
  currentEnrollment: unknown; work: Work; tupleMaterial: unknown; permit: unknown; receipt: unknown; revoked: boolean;
  build: { request: MacBuildRequest; state: string; submission: MacBuildSubmission | null; artifactSha256: string | null };
};
export type AuthenticatedRequestBinding = {
  permitSha256: string; requestSha256: string; workId: string;
  expected: { projectSha256: string; sourceSha256: string; protectedSpecificationSha256: string };
};
export class RequestBindingRefused extends Error { constructor(readonly code: string) { super(code); } }
function requireBinding(ok: unknown, code: string): asserts ok { if (!ok) throw new RequestBindingRefused(code); }
const same = (a: unknown, b: unknown) => digest(a) === digest(b);

/** Extract only the exact existing objective grammar; the full objective and derived criteria are subsequently rebuilt and compared. */
export function requestFromObjective(objective: string, repository: string): string {
  const prefix = /^Owner-confirmed request \(plan ([a-f0-9]{12})\): /.exec(objective);
  requireBinding(prefix, 'QDEV_REQUEST_OBJECTIVE');
  const empty = requestObjective('', prefix[1], repository), suffix = empty.slice(empty.indexOf('\n\n'));
  requireBinding(objective.endsWith(suffix), 'QDEV_REQUEST_OBJECTIVE');
  return objective.slice(prefix[0].length, -suffix.length);
}

/** Historical approval proves evidence only. This function grants no execution, reserve, publishing or permission. */
export async function authenticateRequestBinding(pins: RequestVerifierPins, evidence: RequestVerifierEvidence, candidate: VerifierCandidate,
  phase: 'staging' | 'handoff', artifact?: StagedArtifact, now = Date.now()): Promise<AuthenticatedRequestBinding> {
  const e = ownerEnrollmentSchema.parse(pins.enrollment), current = ownerEnrollmentSchema.parse(evidence.currentEnrollment);
  requireBinding(e.ownerFactoryAdapter && e.ownerId === pins.bundle.ownerId && e.ownerId === pins.hosted.ownerId && e.installationId === pins.hosted.installationId &&
    (pins.hosted.role !== 'TESTER' || /^tester-[12]$/.test(e.installationId)) &&
    e.ownerFactoryAdapter.repository === pins.bundle.template.installation.repository && pins.engineering.ownerId === e.ownerId &&
    digest(pins.engineering.profile) === e.ownerFactoryAdapter.profileHash, 'QDEV_REQUEST_INSTALLATION');
  // Renewal/rotation is an explicit re-pin. A revoked key/enrollment never inherits historical approval.
  requireBinding(same(e, current) && current.revokedAt === null && current.activeFrom <= now && current.expiresAt > now && !evidence.revoked &&
    Date.parse(pins.bundle.notAfter) > now, 'QDEV_REQUEST_CURRENT_AUTHORITY');
  const envelope = executionPermitEnvelopeSchema.parse(evidence.permit), receiptEnvelope = admissionEnvelopeSchema.parse(evidence.receipt);
  const key = current.permitKeys.find(k => k.keyId === envelope.keyId);
  requireBinding(key && key.revokedAt === null && key.activeFrom <= envelope.document.issuedAt && key.notAfter >= envelope.document.issuedAt,
    'QDEV_REQUEST_PERMIT_KEY');
  const work = evidence.work, material = ownerFactoryWorkMaterial(work, e);
  requireBinding(same(material, evidence.tupleMaterial) && digest(material) === envelope.document.work.tupleSha256, 'QDEV_REQUEST_WORK_MATERIAL');
  const admissionTime = receiptEnvelope.document.issuedAt;
  requireBinding(admissionTime >= envelope.document.issuedAt && admissionTime < envelope.document.expiresAt && admissionTime <= now, 'QDEV_REQUEST_ADMISSION_TIME');
  // The canonical verifiers still enforce signature, complete Work/enrollment/receipt binding and their original bounded issuance windows.
  const permit = verifyExecutionPermit(envelope, e, { ownerId: e.ownerId, workId: work.id, workVersion: work.version, workGeneration: work.generation,
    tupleSha256: digest(material), maxCostMicrousd: work.maxCostUsd * 1e6, maxDurationSeconds: work.maxDurationSeconds }, admissionTime);
  verifyAdmissionReceipt(receiptEnvelope, permit, { commandId: receiptEnvelope.document.commandId, challenge: receiptEnvelope.document.challenge,
    policyPairSha256: receiptEnvelope.document.policyPairSha256 }, admissionTime);
  const request = requestFromObjective(work.objective, work.repository), derived = deriveOwnerJourney({ ownerId: e.ownerId, template: pins.bundle.template, request });
  const runtime = ownerLocalRequestRuntime({ engineering: pins.engineering } as FactoryRuntime, { request: derived.request, planSha256: derived.planSha256 });
  requireBinding(work.objective === requestObjective(derived.request, derived.planSha256, work.repository) && same(work.criteria, runtime.engineering.criteria), 'QDEV_REQUEST_DERIVATION');
  const expected = { ...derived.binding, protectedSpecificationSha256: derived.project.protectedSpecificationSha256 };
  const build = evidence.build, b = build.request.binding;
  requireBinding(build.request.candidate.commit === candidate.commit && build.request.candidate.tree === candidate.tree && b.candidateCommit === candidate.commit && b.candidateTree === candidate.tree &&
    b.ownerId === e.ownerId && b.workId === work.id && b.workVersion === work.version && b.workGeneration === work.generation &&
    b.agentId === pins.engineering.agentId && b.factoryId === e.ownerFactoryAdapter.factoryId && b.factoryVersion === e.factoryVersion && b.appId === pins.hosted.build.appId &&
    b.sourceDigest === e.ownerFactoryAdapter.sourceDigest && b.configurationDigest === e.ownerFactoryAdapter.configurationDigest &&
    build.request.projectSha256 === expected.projectSha256 && build.request.sourceSha256 === expected.sourceSha256 &&
    build.request.protectedSpecificationSha256 === expected.protectedSpecificationSha256, 'QDEV_REQUEST_BUILD_BINDING');
  // The build input is not compared with the template baseline: a final stage builds on the previous stage's candidate.
  // verifyMacBuildJob below binds inputCommit/inputTree to the Factory-signed stage Result, which is the authority for it.
  // Staging grants byte custody only. Authenticate the signed Factory evidence at its historical issuance,
  // so retrying an upload after a deadline never invents a completion time or new execution authority.
  const encoded = build.request.authority.factoryResult.encoded;
  requireBinding(typeof encoded === 'string' && encoded.length <= 1 << 20, 'QDEV_REQUEST_FACTORY_EVIDENCE');
  const factoryIssuedAt = Date.parse(JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')).issuedAt);
  requireBinding(Number.isFinite(factoryIssuedAt) && factoryIssuedAt <= now, 'QDEV_REQUEST_FACTORY_EVIDENCE');
  requireBinding(factoryIssuedAt >= admissionTime && factoryIssuedAt <= admissionTime + permit.document.admission.maxDurationSeconds * 1000,
    'QDEV_REQUEST_EXECUTION_DEADLINE');
  let observedAt = factoryIssuedAt;
  if (phase === 'handoff') {
    requireBinding(build.state === 'VERIFIED' && build.submission && build.artifactSha256 === candidate.buildArtifactSha256 && artifact, 'QDEV_REQUEST_BUILD_NOT_VERIFIED');
    const retained = await StaticArtifactCandidate.retain(build.submission.inventory, { sourceCommit: candidate.commit, sourceTree: candidate.tree, lockSha256: build.submission.lockSha256 },
      path => readFile(join(artifact.dir, path)));
    requireBinding(retained.artifactDigest === 'sha256:' + candidate.buildArtifactSha256 && artifact.artifactSha256 === candidate.buildArtifactSha256, 'QDEV_REQUEST_ARTIFACT');
    const claim = verifyStaticBuildClaim(build.submission.claim, retained, b, pins.hosted.build.issuer, now);
    observedAt = Date.parse(claim.builtAt);
    requireBinding(observedAt >= factoryIssuedAt && observedAt <= factoryIssuedAt + MAC_BUILD_WINDOW_MS, 'QDEV_REQUEST_BUILD_DEADLINE');
  }
  requireBinding(pins.resultKeys.every(k => pins.hosted.verifier.producerKeyIds.includes(k.keyId) && pins.hosted.verifier.producerPublicKeysPem.includes(k.publicKey)), 'QDEV_REQUEST_PRODUCER_KEYS');
  verifyMacBuildJob(build.request, { installationId: e.installationId, ownerId: e.ownerId, resultKeys: pins.resultKeys,
    lockSha256: pins.hosted.build.lockSha256, buildProfileDigest: pins.hosted.build.buildProfileDigest }, observedAt);
  return { permitSha256: permit.permitSha256, requestSha256: derived.requestSha256, workId: work.id, expected };
}
