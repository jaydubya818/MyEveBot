import { beforeEach, describe, expect, it } from 'vitest';
import { InstalledMissionControlClient } from './installed-client.ts';
import { InMemorySubmissionLedger, MissionControlReconciler } from './enterprise-reconciler.ts';
import { PermitReconciler, cancelCorrelationId } from './permit-reconciler.ts';
import { FakeMissionControl, fakeConfig } from './mc-fake-fixture.ts';

const proposal = { title: 'Reconcile', objective: 'Exercise reconciliation', workstreams: ['Build', 'Verify'], milestones: ['Ship'], stopCondition: 'Stop at draft', budgetMicrousd: 0 as const };
const noSleep = async () => {};
const eve = (mc: FakeMissionControl, ledger = new InMemorySubmissionLedger()) =>
  new MissionControlReconciler(mc.config, { send: mc.fetch as typeof fetch, ledger, sleep: noSleep, maxAttempts: 3 });
const permitSide = (mc: FakeMissionControl) => {
  const client = new InstalledMissionControlClient({ ...fakeConfig(), purpose: 'control' }, mc.fetch as typeof fetch);
  return { client, permits: new PermitReconciler(client, { sleep: noSleep, maxAttempts: 3 }) };
};
let mc: FakeMissionControl;
beforeEach(() => { mc = new FakeMissionControl(); });

describe('submission idempotency', () => {
  it('does not submit before the owner authorizes, then creates exactly one Mission', async () => {
    const r = eve(mc);
    expect(await r.submitMission('k1', proposal)).toMatchObject({ status: 'AWAITING_OWNER_AUTHORIZATION', missionId: null });
    expect(mc.callsFor('enterprise.submit')).toHaveLength(0);
    mc.authorize('k1');
    const first = await r.submitMission('k1', proposal);
    expect(first).toMatchObject({ status: 'CREATED' });
    const again = await r.submitMission('k1', proposal);
    expect(again).toMatchObject({ status: 'EXISTING', missionId: first.missionId });
    expect(mc.missions.size).toBe(1);
    expect(mc.callsFor('enterprise.submit')).toHaveLength(1);
  });

  it('resubmit after a lost acknowledgment yields the same canonical Mission id without a second submit', async () => {
    const r = eve(mc);
    await r.submitMission('k1', proposal); mc.authorize('k1');
    mc.failNext('enterprise.submit', 'LOSE_RESPONSE');
    const out = await r.submitMission('k1', proposal);
    expect([...mc.missions.keys()]).toEqual([out.missionId]);
    expect(out.status).toBe('EXISTING');
    expect(mc.callsFor('enterprise.submit')).toHaveLength(1);
  });

  it.each(['FAIL_BEFORE_APPLY', 'HTTP_503', 'TRUNCATED_BODY'] as const)('retries a submit that failed with %s and still creates one Mission', async fault => {
    const r = eve(mc);
    await r.submitMission('k1', proposal); mc.authorize('k1');
    mc.failNext('enterprise.submit', fault);
    const out = await r.submitMission('k1', proposal);
    expect(mc.missions.size).toBe(1);
    expect(out.missionId).toBe([...mc.missions.keys()][0]);
  });

  it('a restarted client with an empty ledger recovers the same Mission from the server by intent key', async () => {
    const first = eve(mc);
    await first.submitMission('k1', proposal); mc.authorize('k1');
    mc.failNext('enterprise.submit', 'LOSE_RESPONSE');
    const lost = await first.submitMission('k1', proposal);
    const restarted = await eve(mc).submitMission('k1', proposal);
    expect(restarted).toMatchObject({ status: 'EXISTING', missionId: lost.missionId });
    expect(mc.missions.size).toBe(1);
  });

  it('concurrent callers share one flight; independent clients converge on one Mission', async () => {
    const r = eve(mc);
    await r.submitMission('k1', proposal); mc.authorize('k1');
    const results = await Promise.all(Array.from({ length: 5 }, () => r.submitMission('k1', proposal)));
    expect(new Set(results.map(x => x.missionId)).size).toBe(1);
    expect(mc.callsFor('enterprise.submit')).toHaveLength(1);
    const other = await Promise.all([eve(mc).submitMission('k1', proposal), eve(mc).submitMission('k1', proposal)]);
    expect(other.every(x => x.missionId === results[0].missionId)).toBe(true);
    expect(mc.missions.size).toBe(1);
  });

  it('refuses the same intent key with different content, locally, before any write', async () => {
    const r = eve(mc);
    await r.submitMission('k1', proposal);
    const writes = () => mc.callsFor('enterprise.propose').length + mc.callsFor('enterprise.submit').length;
    const before = writes();
    await expect(r.submitMission('k1', { ...proposal, title: 'Different' })).rejects.toThrow('MISSIONCONTROL_INTENT_KEY_CONFLICT');
    await expect(eve(mc).submitMission('k1', { ...proposal, title: 'Different' })).rejects.toThrow('MISSIONCONTROL_INTENT_KEY_CONFLICT');
    expect(writes()).toBe(before);
  });

  it('gives up after bounded uncertain attempts, never creating a duplicate, and keeps the proposal in the ledger', async () => {
    const ledger = new InMemorySubmissionLedger(), r = eve(mc, ledger);
    await r.submitMission('k1', proposal); mc.authorize('k1');
    for (let i = 0; i < 3; i++) mc.failNext('enterprise.submit', 'FAIL_BEFORE_APPLY');
    await expect(r.submitMission('k1', proposal)).rejects.toThrow('MISSIONCONTROL_SUBMISSION_UNCERTAIN');
    expect(mc.missions.size).toBe(0);
    expect((await ledger.get('k1'))?.proposalId).toBeTruthy();
    expect(await r.submitMission('k1', proposal)).toMatchObject({ status: 'CREATED' });
    expect(mc.missions.size).toBe(1);
  });

  it('does not retry a definitive server denial', async () => {
    const r = eve(mc);
    await r.submitMission('k1', proposal);
    mc.proposals.get('k1')!.digest = 'sha256:' + 'e'.repeat(64);
    mc.authorize('k1');
    await expect(r.submitMission('k1', proposal)).rejects.toThrow();
    expect(mc.callsFor('enterprise.submit')).toHaveLength(0);
  });
});

