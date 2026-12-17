import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { journeyCostText, type JourneyAccounting } from "@/lib/digital-worker/model-accounting";
import { CostCoverageNotice, costCoverageDisclosure } from "./cost-coverage";

// Synthetic accounting values only.
const base: JourneyAccounting = { currency: "USD", unit: "microUSD", observedAt: "2026-12-16T00:00:00.000Z", sofieMicrousd: 0, factoryMicrousd: 0, nativeMicrousd: 0, settledMicrousd: 0, reservedMicrousd: 0, unknownExposureMicrousd: 0, coverage: "UNAVAILABLE", externalCharges: "NOT_REPRESENTED" };
const EXCLUDED = "Provider charges outside the model ledger and infrastructure costs are not included.";

describe("journey cost coverage disclosure (v2)", () => {
  it("renders one consistent note for every coverage state, always stating exclusions", () => {
    for (const coverage of ["COMPLETE", "UNSETTLED", "UNAVAILABLE"] as const) {
      const html = renderToStaticMarkup(<CostCoverageNotice cost={{ ...base, coverage }}/>);
      expect(html).toContain('role="note"');
      expect(html).toContain(`data-cost-coverage="${coverage}"`);
      expect(html).toContain("Model ledger coverage: ");
      expect(html).toContain(EXCLUDED);
    }
  });
  it("discloses unavailable coverage with zero amounts as not evidence of total spend", () => {
    const d = costCoverageDisclosure(base);
    expect(d.title).toBe("Model ledger coverage: unavailable");
    expect(d.body).toContain("not evidence of total spend");
    expect(d.complete).toBe(false);
  });
  it("applies the same incompleteness wording when settled amounts are not zero", () => {
    for (const coverage of ["UNSETTLED", "UNAVAILABLE"] as const) {
      const d = costCoverageDisclosure({ ...base, coverage, settledMicrousd: 1200, sofieMicrousd: 1200 });
      expect(d.body).toContain("not evidence of total spend");
    }
  });
  it("mentions unknown exposure whenever it is recorded, including complete coverage", () => {
    for (const coverage of ["COMPLETE", "UNSETTLED", "UNAVAILABLE"] as const)
      expect(costCoverageDisclosure({ ...base, coverage, reservedMicrousd: 50, unknownExposureMicrousd: 50 }).body).toContain("exposure whose outcome is unknown");
    expect(costCoverageDisclosure({ ...base, coverage: "COMPLETE" }).body).not.toContain("unknown");
  });
  it("does not describe complete coverage as total spend or as a warning", () => {
    const d = costCoverageDisclosure({ ...base, coverage: "COMPLETE" });
    expect(d.complete).toBe(true);
    expect(d.body).not.toContain("not evidence");
    expect(renderToStaticMarkup(<CostCoverageNotice cost={{ ...base, coverage: "COMPLETE" }}/>)).not.toContain("owner-notice");
  });
  it("leaves the existing ledger text and amounts unchanged", () => {
    const text = journeyCostText(base);
    expect(text).toContain("Coverage: UNAVAILABLE");
    expect(text).toContain("$0.000000 settled");
  });
});

it("distinguishes missing accounting from a zero total", () => {
  const html = renderToStaticMarkup(<CostCoverageNotice/>);
  expect(html).toContain('data-cost-coverage="MISSING"');
  expect(html).toContain("total cost is unknown");
});
