import type { JourneyAccounting } from "@/lib/digital-worker/model-accounting";

const EXCLUDED = "Provider charges outside the model ledger and infrastructure costs are not included.";

/** One disclosure for every coverage state, used wherever journey accounting is
 * shown. Read-only: it never changes amounts, reservations or the ledger. */
export function costCoverageDisclosure(cost: JourneyAccounting): { title: string; body: string; complete: boolean } {
  const unknown = cost.unknownExposureMicrousd > 0 ? " Reserved amounts include an exposure whose outcome is unknown." : "";
  if (cost.coverage === "COMPLETE")
    return { complete: true, title: "Model ledger coverage: complete", body: `The model ledger accounts for this journey.${unknown} ${EXCLUDED}` };
  const incomplete = " Amounts shown, including any $0 amount, are not evidence of total spend.";
  if (cost.coverage === "UNAVAILABLE")
    return { complete: false, title: "Model ledger coverage: unavailable", body: `The model ledger could not account for this journey, so the amounts in Proof are not a complete cost record.${incomplete}${unknown} ${EXCLUDED}` };
  return { complete: false, title: "Model ledger coverage: not yet settled", body: `Some model charges are reserved or not yet settled, so the amounts in Proof may change.${incomplete}${unknown} ${EXCLUDED}` };
}

export function CostCoverageNotice({ cost }: { cost?: JourneyAccounting | null }) {
  if (!cost) return <div className="owner-notice" role="note" data-cost-coverage="MISSING">
    <h3>Model costs unavailable</h3>
    <p>This view has no accounting record for this journey. The total cost is unknown.</p>
  </div>;
  const disclosure = costCoverageDisclosure(cost);
  return <div className={disclosure.complete ? "owner-muted" : "owner-notice"} role="note" data-cost-coverage={cost.coverage}>
    <h3>{disclosure.title}</h3>
    <p>{disclosure.body}</p>
  </div>;
}