describe('disconnect mid-execution and reconnect', () => {
  it('reconciles to the authoritative server state, never to the cached one', async () => {
    const ledger = new InMemorySubmissionLedger(), r = eve(mc, ledger);
    await r.submitMission('k1', proposal); mc.authorize('k1');
    const { missionId } = await r.submitMission('k1', proposal);
    mc.startExecution(missionId!);
    const before = await r.reconcileMission('k1');
    expect(before).toMatchObject({ status: 'MISSION', mission: { state: 'IN_PROGRESS' }, authoritative: true, changed: true });

    mc.failNext('enterprise.read', 'FAIL_BEFORE_APPLY'); mc.failNext('enterprise.read', 'FAIL_BEFORE_APPLY'); mc.failNext('enterprise.read', 'FAIL_BEFORE_APPLY');
    await expect(r.reconcileMission('k1')).rejects.toThrow();
    expect((await ledger.get('k1'))?.lastObserved?.missionState).toBe('IN_PROGRESS');

    mc.verify(missionId!); // happens while the client is offline
    const after = await r.reconcileMission('k1');
    expect(after).toMatchObject({ status: 'MISSION', mission: { state: 'AWAITING_ACCEPTANCE' }, changed: true, previousState: 'IN_PROGRESS' });
    expect(after.status === 'MISSION' && after.workOrders.map(w => w.state)).toEqual(['DONE']);
    expect((await ledger.get('k1'))?.lastObserved?.missionState).toBe('AWAITING_ACCEPTANCE');
  });

  it('survives a lost read acknowledgment by re-reading', async () => {
    const r = eve(mc);
    await r.submitMission('k1', proposal); mc.authorize('k1');
    const { missionId } = await r.submitMission('k1', proposal);
    mc.failNext('enterprise.read', 'LOSE_RESPONSE');
    expect(await r.reconcileMission('k1')).toMatchObject({ status: 'MISSION', missionId });
  });

  it('reports the pre-Mission stages honestly', async () => {
    const r = eve(mc);
    expect(await r.reconcileMission('nope')).toEqual({ status: 'NO_PROPOSAL' });
    await r.submitMission('k1', proposal);
    expect(await r.reconcileMission('k1')).toMatchObject({ status: 'AWAITING_OWNER_AUTHORIZATION' });
    mc.authorize('k1');
    expect(await r.reconcileMission('k1')).toMatchObject({ status: 'NOT_SUBMITTED' });
  });
});

