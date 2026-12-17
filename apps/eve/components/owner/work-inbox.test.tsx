import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { WorkInboxView } from "@/lib/product/work-inbox";
import { InboxFreshness, WorkInbox, WorkLaneScope, WorkList } from "./work-inbox";

// Synthetic rows mirroring the observed case: five Needs You items with one stage title whose ids share their last 8 characters.
const row = (n: number, overrides: Record<string, unknown> = {}) => ({
  id: `work-${n}-synthetic-aaaabbbb`, title: "Stage 3: Review the candidate", lane: "Needs You", detail: "A current decision needs your attention.",
  display: { status: "Needs You", tone: "attention", summary: "Sofie needs your judgment before this Work can move forward.", verified: false, checksPassed: 0, checksTotal: 0, currentResult: false },
  result: `Historical result ${n}`, resultId: `result-${n}`, version: 7, generation: 1, agentName: null, threadId: null, ...overrides,
});
const rows = (items: unknown[]) => items as unknown as WorkInboxView["works"];
const attr = (html: string, name: string) => [...html.matchAll(new RegExp(`${name}="([^"]+)"`, "g"))].map(m => m[1]);

describe("Work inbox rows (v2, presentation only)", () => {
  it("gives five same-titled rows with colliding id suffixes distinct visible references and distinct accessible names", () => {
    const html = renderToStaticMarkup(<WorkList items={rows([1, 2, 3, 4, 5].map(n => row(n)))}/>);
    const refs = attr(html, "data-work-ref");
    expect(refs).toHaveLength(5);
    expect(new Set(refs).size).toBe(5);
    const names = attr(html, "aria-label");
    expect(names).toHaveLength(5);
    expect(new Set(names).size).toBe(5);
    for (const name of names) expect(name.startsWith("Stage 3: Review the candidate (Work ID ")).toBe(true);
    expect(html.match(/>Stage 3: Review the candidate</g)).toHaveLength(5);
    expect(html.match(/data-work-id=/g)).toHaveLength(5);
  });
  it("does not show a retained result next to the current Work version", () => {
    const html = renderToStaticMarkup(<WorkList items={rows([row(1), row(2)])}/>);
    expect(html).not.toContain("Historical result");
    expect(html).not.toContain("Latest result");
    expect(html).toContain("Work version 7");
  });
  it("keeps the title as the accessible name and adds nothing when titles are distinct", () => {
    const html = renderToStaticMarkup(<WorkList items={rows([row(1, { title: "Alpha" }), row(2, { title: "Beta" })])}/>);
    expect(html).not.toContain("aria-label");
    expect(html).not.toContain("data-work-context");
    expect(html).not.toContain("data-work-ref");
    expect(html).not.toContain("data-title-shared");
  });
  it("states the overlapping scope of the Work Needs You filter and links to the Needs You page", () => {
    const html = renderToStaticMarkup(<WorkLaneScope lane="Needs You"/>);
    expect(html).toContain('data-work-lane-scope="Needs You"');
    expect(html).toContain("can appear in both places");
    expect(html).toContain('href="/needs-you"');
    expect(renderToStaticMarkup(<WorkLaneScope lane="Active"/>)).toBe("");
  });
  it("marks a stale view after a failed refresh with the receipt time, and nothing for loading or errors", () => {
    const at = Date.UTC(2026, 11, 16, 12, 0, 0);
    const stale = renderToStaticMarkup(<InboxFreshness viewState="stale" receivedAt={at} formatTime={() => "12:00:00"}/>);
    expect(stale).toContain('role="status"');
    expect(stale).toContain("data-work-inbox-stale");
    expect(stale).toContain("The latest refresh did not complete.");
    expect(stale).toContain(`data-received-at="${new Date(at).toISOString()}"`);
    const current = renderToStaticMarkup(<InboxFreshness viewState="current" receivedAt={at} formatTime={() => "12:00:00"}/>);
    expect(current).toContain("Received by this browser at 12:00:00.");
    for (const viewState of ["loading", "error", "signed-out"] as const) expect(renderToStaticMarkup(<InboxFreshness viewState={viewState} receivedAt={at}/>)).toBe("");
  });
  it("renders a perceptible loading state before any data arrives", () => {
    const html = renderToStaticMarkup(<WorkInbox/>);
    expect(html).toContain('data-state="loading"');
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain("Loading your Work…");
    expect(html).not.toContain("Received by this browser");
  });
});

it("keeps matching references across Today sections and filters on one page", () => {
  const page = rows([row(1), row(2, { lane: "Ready" })]);
  const together = renderToStaticMarkup(<WorkList items={page}/>);
  const separate = page.map(item => renderToStaticMarkup(<WorkList items={[item]} page={page}/>)).join("");
  expect(attr(separate, "data-work-ref")).toHaveLength(2);
  expect(attr(separate, "data-work-ref")).toEqual(attr(together, "data-work-ref"));
});
