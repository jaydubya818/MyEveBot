/** Presentation-only helpers for the Work inbox. They read fields the inbox
 * already returns and never change Work state, authority or accounting. */
import type { WorkLane } from "@/lib/product/work-state";

export interface WorkRowIdentity { id: string; title: string; version?: number | string | null }

const ELLIPSIS = "…";

/** Shortest id suffix (at least minLength characters) that is unique among the
 * given ids, shown with a leading ellipsis. Falls back to the full id when no
 * unique suffix exists, so two different ids never get the same reference. */
export function uniqueWorkReferences(ids: readonly string[], minLength = 8): Map<string, string> {
  const distinct = [...new Set(ids)];
  const references = new Map<string, string>();
  for (const id of distinct) {
    let reference = id;
    for (let length = Math.min(minLength, id.length); length < id.length; length++) {
      const suffix = id.slice(-length);
      if (distinct.every(other => other === id || !other.endsWith(suffix))) { reference = ELLIPSIS + suffix; break; }
    }
    references.set(id, reference);
  }
  return references;
}

/** Titles compared after trimming, collapsing whitespace and case folding.
 * Returns the ids whose title is shared with another row. */
export function duplicateTitleIds(rows: readonly WorkRowIdentity[]): Set<string> {
  const byTitle = new Map<string, string[]>();
  for (const row of rows) {
    const key = row.title.trim().replace(/\s+/g, " ").toLocaleLowerCase();
    byTitle.set(key, [...(byTitle.get(key) ?? []), row.id]);
  }
  return new Set([...byTitle.values()].filter(ids => ids.length > 1).flat());
}

/** Context for a row whose title is shared. Only the Work identity and the
 * Work's own version are shown: the inbox does not say whether a retained
 * result belongs to the current version, so no result text is shown here. */
export function workRowContext(row: WorkRowIdentity, reference: string): { reference: string; version: string | null; text: string; accessibleName: string } {
  const version = row.version === null || row.version === undefined || row.version === "" ? null : String(row.version);
  const text = `Work ID ${reference}${version ? ` · Work version ${version}` : ""}`;
  return { reference, version, text, accessibleName: `${row.title.trim()} (Work ID ${reference}${version ? `, Work version ${version}` : ""})` };
}

/** What the Work "Needs You" filter contains. It overlaps with the Needs You
 * decisions page rather than being separate from it. */
export const WORK_LANE_SCOPE: Partial<Record<WorkLane | "Active", string>> = {
  "Needs You": "Work whose current state needs your attention: for example a result to review, an outcome that could not be confirmed or completed, or a pending decision. Decisions and exact-action approvals are answered on the Needs You page, so an item can appear in both places.",
};

export const DECISIONS_EMPTY_TITLE = "No decisions shown";
export const DECISIONS_SCOPE_NOTE = "This page shows decisions and the exact-action approvals you can answer here. Work can still need your attention for other reasons, such as a result to review or an unconfirmed outcome.";
export const WORK_NEEDS_YOU_HREF = "/work?state=Needs%20You";

export type InboxViewState = "signed-out" | "error" | "loading" | "stale" | "current";
export function inboxViewState(state: { data: unknown; error: null | "failed" | "signed-out"; stale: boolean }): InboxViewState {
  if (state.error === "signed-out") return "signed-out";
  if (state.error) return "error";
  if (state.data === null) return "loading";
  return state.stale ? "stale" : "current";
}

/** Freshness text. The time is when this browser received the shown Work, not
 * when the server observed it. Only current and stale views have text. */
export function inboxFreshnessText(viewState: InboxViewState, receivedAtLabel: string | null): string | null {
  if (viewState === "current") return receivedAtLabel ? `Received by this browser at ${receivedAtLabel}.` : null;
  if (viewState === "stale") return `The latest refresh did not complete. ${receivedAtLabel ? `Showing Work received by this browser at ${receivedAtLabel}.` : "Showing Work received earlier."} Refresh is retried automatically while this page is visible.`;
  return null;
}