describe('contract v2 additive read fields', () => {
  it('surfaces Attempts and structured decisions when present, and tolerates their absence on v1', async () => {
    for (const v2 of [false, true]) {
      const server = new FakeMissionControl(fakeConfig(), v2), r = eve(server);
      await r.submitMission('k1', proposal); server.authorize('k1');
      const { missionId } = await r.submitMission('k1', proposal);
      server.startExecution(missionId!); server.verify(missionId!);
      const view = await r.reconcileMission('k1');
      expect(view.status === 'MISSION' && view.attempts.length).toBe(v2 ? 1 : 0);
      expect(view.status === 'MISSION' && view.decisions.map(d => [d.kind, d.code, d.actionable])).toEqual(v2 ? [['FINAL_ACCEPTANCE', 'MISSION_ACCEPTANCE_REQUIRED', true]] : []);
      if (v2) expect(view.status === 'MISSION' && view.attempts[0]).toMatchObject({ purpose: 'IMPLEMENTATION', status: 'COMPLETED', executionPhase: 'TERMINAL' });
    }
  });
});

describe('permit readStatus', () => {
  beforeEach(() => { mc.missions.set('m', { id: 'm', title: 't', state: 'IN_PROGRESS', planDigest: 'sha256:' + 'a'.repeat(64), workOrders: [{ id: 'wo-1', title: 'w', state: 'IN_PROGRESS' }], verified: false, accepted: false }); mc.addPermit('m'); });

  it('signs the documented readPermitStatus command and is allowed on the control purpose', async () => {
    const { client } = permitSide(mc);
    await client.readStatus('permit-1', 'status-1');
    expect(mc.calls[0]).toMatchObject({ path: 'sofieExecutionPermits:readStatus', capability: 'enterprise.readPermitStatus', commandId: 'status-1',
      payload: { schema: 'mc-permit-status-read/v1', connectionId: 'connection', permitId: 'permit-1' } });
  });

  it('classifies the view as informational and flags what MissionControl itself reports', async () => {
    const { permits } = permitSide(mc);
    expect(await permits.readStatus('permit-1')).toMatchObject({ informational: true, phase: 'ACTIVE', fence: null, anomalies: [] });
    mc.permits.get('permit-1')!.admissions.push('admit-2');
    expect((await permits.readStatus('permit-1')).anomalies).toContain('MULTIPLE_ADMISSION_RECEIPTS');
  });

  it('exposes a revoke that MyEve has not yet fenced locally', async () => {
    const { permits } = permitSide(mc);
    await permits.requestCancel('permit-1');
    expect(await permits.readStatus('permit-1')).toMatchObject({ phase: 'AUTHORITY_REMOVED', fence: { required: true, operation: 'revoke' } });
  });

  it('rejects a status for a different permit and malformed or extended payloads', async () => {
    const { client } = permitSide(mc);
    const real = mc.fetch;
    const wrong = new InstalledMissionControlClient({ ...fakeConfig(), purpose: 'control' }, (async (u: any, i: any) => {
      const r = await real(u, i), b = await r.json(); return Response.json({ ...b, value: { ...b.value, permitId: 'other' } });
    }) as typeof fetch);
    await expect(wrong.readStatus('permit-1')).rejects.toThrow('MISSIONCONTROL_RESPONSE_BINDING');
    const extended = new InstalledMissionControlClient({ ...fakeConfig(), purpose: 'control' }, (async (u: any, i: any) => {
      const r = await real(u, i), b = await r.json(); return Response.json({ ...b, value: { ...b.value, executionAuthority: 'FULL' } });
    }) as typeof fetch);
    await expect(extended.readStatus('permit-1')).rejects.toThrow();
    void client;
  });
});

