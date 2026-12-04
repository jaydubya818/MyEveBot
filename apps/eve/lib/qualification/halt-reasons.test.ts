import { expect, it } from "vitest";
import { haltReason } from "./halt-reasons.ts";

it("explains the halt codes seen in hosted owner runs", () => {
  expect(haltReason("QDEV_HALTED:POLICY_EVIDENCE_STALE")).toMatch(/capability approval .* expired/);
  expect(haltReason("QDEV_HALTED:MISSIONCONTROL_RELAY_LEASE_DENIED")).toMatch(/Mac Relay did not grant a lease/);
  expect(haltReason("QDEV_STAGE_ADMISSION_TERMINAL")).toMatch(/MyFactory refused to start/);
  expect(haltReason("QDEV_EXPOSURE_UNKNOWN")).toMatch(/OpenAI account running out of credits/);
  expect(haltReason("QDEV_FENCED")).toMatch(/already used.*change the request wording/);
  expect(haltReason("QDEV_ROOT_UNCONFIGURED:QDEV_OWNER_BUSY")).toMatch(/still running a paid step/);
  expect(haltReason("QDEV_OWNER_INACTIVE")).toMatch(/owner registration .* expired or was revoked/);
  expect(haltReason("QDEV_SOMETHING_NEW")).toMatch(/preflight/);
  expect(haltReason(undefined)).toMatch(/not recorded/);
});
