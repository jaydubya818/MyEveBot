import { contentDigest, explainEnterpriseResult, sendEnterpriseCommand, type EnterpriseConfig } from './consumer.ts';
import { enterpriseResult, readResponse, submitResponse, proposeResponse, type EnterpriseInput } from './contracts.ts';
import { SingleFlight, defaultSleep, isDefinitiveDenial, retryRead } from './reconcile-util.ts';
import type { z } from 'zod';

type Proposal = Extract<EnterpriseInput, { operation: 'enterprise.propose' }>['proposal'];
type EnterpriseResult = z.infer<typeof enterpriseResult>;

export interface MissionObservation { missionState: string; planDigest: string | null; workOrderStates: Record<string, string>; observedAt: number }
export interface SubmissionRecord {
  intentKey: string; /** Local fingerprint of the proposal content; one intent key can never carry two contents. */ fingerprint: string;
  proposalId: string | null; missionId: string | null; lastObserved: MissionObservation | null;
}
/** Durable storage for submission identity. The in-memory implementation is for tests and single-process use; MissionControl stays the authority. */
export interface SubmissionLedger { get(intentKey: string): Promise<SubmissionRecord | null>; put(record: SubmissionRecord): Promise<void> }
export class InMemorySubmissionLedger implements SubmissionLedger {
  private rows = new Map<string, SubmissionRecord>();
  async get(intentKey: string) { const row = this.rows.get(intentKey); return row ? structuredClone(row) : null; }
  async put(record: SubmissionRecord) { this.rows.set(record.intentKey, structuredClone(record)); }
}

export type SubmitOutcome =
  | { status: 'AWAITING_OWNER_AUTHORIZATION'; intentKey: string; proposalId: string; missionId: null }
  | { status: 'CREATED' | 'EXISTING'; intentKey: string; proposalId: string | null; missionId: string };
export type MissionView =
  | { status: 'NO_PROPOSAL' }
  | { status: 'AWAITING_OWNER_AUTHORIZATION' | 'NOT_SUBMITTED'; proposalId: string }
  | { status: 'MISSION'; authoritative: true; missionId: string; proposalId: string; mission: { id: string; state: string }; plan: { id: string; revision: number; digest: string; status: string } | null;
      workOrders: { id: string; state: string; blockingIssue: string | null; qualityGateEligible: boolean }[]; blockers: string[]; needsYou: string | null;
      /** Contract v2; empty on a v1 server. */ attempts: { id: string; workOrderId: string | null; purpose: string | null; status: string; executionPhase: string | null; failureCode: string | null; recovery: string | null }[];
      decisions: { decisionId: string; kind: string; code: string; actionable: boolean; requiredFrom: string; summary: string }[];
      changed: boolean; previousState: string | null; observedAt: number; resultProof: 'NOT_AVAILABLE_USE_RETRIEVE_VERIFIED_OUTCOME'; executionAuthority: 'NONE' };
export type OutcomeResult =
  | { status: 'VERIFIED'; missionId: string; planDigest: string; ownerAcceptance: 'ACCEPTED' | 'PENDING'; freshUntil: number; observedAt: number; result: EnterpriseResult; explanation: string }
  | { status: 'NOT_ESTABLISHED'; missionId: string; reasons: string[]; observedAt: number };

export interface ReconcilerOptions { send?: typeof fetch; ledger?: SubmissionLedger; maxAttempts?: number; sleep?: (ms: number) => Promise<void> }

/**
 * MyEve-side reconciliation against MissionControl's enterprise endpoints (propose, inspect, submit, read, result).
 * MissionControl is the single authority: nothing here believes a cached Mission state, a lost or unverifiable
 * acknowledgment, or a producer narrative. The ledger only prevents contradicting ourselves; it never replaces a server read.
 */
