import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SurfaceTitleBar } from "./SurfaceTitleBar";

describe("SurfaceTitleBar", () => {
  it("renders a title and an action cluster with caller-owned chrome classes", () => {
    const markup = renderToStaticMarkup(
      <SurfaceTitleBar
        className="fixture-bar"
        titleClassName="fixture-title"
        titleContent="Thread"
        titleText="Thread"
        actionsClassName="fixture-actions"
        actions={<button type="button">Close</button>}
      />,
    );

    expect(markup).toContain('class="fixture-bar"');
    expect(markup).toContain('class="fixture-title"');
    expect(markup).toContain('title="Thread"');
    expect(markup).toContain('class="fixture-actions"');
    expect(markup).toContain("<button");
  });

  it("can render a drag-region title and a spacer titlebar", () => {
    const dragMarkup = renderToStaticMarkup(
      <SurfaceTitleBar
        as="div"
        className="fixture-drag"
        data-tauri-drag-region
        titleAs="div"
        titleClassName="fixture-drag-title"
        titleContent="Detached"
        titleProps={{ "data-tauri-drag-region": true }}
      />,
    );
    const spacerMarkup = renderToStaticMarkup(
      <SurfaceTitleBar
        className="fixture-spacer-bar"
        spacer
        spacerClassName="fixture-spacer"
      />,
    );

    expect(dragMarkup).toContain("<div");
    expect(dragMarkup).toContain("data-tauri-drag-region");
    expect(dragMarkup).toContain('class="fixture-drag-title"');
    expect(spacerMarkup).toContain('class="fixture-spacer"');
    expect(spacerMarkup).toContain('aria-hidden="true"');
  });
});
