import { describe, expect, it } from "vitest";
import { DECISIONS_EMPTY_TITLE, DECISIONS_SCOPE_NOTE, WORK_LANE_SCOPE, WORK_NEEDS_YOU_HREF, duplicateTitleIds, inboxFreshnessText, inboxViewState, uniqueWorkReferences, workRowContext } from "./work-inbox-model";

// Synthetic data only. Presentation helpers: no network, no Work state changes.
describe("work inbox presentation model (v2)", () => {
  it("never gives two different ids the same reference, even when their last 8 characters match", () => {
    const ids = ["work-A-aaaabbbb", "work-B-aaaabbbb", "x-aaaabbbb", "aaaabbbb", "work-C-ccccdddd"];
    const refs = uniqueWorkReferences(ids);
    expect(new Set(refs.values()).size).toBe(ids.length);
    expect(refs.get("work-C-ccccdddd")).toBe("…ccccdddd");
    expect(refs.get("aaaabbbb")).toBe("aaaabbbb"); // no unique suffix: full id
    expect(refs.get("work-A-aaaabbbb")).toBe("…A-aaaabbbb");
    for (const [id, ref] of refs) expect(id.endsWith(ref.replace(/^…/, ""))).toBe(true);
  });
  it("uses the full id for short ids and is stable for the same input", () => {
    expect(uniqueWorkReferences(["w1", "w2"]).get("w1")).toBe("w1");
    expect([...uniqueWorkReferences(["a-123456789", "b-123456789"])]).toEqual([...uniqueWorkReferences(["a-123456789", "b-123456789"])]);
  });
  it("flags only titles shared after trimming, spacing and case folding", () => {
    expect([...duplicateTitleIds([{ id: "a", title: "Stage 2: Review" }, { id: "b", title: " stage 2:  review " }, { id: "c", title: "Other" }])].sort()).toEqual(["a", "b"]);
  });
  it("shows only Work identity and Work version, never result text", () => {
    const context = workRowContext({ id: "work-1", title: " Stage 3 ", version: 3, result: "Historical result" } as never, "…work-1");
    expect(context.text).toBe("Work ID …work-1 · Work version 3");
    expect(context.accessibleName).toBe("Stage 3 (Work ID …work-1, Work version 3)");
    expect(JSON.stringify(context)).not.toContain("Historical result");
    expect(workRowContext({ id: "w", title: "T", version: null }, "w").text).toBe("Work ID w");
  });
  it("maps refresh state to one view state", () => {
    expect(inboxViewState({ data: null, error: null, stale: false })).toBe("loading");
    expect(inboxViewState({ data: null, error: "failed", stale: false })).toBe("error");
    expect(inboxViewState({ data: null, error: "signed-out", stale: false })).toBe("signed-out");
    expect(inboxViewState({ data: {}, error: null, stale: true })).toBe("stale");
    expect(inboxViewState({ data: {}, error: null, stale: false })).toBe("current");
  });
  it("describes freshness as browser receipt time and never claims a stale view is refreshing successfully", () => {
    expect(inboxFreshnessText("current", "12:00:00")).toBe("Received by this browser at 12:00:00.");
    expect(inboxFreshnessText("current", null)).toBeNull();
    const stale = inboxFreshnessText("stale", "12:00:00")!;
    expect(stale).toContain("The latest refresh did not complete.");
    expect(stale).toContain("received by this browser at 12:00:00");
    expect(stale).not.toMatch(/Refreshing…|up to date|Last updated/);
    expect(inboxFreshnessText("stale", null)).toContain("Showing Work received earlier.");
    for (const state of ["loading", "error", "signed-out"] as const) expect(inboxFreshnessText(state, "12:00:00")).toBeNull();
  });
  it("states overlapping navigation scope without claiming separation or completeness", () => {
    expect(WORK_LANE_SCOPE["Needs You"]).toContain("can appear in both places");
    expect(WORK_LANE_SCOPE["Needs You"]).not.toMatch(/separately|only/);
    expect(DECISIONS_SCOPE_NOTE).toContain("you can answer here");
    expect(DECISIONS_SCOPE_NOTE).not.toMatch(/\bonly\b|caught up/);
    expect(DECISIONS_EMPTY_TITLE).toBe("No decisions shown");
    expect(new URL(WORK_NEEDS_YOU_HREF, "https://example.invalid").searchParams.get("state")).toBe("Needs You");
  });
});