export class MissionControlReconciler {
  private readonly send: typeof fetch; private readonly ledger: SubmissionLedger; private readonly attempts: number; private readonly sleep: (ms: number) => Promise<void>;
  private readonly flights = new SingleFlight<SubmitOutcome>();
  constructor(private readonly config: EnterpriseConfig, options: ReconcilerOptions = {}) {
    this.send = options.send ?? fetch; this.ledger = options.ledger ?? new InMemorySubmissionLedger();
    this.attempts = options.maxAttempts ?? 3; this.sleep = options.sleep ?? defaultSleep;
  }
  private command(input: EnterpriseInput) { return sendEnterpriseCommand(this.config, input, undefined, this.send); }
  private read(input: EnterpriseInput) { return retryRead(() => this.command(input), this.attempts, this.sleep); }
  private expectedDigest(intentKey: string, proposal: Proposal) {
    return contentDigest({ connectionId: this.config.connectionId, tenantId: this.config.tenantId, projectId: this.config.projectId,
      ownerId: this.config.missionControlOwnerId, intentKey, proposal });
  }
  private async inspect(intentKey: string) {
    const envelope = await this.read({ operation: 'enterprise.inspect', intentKey, proposalId: null });
    return (envelope.response as { proposal: { id: string; digest: string; authorized: boolean; missionId: string | null } | null }).proposal;
  }

  /**
   * Idempotent submit. Same `intentKey` + same content always converges on one canonical Mission id, across timeouts,
   * disconnects, concurrent callers and restarts. The same key with different content is refused locally.
   */
  submitMission(intentKey: string, proposal: Proposal): Promise<SubmitOutcome> {
    const fingerprint = contentDigest(proposal);
    return this.flights.run(intentKey + '\n' + fingerprint, () => this.submit(intentKey, proposal, fingerprint));
  }
  private async submit(intentKey: string, proposal: Proposal, fingerprint: string): Promise<SubmitOutcome> {
    const known = await this.ledger.get(intentKey);
    if (known && known.fingerprint !== fingerprint) throw Error('MISSIONCONTROL_INTENT_KEY_CONFLICT');
    if (known?.missionId) return { status: 'EXISTING', intentKey, proposalId: known.proposalId, missionId: known.missionId };
    const record: SubmissionRecord = known ?? { intentKey, fingerprint, proposalId: null, missionId: null, lastObserved: null };
    for (let attempt = 0; attempt < this.attempts; attempt++) {
      const server = await this.inspect(intentKey);
      if (server && server.digest !== this.expectedDigest(intentKey, proposal)) throw Error('MISSIONCONTROL_INTENT_KEY_CONFLICT');
      if (!server) {
        try { proposeResponse.parse((await this.command({ operation: 'enterprise.propose', intentKey, proposal })).response); }
        catch (error) { if (isDefinitiveDenial(error)) throw error; await this.sleep(0); }
        continue; // re-inspect: the authoritative record decides the next step, not the propose acknowledgment
      }
      record.proposalId = server.id;
      if (server.missionId) {
        record.missionId = server.missionId; await this.ledger.put(record);
        return { status: 'EXISTING', intentKey, proposalId: server.id, missionId: server.missionId };
      }
      await this.ledger.put(record);
      if (!server.authorized) return { status: 'AWAITING_OWNER_AUTHORIZATION', intentKey, proposalId: server.id, missionId: null };
      try {
        const sent = submitResponse.parse((await this.command({ operation: 'enterprise.submit', proposalId: server.id, proposalDigest: server.digest as `sha256:${string}` })).response);
        record.missionId = sent.missionId; await this.ledger.put(record);
        return { status: sent.created ? 'CREATED' : 'EXISTING', intentKey, proposalId: server.id, missionId: sent.missionId };
      } catch (error) {
        if (isDefinitiveDenial(error)) throw error;
        await this.sleep(0); // uncertain: loop re-inspects by intent key; resubmit only if still unsubmitted (server submit is idempotent)
      }
    }
    throw Error('MISSIONCONTROL_SUBMISSION_UNCERTAIN');
  }

