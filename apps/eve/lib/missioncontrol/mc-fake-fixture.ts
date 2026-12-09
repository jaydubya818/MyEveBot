import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { APPLICATION, contentDigest, type EnterpriseConfig } from './consumer.ts';

/**
 * In-memory MissionControl transport for reconciliation tests. It speaks the real wire format (HMAC-signed
 * mc-service-command-v1 envelopes over `/api/action`) and mirrors only the server semantics that exist on
 * MissionControl `integration/qualification-20261207` (015fe1d):
 *  - sofieEnterprise:command  propose / inspect / submit / read / result (convex/sofieEnterprise.ts)
 *  - sofieExecutionPermits:readStatus / requestCancel (convex/sofieExecutionPermitState.ts)
 * Server behaviour that does NOT exist is deliberately absent: requestCancel does not look at Mission or
 * WorkOrder state, and `read` carries no Attempts, no artifact bytes and no result proof.
 */
export const FAKE_SECRET = 's'.repeat(48);
export const fakeConfig = (): EnterpriseConfig => ({ endpoint: 'http://127.0.0.1:4010', ownerId: 'eve-owner', missionControlOwnerId: 'mc-owner',
  tenantId: 'tenant', projectId: 'project', connectionId: 'connection', secret: FAKE_SECRET, environment: 'ISOLATED_DETERMINISTIC' });

/** LOSE_RESPONSE: applied on the server, acknowledgment lost (timeout). FAIL_BEFORE_APPLY: connection dies before delivery. */
export type Fault = 'LOSE_RESPONSE' | 'FAIL_BEFORE_APPLY' | 'HTTP_503' | 'TRUNCATED_BODY';
export interface Call { path: string; capability: string; commandId: string; payload: any }
interface Proposal { id: string; intentKey: string; digest: string; proposal: any; authorized: boolean; missionId: string | null }
interface WorkOrder { id: string; title: string; state: string }
interface Mission { id: string; title: string; state: string; planDigest: string | null; workOrders: WorkOrder[]; verified: boolean; accepted: boolean }
interface Permit { id: string; missionId: string; workOrderId: string; revokedAt?: number; control?: { sequence: number; operation: 'revoke' | 'disable_new'; reason: string;
  requestedAt: number; acknowledgment?: { authority: string; cleanup: string } }; admissions: string[]; expired?: boolean }
const hex = (s: string) => createHash('sha256').update(s).digest('hex');
const denied = (): never => { throw new Error('DENIED'); };

export class FakeMissionControl {
  calls: Call[] = [];
  proposals = new Map<string, Proposal>();
  missions = new Map<string, Mission>();
  permits = new Map<string, Permit>();
  cancels = new Map<string, { requestDigest: string; permitId: string }>();
  private faults: { match: (c: Call) => boolean; fault: Fault }[] = [];
  private seq = 0;
  /** `v2` adds the additive contract-v2 fields to enterprise.read (attempts, decisions, WorkOrder additions). */
  constructor(readonly config: EnterpriseConfig = fakeConfig(), readonly v2 = false) {}

  /** Inject a one-shot fault for the next call matching `match` (capability string or predicate). */
  failNext(match: string | ((c: Call) => boolean), fault: Fault) {
    this.faults.push({ match: typeof match === 'string' ? c => c.capability === match : match, fault });
  }
  callsFor(capability: string) { return this.calls.filter(c => c.capability === capability); }

  // ---- owner / MissionControl-side actions (not reachable by the application) ----
  authorize(intentKey: string) { (this.proposals.get(intentKey) ?? denied()).authorized = true; }
  startExecution(missionId: string, workOrderIds = ['wo-1']) {
    const m = this.mission(missionId); m.planDigest = 'sha256:' + hex('plan:' + missionId); m.state = 'IN_PROGRESS';
    m.workOrders = workOrderIds.map(id => ({ id, title: id, state: 'IN_PROGRESS' }));
  }
  setState(missionId: string, state: string, workOrderState?: string) {
    const m = this.mission(missionId); m.state = state; if (workOrderState) for (const w of m.workOrders) w.state = workOrderState;
  }
  /** Independent verification passed; the signed Result becomes AVAILABLE. */
  verify(missionId: string, accepted = false) {
    const m = this.mission(missionId); m.verified = true; m.accepted = accepted; m.state = accepted ? 'DONE' : 'AWAITING_ACCEPTANCE';
    for (const w of m.workOrders) w.state = 'DONE';
  }
  addPermit(missionId: string, workOrderId = 'wo-1', id = 'permit-1') {
    this.permits.set(id, { id, missionId, workOrderId, admissions: ['admit-1'] }); return id;
  }
  mission(id: string): Mission { return this.missions.get(id) ?? denied(); }

