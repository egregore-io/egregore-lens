import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LoadingPlaceholder } from "./LoadingPlaceholder";

describe("LoadingPlaceholder", () => {
  it("renders a context-free busy status with optional spinner", () => {
    const html = renderToStaticMarkup(
      <LoadingPlaceholder
        as="section"
        className="feature-loading"
        label="Loading records"
        spinner
        spinnerSize="lg"
      />,
    );

    expect(html).toContain("<section");
    expect(html).toContain("role=\"status\"");
    expect(html).toContain("aria-busy=\"true\"");
    expect(html).toContain("aria-label=\"Loading records\"");
    expect(html).toContain("lens-loading-placeholder");
    expect(html).toContain("feature-loading");
    expect(html).toContain("lens-loading-placeholder-spinner");
    expect(html).toContain("data-lens-size=\"lg\"");
    expect(html).toContain("<span>Loading records</span>");
  });
});
