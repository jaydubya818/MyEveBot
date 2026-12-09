# MyEve client: MissionControl reconciliation (gap G6)

Scope: `readStatus`, `requestCancel`, reconnection, state reconciliation, duplicate-submission prevention and authoritative
outcome retrieval, against MissionControl's Sofie endpoints on `integration/qualification-20261207` (`015fe1d`) and the additive
contract in `docs/qualification/sofie-contract-v2.md` (branch `claude/sofie-backend-gaps`, `f8f1e9b`, status: published before
the implementation is complete). Nothing here assumes server behaviour that is not in those two sources.

## What exists (all in `apps/eve/lib/missioncontrol/`)

| Module | Role |
| --- | --- |
| `installed-client.ts` | Adds `readStatus` (`sofieExecutionPermits:readStatus`, `enterprise.readPermitStatus`) and `requestCancel` (`...requestCancel`, `enterprise.requestPermitCancel`) with exact strict response schemas and request/response binding. Both are allowed under the `control` purpose because they only observe or reduce authority. |
| `enterprise-reconciler.ts` | `MissionControlReconciler`: idempotent `submitMission`, `reconcileMission`, `retrieveVerifiedOutcome`; `SubmissionLedger` interface. |
| `permit-reconciler.ts` | `PermitReconciler`: `readStatus` view and idempotent `requestCancel`. |
| `reconcile-util.ts` | Uncertain-vs-definitive failure classification, bounded read retry, single-flight. |
| `consumer.ts` | `sendEnterpriseCommand` gains an optional transport argument (default `fetch`; no behaviour change). |
| `contracts.ts` | `enterprise.read` accepts the v2 additive fields (`attempts`, `decisions`, WorkOrder additions). |
| `mc-fake-fixture.ts`, `reconciliation.test.ts` | Fake MissionControl transport (real HMAC wire format, server semantics mirrored from source) and 35 tests. |

## Semantics

- **Duplicate-submission prevention.** One `intentKey` carries one proposal content (local fingerprint plus the server digest).
  Every submit starts with `enterprise.inspect` by intent key; the server record, not the ledger, decides the next step. A lost
  acknowledgment is resolved by re-inspecting (a Mission id appears, no resubmit). A request that never arrived is resubmitted;
  MissionControl's submit is idempotent per proposal, so the result is the same canonical Mission id. Concurrent callers in one process share a flight; separate
  processes converge through the server. Definitive denials are never retried; uncertain writes are bounded (`maxAttempts`, default 3) and then
  fail with `MISSIONCONTROL_SUBMISSION_UNCERTAIN`.
- **Reconnection and reconciliation.** `reconcileMission(intentKey)` is always a live read (inspect, then read). The cached observation is only used
  to report `changed` and `previousState`; during an outage the call throws rather than returning stale state.
- **`requestCancel`.** Correlation id is deterministic per permit (`myeve-cancel:<permitId>`), because MissionControl correlates retries by
  correlation id, not command id. Flow: read status; refuse (`REFUSED_FINAL`) if the WorkOrder is `DONE` or the Mission is `AWAITING_ACCEPTANCE`/`DONE`;
  return `ALREADY_CANCELED` without a write if a `revoke` fence exists; otherwise send, and on an uncertain failure read status before any retry.
  It only revokes MyEve's own permit; Mission, WorkOrder and accounting stay MissionControl decisions.
- **`readStatus`.** Informational and unsigned (as on the server). The view reports phase, fence state (`required` when MyEve has not yet
  acknowledged a fence; apply it through the signed `readControl`/`acknowledgeControl` path) and anomalies such as `MULTIPLE_ADMISSION_RECEIPTS` (known defect G7).
  It never yields an outcome.
- **Outcome retrieval.** `retrieveVerifiedOutcome` returns `VERIFIED` only from the HMAC-signed `enterprise.result` (bound to request, command id and
  exact Plan digest, independently verified, gate PASS). WorkOrder or Mission `DONE`, `qualityGate` and permit status are never promoted. Not cached.
  Owner acceptance is reported separately.

## Limitations and exact server deltas

1. **Cancel guard is client-side only.** `sofieExecutionPermitState:requestCancel` never reads Mission/WorkOrder state, so a direct call would
   revoke the permit of verified or final work, and the check-then-cancel pair in the client is a race. Needed: refuse inside `requestCancel`
   (for WorkOrder `DONE`/`CANCELED`/`SUPERSEDED` or Mission `AWAITING_ACCEPTANCE`/`DONE`) with a typed non-error result, e.g. `{status:'NOT_CANCELABLE_FINAL'}`.
2. **No permit discovery.** No endpoint lists permits by Mission/WorkOrder/work id (`sofieExecutionPermits` exposes only `readApproved`,
   `readStatus`, `requestCancel`, `readControl`, ...). After losing local state the client cannot find its `permitId`. Needed: a service-authenticated
   `enterprise.listPermits {missionId|workOrderId}` returning `permitId`s and `status` for the connection.
3. **No Mission-level cancel.** There is no application operation to cancel a Mission or WorkOrder; only the permit can be revoked.
4. **Contract v2 not fully consumed.** `enterprise.result` v2 (`scope: ACCOUNTED_EXECUTION`, accounting/publication/worker, nullable isolated-only fields)
   and `enterprise.artifact` are not parsed yet; the client fails closed (error, never `VERIFIED`) on such a Result. `enterprise.read` v2 additions are parsed
   with only the consumed fields validated, because the contract notes it may still change. Re-check once the backend PR lands.
5. **Ledger is in-memory.** `SubmissionLedger` is an interface with an in-memory implementation; server inspect-by-intent-key makes correctness independent
   of it, but a durable implementation (Postgres, next to `MissionControlBindings`) is a follow-up. The Action Gateway tool path
   (`agent/lib/missioncontrol.ts`) and the owner control poller (`owner-reconciliation.ts`) are not rewired to the reconcilers.
6. **Unsigned reads.** `inspect`, `read` and permit `readStatus` are unsigned (by design on the server); they are bound by digest and a 60 s freshness window only.
7. Expired or revoked proposals are denied by `inspect`/`submit`; the caller must choose a new intent key (surfaced as a denial, never retried).

## Verification

`npx vitest run lib/missioncontrol/reconciliation.test.ts` (35 tests, fake transport only; no MissionControl deployment was contacted).
