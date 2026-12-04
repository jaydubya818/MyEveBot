/**
 * Owner-readable reasons for halted hosted/qdev journeys. Pure: maps a retained halt code to a plain explanation and the next step.
 * The code itself is still shown, so nothing is hidden; unknown codes get a generic line.
 */
const REASONS: Array<[RegExp, string]> = [
  [/POLICY_EVIDENCE_STALE|CAPABILITY_EVIDENCE/, "The Factory's capability approval for this installation has expired. Run the owner renewal on the Mac (hosted-refresh.sh --renew), then send the request again."],
  [/RELAY_LEASE_DENIED|CAPABILITY_PROPAGATION_PENDING|QDEV_RELAY_/, "The Mac Relay did not grant a lease: its policy update had not reached MyFactory and MissionControl, or its credentials expired. Run the owner renewal on the Mac, then send the request again."],
  [/STAGE_ADMISSION_TERMINAL|FACTORY_POLICY|NATIVE_REVALIDATION|HOSTED_PERSON_WORK_LIMIT|HOSTED_MONTHLY_BUDGET/, "MyFactory refused to start the Work before anything ran: a host limit (monthly allowance) or the Factory's configuration did not match this request. Run the preflight on the Mac (hosted-check.sh) to see which one."],
  [/EXPOSURE_UNKNOWN|POST_DISPATCH_AMBIGUOUS|PROVIDER_OUTCOME_UNKNOWN/, "MyFactory started, but the model provider did not confirm the call. The most common cause is the OpenAI account running out of credits or rejecting the request. Check OpenAI billing, then send the request again. Nothing is resent automatically."],
  [/MISSIONCONTROL|QDEV_STAGE_AUTHORITY|ENROLLMENT|CONNECTION/, "MissionControl did not approve the stage: the owner connection or enrollment is missing, expired, or out of date. Run the owner renewal on the Mac, then send the request again."],
  [/VERIFIER/, "The verifier on the Mac was unavailable or refused the candidate. Check that the verifier service is running (hosted-check.sh), then send the request again."],
  [/OWNER_BUSY/, "Another of your requests is still running a paid step. Wait for it to finish, then confirm this one again."],
  [/OWNER_INACTIVE/, "Your owner registration in the accounting ledger expired or was revoked. Run the owner renewal on the Mac (hosted-refresh.sh --renew), then confirm again."],
  [/FENCED|CONSUMED|REPLAY/, "This exact plan was already used. The same wording produces the same plan, so change the request wording slightly and send it again."],
  [/DEADLINE|TIMEOUT/, "The stage ran out of time before it finished."],
  [/RUNTIME_ROLE_UNQUALIFIED|ACCOUNTING|COHORT|CHARTER/, "The accounting ledger for this request is not set up (no funded charter for this exact request). Fund the request on the Mac, then confirm again."],
];

export function haltReason(code: string | undefined): string {
  if (!code) return "The reason was not recorded.";
  for (const [pattern, reason] of REASONS) if (pattern.test(code)) return reason;
  return "The journey stopped on a safety check. Run the preflight on the Mac (hosted-check.sh) for details.";
}