  // ---- transport ----
  fetch = async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init?.body)), packet = body.args[0], e = packet.envelope;
    const bytes = ['mc-service-command-v1', e.serviceId, e.capability, e.projectId, e.repositoryId, e.commandId, String(e.issuedAt), String(e.expiresAt), e.payloadDigest].join('\n');
    const expected = 'sha256=' + createHmac('sha256', this.config.secret).update(bytes).digest('hex');
    if (e.signature.length !== expected.length || !timingSafeEqual(Buffer.from(e.signature), Buffer.from(expected))
      || e.payloadDigest !== 'sha256=' + hex(packet.payloadJson) || e.expiresAt <= Date.now()) return Response.json({ status: 'error' });
    const call: Call = { path: body.path, capability: e.capability, commandId: e.commandId, payload: JSON.parse(packet.payloadJson) };
    this.calls.push(call);
    const i = this.faults.findIndex(f => f.match(call)), fault = i < 0 ? null : this.faults.splice(i, 1)[0].fault;
    if (fault === 'FAIL_BEFORE_APPLY') throw new TypeError('fetch failed');
    let value: unknown;
    try { value = this.dispatch(body.path, call, e); } catch { return Response.json({ status: 'error', errorMessage: 'DENIED' }); }
    if (fault === 'LOSE_RESPONSE') throw Object.assign(new Error('The operation timed out'), { name: 'TimeoutError' });
    if (fault === 'HTTP_503') return new Response('unavailable', { status: 503 });
    if (fault === 'TRUNCATED_BODY') return new Response('{"status":"succ');
    return Response.json({ status: 'success', value });
  };

  private dispatch(path: string, call: Call, e: any): unknown {
    if (path === 'sofieEnterprise:command') return this.enterprise(call, e);
    if (path === 'sofieExecutionPermits:readStatus') return this.readStatus(call);
    if (path === 'sofieExecutionPermits:requestCancel') return this.requestCancel(call);
    return denied();
  }
  private envelope(response: unknown) {
    return { schema: 'sofie-enterprise-response/v1', applicationId: APPLICATION, connectionId: this.config.connectionId, projectId: this.config.projectId,
      ownerId: this.config.missionControlOwnerId, observedAt: Date.now(), responseDigest: contentDigest(response), response };
  }
  private enterprise(call: Call, e: any) {
    const p = call.payload, op: string = call.capability;
    if (p.connectionId !== this.config.connectionId) denied();
    if (op === 'enterprise.propose') {
      const digest = contentDigest({ connectionId: this.config.connectionId, tenantId: this.config.tenantId, projectId: this.config.projectId,
        ownerId: this.config.missionControlOwnerId, intentKey: p.intentKey, proposal: p.proposal });
      const existing = this.proposals.get(p.intentKey);
      if (existing && existing.digest !== digest) denied();
      const proposal = existing ?? { id: 'proposal-' + ++this.seq, intentKey: p.intentKey, digest, proposal: p.proposal, authorized: false, missionId: null };
      this.proposals.set(p.intentKey, proposal);
      return this.envelope({ proposalId: proposal.id, digest, proposal: p.proposal, needsYou: 'Authorize creation of this Mission draft.', executionAuthority: 'NONE' });
    }
    if (op === 'enterprise.inspect') {
      const proposal = [...this.proposals.values()].find(x => p.proposalId ? x.id === p.proposalId : x.intentKey === p.intentKey) ?? null;
      return this.envelope({ proposal: proposal && { id: proposal.id, intentKey: proposal.intentKey, digest: proposal.digest, authorized: proposal.authorized, missionId: proposal.missionId }, executionAuthority: 'NONE' });
    }
    if (op === 'enterprise.submit') {
      const proposal = [...this.proposals.values()].find(x => x.id === p.proposalId) ?? denied();
      if (p.proposalDigest !== proposal.digest || !proposal.authorized) denied();
      if (proposal.missionId) return this.envelope({ missionId: proposal.missionId, proposalDigest: proposal.digest, created: false, executionAuthority: 'NONE' });
      const id = 'mission-' + ++this.seq;
      this.missions.set(id, { id, title: proposal.proposal.title, state: 'DRAFT', planDigest: null, workOrders: [], verified: false, accepted: false });
      proposal.missionId = id;
      return this.envelope({ missionId: id, proposalDigest: proposal.digest, created: true, executionAuthority: 'NONE' });
    }
    const proposal = [...this.proposals.values()].find(x => x.missionId === p.missionId) ?? denied(), m = this.mission(proposal.missionId!);
    if (op === 'enterprise.read') {
      if (p.expectedPlanDigest !== null && p.expectedPlanDigest !== m.planDigest) denied();
      return this.envelope({ mission: { id: m.id, title: m.title, state: m.state, budgetUsd: 0, spentUsd: 0 },
        plan: m.planDigest ? { id: 'plan-' + m.id, revision: 1, status: 'APPROVED', digest: m.planDigest, milestones: [] } : null,
        plans: m.planDigest ? [{ id: 'plan-' + m.id, revision: 1, status: 'APPROVED', digest: m.planDigest, isCurrent: true }] : [],
        workOrders: m.workOrders.map(w => ({ id: w.id, title: w.title, state: w.state, revisionId: 'rev-' + w.id, planId: 'plan-' + m.id, blockingIssue: null,
          qualityGate: { eligible: m.verified, reasons: m.verified ? [] : ['NOT_EVALUATED'] },
          ...(this.v2 ? { blueprintId: 'bp-' + w.id, dependsOnWorkOrderIds: [], dependsOnUnresolvedBlueprintIds: [], assignment: { assignedAgent: null, assignedSquad: null, ownerMemberId: null } } : {}) })),
        blockers: [], needsYou: null,
        resultProof: { status: 'NOT_AVAILABLE', reason: 'COMPLETED_RESULT_REQUIRES_SCOPED_READ', references: [] },
        truncated: false, executionAuthority: 'NONE', explanation: 'Factory success is evidence.', ...(this.v2 ? this.v2Fields(m) : {}) });
    }
    if (op === 'enterprise.result') {
      if (p.expectedPlanDigest !== m.planDigest) denied();
      const now = Date.now(), qc = 'sha256:' + hex('qc'), available = m.verified;
      const response: any = { schema: 'enterprise-result-projection/v1', scope: 'ISOLATED_DETERMINISTIC', missionId: m.id, ownerId: this.config.missionControlOwnerId,
        tenantId: this.config.tenantId, projectId: this.config.projectId, plan: { missionId: m.id, planId: 'plan-' + m.id, planRevision: 1, planDigest: m.planDigest },
        qualityContract: { revision: 1, digest: qc }, status: available ? 'AVAILABLE' : 'NOT_AVAILABLE', enterpriseQualityGate: available ? 'PASS' : 'NOT_ESTABLISHED',
        ownerAcceptance: m.accepted ? 'ACCEPTED' : 'PENDING', observedAt: now, freshUntil: now + 60000,
        assertions: available ? m.workOrders.map(w => ({ assertionId: 'a-' + w.id, workOrderId: w.id, verificationReceiptId: 'rcpt-' + w.id, verificationAttemptId: 'ver-' + w.id })) : [],
        reasons: available ? [] : ['CURRENT_INDEPENDENT_VERIFICATION_REQUIRED'],
        workOrders: available ? m.workOrders.map(w => ({ workOrderId: w.id, revisionId: 'rev-' + w.id, revision: 1, sourceAttemptId: 'src-' + w.id, verificationAttemptId: 'ver-' + w.id,
          candidate: 'c0ffee', producerInvocationId: 'prod-' + w.id, provider: 'local-docker', factoryVersion: 'f1', factoryDefinitionVersionId: 'fdv', verifierFactoryDefinitionVersionId: null,
          verifierFactoryVersion: 'f1', verifierInvocationId: 'verinv-' + w.id, runtimeImage: null, qualityContractDigest: qc, verificationContractDigest: qc,
          verificationRunId: 'run-' + w.id, verificationReceiptId: 'rcpt-' + w.id, verificationPlanDigest: qc, evidenceSetDigest: qc, evidenceIds: ['ev-' + w.id],
          reservationDigest: 'res', settlementDigest: 'set', proofDigest: qc, verifierSettlementDigest: null, handoffId: 'h-' + w.id, artifactIds: [], gate: 'PASS',
          independentlyVerified: true })) : [], executionAuthority: 'NONE',
        explanation: available ? 'Independent verification and settlement are current for the exact approved Plan.' : 'Independent verification is not established.' };
      const env: any = this.envelope(response);
      const binding = { commandId: e.commandId, requestDigest: e.payloadDigest, expiresAt: Math.min(e.expiresAt, response.freshUntil) };
      const signature = 'sha256:' + createHmac('sha256', this.config.secret).update(contentDigest({ ...env, authentication: binding })).digest('hex');
      return { ...env, authentication: { ...binding, signature } };
    }
    return denied();
  }

  private v2Fields(m: Mission) {
    return { attempts: m.workOrders.map(w => ({ id: 'attempt-' + w.id, runId: 'r1', workOrderId: w.id, workOrderRevisionId: 'rev-' + w.id, purpose: 'IMPLEMENTATION',
        status: w.state === 'DONE' ? 'COMPLETED' : 'RUNNING', executionPhase: w.state === 'DONE' ? 'TERMINAL' : 'EXECUTING', failure: null,
        recovery: { disposition: null, reason: null }, artifactIds: [] })), attemptsTruncated: false,
      decisions: m.state === 'AWAITING_ACCEPTANCE' ? [{ schema: 'sofie-decision/v1', decisionId: 'dec-' + m.id, kind: 'FINAL_ACCEPTANCE', status: 'OPEN', actionable: true,
        requiredFrom: 'OWNER', subject: { type: 'MISSION', id: m.id }, code: 'MISSION_ACCEPTANCE_REQUIRED', summary: 'Accept the Mission.', responseChannel: 'MISSION_CONTROL' }] : [] };
  }

  private permit(call: Call): Permit {
    const row = this.permits.get(call.payload.permitId);
    if (!row || call.payload.connectionId !== this.config.connectionId) denied();
    return row!;
  }
  private status(row: Permit) {
    return row.revokedAt !== undefined ? (row.control?.operation === 'disable_new' ? 'NEW_ADMISSIONS_DENIED' : 'REVOKED') : row.expired ? 'EXPIRED' : 'OWNER_APPROVED';
  }
  private readStatus(call: Call) {
    if (call.payload.schema !== 'mc-permit-status-read/v1') denied();
    const row = this.permit(call), m = this.mission(row.missionId), w = m.workOrders.find(x => x.id === row.workOrderId);
    return { schema: 'mc-permit-status/v1', permitId: row.id, permitSha256: hex(row.id), missionId: row.missionId, planId: 'plan-' + m.id, workOrderId: row.workOrderId,
      workOrderRevisionId: 'rev-' + row.workOrderId, work: { id: 'work', version: 1, generation: 1 }, status: this.status(row),
      mission: { state: m.state, planCurrent: true }, workOrder: { state: w?.state ?? null, revisionCurrent: true },
      admissions: { commandIds: row.admissions, truncated: false },
      control: row.control ? { sequence: row.control.sequence, operation: row.control.operation, reason: row.control.reason, requestedAt: row.control.requestedAt,
        authority: row.control.acknowledgment?.authority ?? 'PENDING_BACKEND', cleanup: row.control.acknowledgment?.cleanup ?? 'PENDING_BACKEND' } : null,
      observedAt: Date.now(), executionAuthority: 'NONE' };
  }
  /** Mirrors requestCancel: NO check of Mission/WorkOrder state (a verified/DONE permit is revoked too). */
  private requestCancel(call: Call) {
    const p = call.payload;
    if (p.schema !== 'mc-permit-cancel-request/v1' || !/^[A-Za-z0-9._:-]{1,160}$/.test(p.correlationId) || !['OWNER_CANCELED_WORK', 'WORK_ABANDONED'].includes(p.reason)) denied();
    const row = this.permit(call), requestDigest = hex(JSON.stringify([row.id, p.correlationId, p.reason])), prior = this.cancels.get(p.correlationId);
    if (prior && prior.requestDigest !== requestDigest) denied();
    if (!prior) {
      this.cancels.set(p.correlationId, { requestDigest, permitId: row.id });
      if (row.control?.operation !== 'revoke') {
        row.revokedAt = Date.now(); row.control = { sequence: (row.control?.sequence ?? 0) + 1, operation: 'revoke', reason: 'MYEVE_' + p.reason, requestedAt: Date.now() };
      }
    }
    return { schema: 'mc-permit-cancel/v1', permitId: row.id, correlationId: p.correlationId, replay: !!prior, admission: 'DENIED_NEW_PERMITS',
      control: row.control ? { sequence: row.control.sequence, operation: row.control.operation } : null,
      authority: row.control?.acknowledgment?.authority ?? 'PENDING_BACKEND', cleanup: row.control?.acknowledgment?.cleanup ?? 'PENDING_BACKEND',
      mission: 'UNCHANGED', workOrder: 'UNCHANGED', accounting: 'UNCHANGED', executionAuthority: 'NONE' };
  }
}
