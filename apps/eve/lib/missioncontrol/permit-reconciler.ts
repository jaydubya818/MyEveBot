import { createHash } from 'node:crypto';
import type { CancelReason, InstalledMissionControlClient, PermitStatus } from './installed-client.ts';
import { SingleFlight, defaultSleep, isDefinitiveDenial, retryRead } from './reconcile-util.ts';

type Client = Pick<InstalledMissionControlClient, 'readStatus' | 'requestCancel'>;
/** WorkOrder states after which MissionControl has reached its own verified terminal outcome. */
const FINAL_WORK_ORDER = new Set(['DONE']);
const FINAL_MISSION = new Set(['AWAITING_ACCEPTANCE', 'DONE']);

export type PermitPhase = 'ACTIVE' | 'AUTHORITY_REMOVED' | 'EXPIRED' | 'FINAL';
export interface PermitView {
  /** MissionControl's permit status is unsigned and grants nothing. A verified outcome comes only from retrieveVerifiedOutcome. */
  informational: true; permitId: string; status: PermitStatus['status']; phase: PermitPhase; missionState: string | null; workOrderState: string | null;
  planCurrent: boolean; revisionCurrent: boolean;
  /** `required`: MissionControl has issued a fence MyEve has not yet acknowledged; apply it through the signed readControl/acknowledgeControl path. */
  fence: { required: boolean; sequence: number; operation: 'revoke' | 'disable_new'; authority: string; cleanup: string } | null;
  anomalies: string[]; observedAt: number;
}
export type CancelOutcome =
  | { status: 'CANCEL_REQUESTED'; permitId: string; correlationId: string; replay: boolean; reconciled: boolean; fence: PermitView['fence'] }
  | { status: 'ALREADY_CANCELED'; permitId: string; correlationId: string; fence: PermitView['fence'] }
  | { status: 'REFUSED_FINAL'; permitId: string; reason: 'WORK_VERIFIED_OR_FINAL' };

/** Deterministic per permit, so every retry, restart and concurrent caller correlates to one MissionControl cancellation record. */
export function cancelCorrelationId(permitId: string): string {
  const direct = 'myeve-cancel:' + permitId;
  return /^[A-Za-z0-9._:-]{1,160}$/.test(direct) ? direct : 'myeve-cancel:sha256:' + createHash('sha256').update(permitId).digest('hex');
}

export function permitView(status: PermitStatus): PermitView {
  const missionState = status.mission.state, workOrderState = status.workOrder.state;
  const final = (workOrderState !== null && FINAL_WORK_ORDER.has(workOrderState)) || (missionState !== null && FINAL_MISSION.has(missionState));
  const phase: PermitPhase = final ? 'FINAL' : status.status === 'REVOKED' || status.status === 'NEW_ADMISSIONS_DENIED' ? 'AUTHORITY_REMOVED' : status.status === 'EXPIRED' ? 'EXPIRED' : 'ACTIVE';
  const anomalies: string[] = [];
  if (status.admissions.commandIds.length > 1) anomalies.push('MULTIPLE_ADMISSION_RECEIPTS'); // known MissionControl defect (G7)
  if (status.admissions.truncated) anomalies.push('ADMISSION_RECEIPTS_TRUNCATED');
  if (!status.mission.planCurrent) anomalies.push('PLAN_NOT_CURRENT');
  if (!status.workOrder.revisionCurrent) anomalies.push('WORK_ORDER_REVISION_NOT_CURRENT');
  const c = status.control;
  return { informational: true, permitId: status.permitId, status: status.status, phase, missionState, workOrderState, planCurrent: status.mission.planCurrent,
    revisionCurrent: status.workOrder.revisionCurrent, fence: c && { required: c.authority === 'PENDING_BACKEND', sequence: c.sequence, operation: c.operation, authority: c.authority, cleanup: c.cleanup },
    anomalies, observedAt: status.observedAt };
}

/**
 * Permit-level reconciliation: readStatus and requestCancel against MissionControl's installed-application permit endpoints.
 * Cancellation only ever reduces authority on MyEve's own permit; it never changes Mission, WorkOrder or accounting.
 */
export class PermitReconciler {
  private readonly attempts: number; private readonly sleep: (ms: number) => Promise<void>;
  private readonly flights = new SingleFlight<CancelOutcome>();
  constructor(private readonly client: Client, options: { maxAttempts?: number; sleep?: (ms: number) => Promise<void> } = {}) {
    this.attempts = options.maxAttempts ?? 3; this.sleep = options.sleep ?? defaultSleep;
  }
  async readStatus(permitId: string): Promise<PermitView> {
    return permitView(await retryRead(() => this.client.readStatus(permitId), this.attempts, this.sleep));
  }
  /**
   * Idempotent cancel. Reads MissionControl first (never trusts local belief), refuses verified or final work, sends nothing if the
   * permit is already revoked, and resolves an uncertain write by reading status before retrying with the SAME correlation id.
   * Residual risk: the final-work check and the cancel are two requests; MissionControl does not enforce the check itself (see docs).
   */
  requestCancel(permitId: string, reason: CancelReason = 'OWNER_CANCELED_WORK'): Promise<CancelOutcome> {
    return this.flights.run(permitId, () => this.cancel(permitId, reason));
  }
  private async cancel(permitId: string, reason: CancelReason): Promise<CancelOutcome> {
    const correlationId = cancelCorrelationId(permitId);
    let view = await this.readStatus(permitId);
    if (view.phase === 'FINAL') return { status: 'REFUSED_FINAL', permitId, reason: 'WORK_VERIFIED_OR_FINAL' };
    if (view.fence?.operation === 'revoke') return { status: 'ALREADY_CANCELED', permitId, correlationId, fence: view.fence };
    for (let attempt = 0; attempt < this.attempts; attempt++) {
      try {
        const sent = await this.client.requestCancel(permitId, correlationId, reason);
        return { status: 'CANCEL_REQUESTED', permitId, correlationId, replay: sent.replay, reconciled: false,
          fence: sent.control && { required: sent.authority === 'PENDING_BACKEND', sequence: sent.control.sequence, operation: sent.control.operation, authority: sent.authority, cleanup: sent.cleanup } };
      } catch (error) {
        if (isDefinitiveDenial(error)) throw error;
        await this.sleep(0);
        view = await this.readStatus(permitId); // uncertain write: MissionControl's state decides whether it applied
        if (view.fence?.operation === 'revoke') return { status: 'CANCEL_REQUESTED', permitId, correlationId, replay: false, reconciled: true, fence: view.fence };
        if (view.phase === 'FINAL') return { status: 'REFUSED_FINAL', permitId, reason: 'WORK_VERIFIED_OR_FINAL' };
      }
    }
    throw Error('MISSIONCONTROL_CANCEL_UNCERTAIN');
  }
}
