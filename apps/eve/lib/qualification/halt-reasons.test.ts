import { expect, it } from "vitest";
import { haltReason } from "./halt-reasons.ts";

it("explains the halt codes seen in hosted owner runs", () => {
  expect(haltReason("QDEV_HALTED:POLICY_EVIDENCE_STALE")).toMatch(/capability approval .* expired/);
  expect(haltReason("QDEV_HALTED:MISSIONCONTROL_RELAY_LEASE_DENIED")).toMatch(/Mac Relay did not grant a lease/);
  expect(haltReason("QDEV_STAGE_ADMISSION_TERMINAL")).toMatch(/MyFactory refused to start/);
  expect(haltReason("QDEV_EXPOSURE_UNKNOWN")).toMatch(/OpenAI account running out of credits/);
  expect(haltReason("QDEV_FENCED")).toMatch(/already used/);
  expect(haltReason("QDEV_SOMETHING_NEW")).toMatch(/preflight/);
  expect(haltReason(undefined)).toMatch(/not recorded/);
});

it("explains automatic accounting provisioning and provider credit refusals", () => {
  expect(haltReason("QDEV_ROOT_UNCONFIGURED:QDEV_ACCOUNTING_PROVISION_TIMEOUT")).toMatch(/did not set up this request's accounting/);
  expect(haltReason("QDEV_ACCOUNTING_INACTIVE")).toMatch(/sets it up automatically/);
  expect(haltReason("PROVIDER_REFUSED_INSUFFICIENT_QUOTA")).toMatch(/no credits\. Nothing was charged/);
});