describe('requestCancel semantics', () => {
  beforeEach(() => { mc.missions.set('m', { id: 'm', title: 't', state: 'IN_PROGRESS', planDigest: 'sha256:' + 'a'.repeat(64), workOrders: [{ id: 'wo-1', title: 'w', state: 'IN_PROGRESS' }], verified: false, accepted: false }); mc.addPermit('m'); });

  it('uses a deterministic correlation id and revokes only the permit', async () => {
    const { permits } = permitSide(mc);
    const out = await permits.requestCancel('permit-1');
    expect(out).toMatchObject({ status: 'CANCEL_REQUESTED', correlationId: cancelCorrelationId('permit-1'), replay: false });
    expect(mc.calls.find(c => c.capability === 'enterprise.requestPermitCancel')?.payload).toEqual({ schema: 'mc-permit-cancel-request/v1', connectionId: 'connection',
      permitId: 'permit-1', correlationId: cancelCorrelationId('permit-1'), reason: 'OWNER_CANCELED_WORK' });
    expect(mc.permits.get('permit-1')?.control?.operation).toBe('revoke');
    expect(mc.mission('m').state).toBe('IN_PROGRESS');
  });

  it('is idempotent: repeats, other reasons and fresh processes send nothing more', async () => {
    const { permits } = permitSide(mc);
    await permits.requestCancel('permit-1');
    expect(await permits.requestCancel('permit-1')).toMatchObject({ status: 'ALREADY_CANCELED' });
    expect(await permitSide(mc).permits.requestCancel('permit-1', 'WORK_ABANDONED')).toMatchObject({ status: 'ALREADY_CANCELED' });
    expect(mc.callsFor('enterprise.requestPermitCancel')).toHaveLength(1);
    expect(mc.cancels.size).toBe(1);
  });

  it('concurrent cancels share one request', async () => {
    const { permits } = permitSide(mc);
    await Promise.all([permits.requestCancel('permit-1'), permits.requestCancel('permit-1'), permits.requestCancel('permit-1')]);
    expect(mc.callsFor('enterprise.requestPermitCancel')).toHaveLength(1);
  });

  it('lost acknowledgment: reconciles through readStatus without a second cancel', async () => {
    const { permits } = permitSide(mc);
    mc.failNext('enterprise.requestPermitCancel', 'LOSE_RESPONSE');
    expect(await permits.requestCancel('permit-1')).toMatchObject({ status: 'CANCEL_REQUESTED', reconciled: true });
    expect(mc.callsFor('enterprise.requestPermitCancel')).toHaveLength(1);
  });

  it('request that never arrived: retries with the same correlation id', async () => {
    const { permits } = permitSide(mc);
    mc.failNext('enterprise.requestPermitCancel', 'FAIL_BEFORE_APPLY');
    expect(await permits.requestCancel('permit-1')).toMatchObject({ status: 'CANCEL_REQUESTED' });
    const sent = mc.callsFor('enterprise.requestPermitCancel');
    expect(sent).toHaveLength(2);
    expect(new Set(sent.map(c => c.payload.correlationId)).size).toBe(1);
    expect(new Set(sent.map(c => c.commandId)).size).toBe(2);
    expect(mc.cancels.size).toBe(1);
  });

  it('upgrades a disable_new fence to a revoke', async () => {
    const { permits } = permitSide(mc);
    const row = mc.permits.get('permit-1')!; row.revokedAt = 1; row.control = { sequence: 1, operation: 'disable_new', reason: 'PLAN_SUPERSEDED', requestedAt: 1 };
    expect(await permits.requestCancel('permit-1')).toMatchObject({ status: 'CANCEL_REQUESTED' });
    expect(row.control?.operation).toBe('revoke');
  });

  it.each([['WorkOrder DONE', 'IN_PROGRESS', 'DONE'], ['Mission AWAITING_ACCEPTANCE', 'AWAITING_ACCEPTANCE', 'IN_PROGRESS'], ['Mission DONE', 'DONE', 'IN_PROGRESS']])(
    'refuses to cancel verified or final work (%s) and sends nothing', async (_n, missionState, workOrderState) => {
      mc.setState('m', missionState, workOrderState);
      const { permits } = permitSide(mc);
      expect(await permits.requestCancel('permit-1')).toMatchObject({ status: 'REFUSED_FINAL' });
      expect(mc.callsFor('enterprise.requestPermitCancel')).toHaveLength(0);
      expect(mc.permits.get('permit-1')?.revokedAt).toBeUndefined();
    });

  it('does not retry a server denial (unknown permit)', async () => {
    const { permits } = permitSide(mc);
    await expect(permits.requestCancel('nope')).rejects.toThrow('MISSIONCONTROL_COMMAND_DENIED');
    expect(mc.calls.filter(c => c.path.endsWith('readStatus'))).toHaveLength(1);
  });

  it('gives up after bounded uncertain attempts', async () => {
    const { permits } = permitSide(mc);
    for (let i = 0; i < 3; i++) mc.failNext('enterprise.requestPermitCancel', 'FAIL_BEFORE_APPLY');
    await expect(permits.requestCancel('permit-1')).rejects.toThrow('MISSIONCONTROL_CANCEL_UNCERTAIN');
    expect(mc.cancels.size).toBe(0);
  });
});

