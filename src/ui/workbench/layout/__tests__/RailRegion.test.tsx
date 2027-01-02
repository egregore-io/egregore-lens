// @vitest-environment jsdom
import { useState } from "react";
import { fireEvent, render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import {
  buildRailContract,
  createUnavailableCapabilities,
  type RailCompositionMode,
} from "@/ui/workbench/contracts";
import { RailRegion } from "../RailRegion";

const header = {
  mode: "overlay" as const,
  insetBlockStart: "48px",
  safeAreaClassName: "lens-header-offset",
};

const capabilities = createUnavailableCapabilities("fixture");

function rail(composition: RailCompositionMode) {
  return buildRailContract({
    id: "left",
    label: "Rail",
    composition,
    header,
    regionChrome: {
      safeAreaClassName: "lens-region-header-offset",
      styleVars: {
        "--lens-contract-header-inset-block-start": "48px",
      },
    },
    capabilities,
  });
}

describe("RailRegion", () => {
  it("renders single-pane rails full-rail without pane controls", () => {
    const contract = rail({
      kind: "single",
      pane: { surfaceId: "projects", title: "Projects" },
      paneChrome: "none",
      backdrop: "full-rail",
    });

    const markup = renderToStaticMarkup(
      <RailRegion
        contract={contract}
        renderPane={(pane) => <div data-pane={pane.surfaceId}>{pane.title}</div>}
      />,
    );

    expect(markup).toContain('data-rail-controls="none"');
    expect(markup).toContain('data-rail-backdrop="full-rail"');
    expect(markup).toContain("lens-region-header-offset");
    expect(markup).toContain('data-pane="projects"');
    expect(markup).not.toContain('role="tablist"');
    expect(markup).not.toContain("lens-rail-tile-frame-chrome");
  });

  it("renders tab controls only for tabbed rail contracts", () => {
    const contract = rail({
      kind: "tabs",
      panes: [
        { surfaceId: "projects", title: "Projects" },
        { surfaceId: "settings", title: "Settings" },
      ],
      activePaneId: "settings",
      paneChrome: "tabs",
      backdrop: "full-rail",
    });

    const markup = renderToStaticMarkup(
      <RailRegion
        contract={contract}
        renderPane={(pane) => <div data-pane={pane.surfaceId}>{pane.title}</div>}
      />,
    );

    expect(markup).toContain('role="tablist"');
    expect(markup).toContain('data-active="true"');
    expect(markup).toContain('data-pane="settings"');
    expect(markup).not.toContain('data-pane="projects"');
  });

  it("suppresses tab controls when the chrome policy is none", () => {
    const contract = buildRailContract({
      id: "left",
      label: "Rail",
      composition: {
        kind: "tabs",
        panes: [
          { surfaceId: "projects", title: "Projects" },
          { surfaceId: "settings", title: "Settings" },
        ],
        activePaneId: "projects",
        paneChrome: "tabs",
        backdrop: "full-rail",
      },
      controls: "none",
      header,
      capabilities,
    });

    const markup = renderToStaticMarkup(
      <RailRegion
        contract={contract}
        renderPane={(pane) => <div data-pane={pane.surfaceId}>{pane.title}</div>}
      />,
    );

    expect(markup).not.toContain('role="tablist"');
    expect(markup).toContain('data-pane="projects"');
  });

  it("renders tile frames and split handles from tiled rail contracts", () => {
    const contract = rail({
      kind: "tiles",
      panes: [
        { surfaceId: "files", title: "Files" },
        { surfaceId: "outline", title: "Outline" },
      ],
      initialTree: {
        id: "rail-split",
        type: "split",
        direction: "column",
        sizes: [0.55, 0.45],
        children: [
          { id: "files-leaf", type: "leaf", surfaceId: "files" },
          { id: "rail-secondary-leaf", type: "leaf", surfaceId: "outline" },
        ],
      },
      paneChrome: "tile-frame",
      backdrop: "framed",
    });

    const markup = renderToStaticMarkup(
      <RailRegion
        contract={contract}
        renderPane={(pane) => <div data-pane={pane.surfaceId}>{pane.title}</div>}
      />,
    );

    expect(markup).toContain('data-rail-controls="tile-frame"');
    expect(markup).toContain("lens-rail-tile-frame-chrome");
    expect(markup).toContain('role="separator"');
    expect(markup).toContain('data-pane="files"');
    expect(markup).toContain('data-pane="outline"');
  });

  it("keeps a single roving tab stop and restores focus to the committed active tab after Delete and Backspace", () => {
    function Harness() {
      const [panes, setPanes] = useState([
        { surfaceId: "files", title: "Files", closable: true },
        { surfaceId: "logs", title: "Logs", closable: true },
        { surfaceId: "notes", title: "Notes", closable: true },
      ]);
      const [activePaneId, setActivePaneId] = useState("logs");
      const contract = buildRailContract({
        id: "right",
        label: "Rail",
        composition: {
          kind: "tabs",
          panes,
          activePaneId,
          paneChrome: "tabs",
          backdrop: "framed",
        },
        header,
        regionChrome: { safeAreaClassName: "lens-region-header-offset", styleVars: {} },
        controls: "tabs",
        capabilities,
        actions: {
          focusPane: (id) => setActivePaneId(id),
          closePane: (id) => {
            setPanes((prev) => {
              const next = prev.filter((pane) => pane.surfaceId !== id);
              setActivePaneId((current) => (current === id ? next[0]?.surfaceId ?? "" : current));
              return next;
            });
          },
        },
      });
      return <RailRegion contract={contract} renderPane={(pane) => <div>{pane.title}</div>} />;
    }

    const view = render(<Harness />);
    const tabs = view.getAllByRole("tab");
    expect(tabs.map((tab) => tab.tabIndex)).toEqual([-1, 0, -1]);
    tabs[1]!.focus();
    fireEvent.keyDown(tabs[1]!, { key: "Delete" });
    const afterDelete = view.getAllByRole("tab");
    expect(afterDelete).toHaveLength(2);
    // Committed active pane is Files (index 0): focus, aria-selected, and tabIndex must agree.
    expect(afterDelete[0]!.getAttribute("aria-selected")).toBe("true");
    expect(afterDelete[0]!.tabIndex).toBe(0);
    expect(afterDelete[1]!.tabIndex).toBe(-1);
    expect(document.activeElement).toBe(afterDelete[0]);

    fireEvent.keyDown(afterDelete[0]!, { key: "Backspace" });
    const afterBackspace = view.getAllByRole("tab");
    expect(afterBackspace).toHaveLength(1);
    expect(afterBackspace[0]!.getAttribute("aria-selected")).toBe("true");
    expect(afterBackspace[0]!.tabIndex).toBe(0);
    expect(document.activeElement).toBe(afterBackspace[0]);
  });
});
