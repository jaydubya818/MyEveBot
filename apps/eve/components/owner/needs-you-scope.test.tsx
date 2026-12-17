import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DecisionsEmpty } from "./needs-you";

describe("Needs You decisions empty state (v2)", () => {
  it("says what is shown, without claiming nothing needs attention, and links to Work that needs attention", () => {
    const html = renderToStaticMarkup(<DecisionsEmpty history={false}/>);
    expect(html).toContain("No decisions shown");
    expect(html).toContain('data-needs-you-scope="decisions"');
    expect(html).toContain("other reasons");
    expect(html).toContain('href="/work?state=Needs%20You"');
    expect(html).not.toMatch(/caught up|are waiting|\bonly\b/i);
  });
  it("keeps the history empty state unchanged", () => {
    const html = renderToStaticMarkup(<DecisionsEmpty history/>);
    expect(html).toContain("No past decisions");
    expect(html).toContain("Resolved decisions stay here for reference.");
  });
});