  /** Re-reads MissionControl after any disconnect. Always a live read; the cached observation is only used to report `changed`. */
  async reconcileMission(intentKey: string): Promise<MissionView> {
    const server = await this.inspect(intentKey);
    if (!server) return { status: 'NO_PROPOSAL' };
    if (!server.authorized && !server.missionId) return { status: 'AWAITING_OWNER_AUTHORIZATION', proposalId: server.id };
    if (!server.missionId) return { status: 'NOT_SUBMITTED', proposalId: server.id };
    const envelope = await this.read({ operation: 'enterprise.read', proposalId: server.id, missionId: server.missionId, expectedPlanDigest: null });
    const view = readResponse.parse(envelope.response);
    const now = envelope.observedAt, record = (await this.ledger.get(intentKey)) ?? { intentKey, fingerprint: '', proposalId: null, missionId: null, lastObserved: null };
    const observation: MissionObservation = { missionState: view.mission.state, planDigest: view.plan?.digest ?? null,
      workOrderStates: Object.fromEntries(view.workOrders.map(w => [w.id, w.state])), observedAt: now };
    const prior = record.lastObserved;
    const changed = !prior || prior.missionState !== observation.missionState || prior.planDigest !== observation.planDigest
      || JSON.stringify(prior.workOrderStates) !== JSON.stringify(observation.workOrderStates);
    await this.ledger.put({ ...record, proposalId: server.id, missionId: server.missionId, lastObserved: observation });
    return { status: 'MISSION', authoritative: true, missionId: server.missionId, proposalId: server.id, mission: { id: view.mission.id, state: view.mission.state },
      plan: view.plan && { id: view.plan.id, revision: view.plan.revision, digest: view.plan.digest, status: view.plan.status },
      workOrders: view.workOrders.map(w => ({ id: w.id, state: w.state, blockingIssue: w.blockingIssue, qualityGateEligible: w.qualityGate.eligible })),
      attempts: (view.attempts ?? []).map(a => ({ id: a.id, workOrderId: a.workOrderId, purpose: a.purpose, status: a.status, executionPhase: a.executionPhase, failureCode: a.failure?.code ?? null, recovery: a.recovery.disposition })),
      decisions: (view.decisions ?? []).map(d => ({ decisionId: d.decisionId, kind: d.kind, code: d.code, actionable: d.actionable, requiredFrom: d.requiredFrom, summary: d.summary })),
      blockers: view.blockers, needsYou: view.needsYou, changed, previousState: prior?.missionState ?? null, observedAt: now,
      resultProof: 'NOT_AVAILABLE_USE_RETRIEVE_VERIFIED_OUTCOME', executionAuthority: 'NONE' };
  }

  /**
   * The only source of a verified delivery outcome: MissionControl's HMAC-signed `enterprise.result`, bound to this
   * request and the exact Plan digest. Mission/WorkOrder states from `read` or permit status are never promoted to an outcome.
   * Not cached: every call is a fresh signed observation, and outages surface as errors rather than stale answers.
   */
  async retrieveVerifiedOutcome(missionId: string, expectedPlanDigest: string): Promise<OutcomeResult> {
    const envelope = await this.read({ operation: 'enterprise.result', missionId, expectedPlanDigest: expectedPlanDigest as `sha256:${string}` });
    const result = enterpriseResult.parse(envelope.response);
    if (result.status === 'AVAILABLE' && result.enterpriseQualityGate === 'PASS' && result.workOrders.length > 0
      && result.workOrders.every(w => w.gate === 'PASS' && w.independentlyVerified)) {
      return { status: 'VERIFIED', missionId, planDigest: expectedPlanDigest, ownerAcceptance: result.ownerAcceptance, freshUntil: result.freshUntil,
        observedAt: result.observedAt, result, explanation: explainEnterpriseResult(result) };
    }
    return { status: 'NOT_ESTABLISHED', missionId, reasons: result.reasons, observedAt: result.observedAt };
  }
}
