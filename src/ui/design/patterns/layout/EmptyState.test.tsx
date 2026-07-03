import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { EmptyState } from "./EmptyState";

describe("EmptyState", () => {
  it("renders title, body, and supplemental children through one context-free shell", () => {
    const html = renderToStaticMarkup(
      <EmptyState
        title="No records"
        body={<span className="detail-copy">Create one to begin.</span>}
        className="feature-empty"
      >
        <button type="button">Create</button>
      </EmptyState>,
    );

    expect(html).toContain("lens-empty-state");
    expect(html).toContain("feature-empty");
    expect(html).toContain("<strong>No records</strong>");
    expect(html).toContain("detail-copy");
    expect(html).toContain("Create one to begin.");
    expect(html).toContain("<button");
  });
});