describe('authoritative outcome retrieval', () => {
  const setup = async () => {
    const r = eve(mc);
    await r.submitMission('k1', proposal); mc.authorize('k1');
    const { missionId } = await r.submitMission('k1', proposal);
    mc.startExecution(missionId!);
    const view = await r.reconcileMission('k1');
    return { r, missionId: missionId!, planDigest: view.status === 'MISSION' ? view.plan!.digest : '' };
  };

  it('reports NOT_ESTABLISHED until independent verification exists', async () => {
    const { r, missionId, planDigest } = await setup();
    const out = await r.retrieveVerifiedOutcome(missionId, planDigest);
    expect(out).toMatchObject({ status: 'NOT_ESTABLISHED' });
    expect('result' in out).toBe(false);
  });

  it('never derives an outcome from WorkOrder or Mission state', async () => {
    const { r, missionId, planDigest } = await setup();
    mc.setState(missionId, 'AWAITING_ACCEPTANCE', 'DONE'); // unverified claim
    expect((await r.reconcileMission('k1'))).toMatchObject({ mission: { state: 'AWAITING_ACCEPTANCE' } });
    expect(await r.retrieveVerifiedOutcome(missionId, planDigest)).toMatchObject({ status: 'NOT_ESTABLISHED' });
  });

  it('returns the signed verified outcome with owner acceptance kept separate', async () => {
    const { r, missionId, planDigest } = await setup();
    mc.verify(missionId);
    const out = await r.retrieveVerifiedOutcome(missionId, planDigest);
    expect(out).toMatchObject({ status: 'VERIFIED', ownerAcceptance: 'PENDING', missionId });
    expect(out.status === 'VERIFIED' && out.result.workOrders.every(w => w.gate === 'PASS' && w.independentlyVerified)).toBe(true);
    expect(out.status === 'VERIFIED' && out.freshUntil).toBeGreaterThan(Date.now());
  });

  it('rejects a Result whose signature was tampered with', async () => {
    const { missionId, planDigest } = await setup();
    mc.verify(missionId);
    const tamper = (async (u: any, i: any) => { const r = await mc.fetch(u, i), b = await r.json();
      if (b.value?.authentication) b.value.authentication.signature = 'sha256:' + '0'.repeat(64); return Response.json(b); }) as typeof fetch;
    const r = new MissionControlReconciler(mc.config, { send: tamper, sleep: noSleep, maxAttempts: 2 });
    await expect(r.retrieveVerifiedOutcome(missionId, planDigest)).rejects.toThrow('ENTERPRISE_RESULT_AUTHENTICATION');
  });

  it('rejects a stale plan digest without returning an outcome', async () => {
    const { r, missionId } = await setup();
    mc.verify(missionId);
    await expect(r.retrieveVerifiedOutcome(missionId, 'sha256:' + 'f'.repeat(64))).rejects.toThrow('ENTERPRISE_COMMAND_DENIED');
    expect(mc.callsFor('enterprise.result')).toHaveLength(1);
  });

  it('retries reads after a dropped connection but never serves a cached outcome during an outage', async () => {
    const { r, missionId, planDigest } = await setup();
    mc.verify(missionId);
    mc.failNext('enterprise.result', 'LOSE_RESPONSE');
    expect(await r.retrieveVerifiedOutcome(missionId, planDigest)).toMatchObject({ status: 'VERIFIED' });
    for (let i = 0; i < 3; i++) mc.failNext('enterprise.result', 'FAIL_BEFORE_APPLY');
    await expect(r.retrieveVerifiedOutcome(missionId, planDigest)).rejects.toThrow();
  });
});
