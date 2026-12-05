import type { WorkDatabase } from '../engineering/store.ts';
import { WorkStore } from '../engineering/store.ts';
import { executionPermitEnvelopeSchema } from '../missioncontrol/execution-permit.ts';
import type { VerifierCandidate } from './verifier-service.ts';
import type { MacBuildRequest, MacBuildSubmission } from './hosted-mac-build.ts';
import { RequestBindingRefused, type RequestVerifierEvidence, type RequestVerifierPins } from './verifier-request-binding.ts';

/** Read only this installation's retained material on one owner-scoped, read-only transaction. No request can choose a database or owner. */
export async function readRequestVerifierEvidence(db: WorkDatabase, pins: RequestVerifierPins, candidate: VerifierCandidate,
  permitSha256?: string): Promise<RequestVerifierEvidence> {
  const owner = pins.enrollment.ownerId, installation = pins.enrollment.installationId;
  await db.query("SELECT set_config('myeve.missioncontrol_owner',$1,true),set_config('app.owner_id',$1,true)", [owner]);
  const [current] = await db.query('SELECT document FROM missioncontrol_owner_enrollments WHERE owner_id=$1 AND installation_id=$2', [owner, installation]);
  const rows = await db.query(`SELECT request,state,submission,artifact_sha256 FROM hosted_mac_builds
    WHERE owner_id=$1 AND installation_id=$2 AND candidate_commit=$3 AND candidate_tree=$4`, [owner, installation, candidate.commit, candidate.tree]);
  if (!current || rows.length !== 1) throw new RequestBindingRefused('QDEV_REQUEST_RETAINED_BUILD');
  const row = rows[0], request = row.request as MacBuildRequest;
  const work = await new WorkStore({ scopeId: owner, scopeKind: 'personal', actorId: owner }, db).get(request.binding.workId);
  const [origin] = await db.query(`SELECT document FROM missioncontrol_owner_work_origins
    WHERE owner_id=$1 AND installation_id=$2 AND work_id=$3 AND work_version=$4 AND work_generation=$5`, [owner, installation, work.id, work.version, work.generation]);
  const [approval] = await db.query(`SELECT p.envelope AS permit,r.envelope AS receipt FROM missioncontrol_execution_permits p
    JOIN missioncontrol_admission_receipts r ON r.owner_id=p.owner_id AND r.permit_id=p.permit_id
    WHERE p.owner_id=$1 AND p.work_id=$2 AND p.work_version=$3 AND p.work_generation=$4 AND ($5::text IS NULL OR p.permit_sha256=$5)
    ORDER BY r.issued_at DESC,p.created_at DESC LIMIT 1`, [owner, work.id, work.version, work.generation, permitSha256 ?? null]);
  if (!origin || !approval) throw new RequestBindingRefused('QDEV_REQUEST_RETAINED_APPROVAL');
  const permit = executionPermitEnvelopeSchema.parse(approval.permit);
  const [control] = await db.query("SELECT EXISTS(SELECT 1 FROM missioncontrol_permit_controls WHERE owner_id=$1 AND permit_id=$2 AND operation='revoke') AS revoked", [owner, permit.document.permitId]);
  return { currentEnrollment: current.document, work, tupleMaterial: origin.document.tupleMaterial, permit: approval.permit, receipt: approval.receipt,
    revoked: control.revoked === true, build: { request, state: row.state, submission: row.submission as MacBuildSubmission | null, artifactSha256: row.artifact_sha256 } };
}
