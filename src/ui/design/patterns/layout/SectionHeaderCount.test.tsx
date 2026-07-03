import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SectionHeaderCount } from "./SectionHeaderCount";

describe("SectionHeaderCount", () => {
  it("renders a title and trailing count with caller-owned element types", () => {
    const html = renderToStaticMarkup(
      <SectionHeaderCount
        as="header"
        className="feature-head"
        leading={<span className="feature-icon">I</span>}
        title="Open work"
        titleAs="h2"
        titleClassName="feature-title"
        count={3}
        countClassName="feature-count"
      >
        <button type="button">Action</button>
      </SectionHeaderCount>,
    );

    expect(html).toContain('<header class="lens-section-header-count feature-head"');
    expect(html).toContain('class="feature-icon"');
    expect(html).toContain('<h2 class="lens-section-header-count-title feature-title">Open work</h2>');
    expect(html).toContain('<span class="lens-section-header-count-value feature-count">3</span>');
    expect(html).toContain("<button");
  });

  it("omits the count slot when count is null", () => {
    const html = renderToStaticMarkup(
      <SectionHeaderCount title="Notes" count={null} />,
    );

    expect(html).toContain("Notes");
    expect(html).not.toContain("lens-section-header-count-value");
  });
});
