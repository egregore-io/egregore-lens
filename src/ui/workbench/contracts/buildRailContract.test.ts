import { describe, expect, it } from "vitest";
import {
  buildRailContract,
  buildRailContractFromPanes,
  createUnavailableCapabilities,
  workbenchPaneForRailSeed,
  type RailContract,
  type TileNodeSeed,
} from ".";
import type { WorkbenchPane } from "../protocol";

const header = {
  mode: "overlay" as const,
  insetBlockStart: "48px",
  safeAreaClassName: "lens-header-offset",
};

const regionChrome = {
  inlineSize: "320px",
  safeAreaClassName: "lens-region-header-offset",
  styleVars: {
    "--lens-contract-header-inset-block-start": "48px",
    "--lens-contract-region-inline-size": "320px",
  },
};

function pane(partial: Partial<WorkbenchPane> = {}): WorkbenchPane {
  return {
    active: partial.active ?? false,
    chrome: partial.chrome ?? "rail",
    id: partial.id ?? "pane-projects",
    kind: partial.kind ?? "projects",
    slot: partial.slot ?? "left",
    title: partial.title ?? "Projects",
    ...(partial.closable !== undefined ? { closable: partial.closable } : {}),
    ...(partial.componentId !== undefined
      ? { componentId: partial.componentId }
      : {}),
    ...(partial.extensionId !== undefined
      ? { extensionId: partial.extensionId }
      : {}),
    ...(partial.extensionSurfaceId !== undefined
      ? { extensionSurfaceId: partial.extensionSurfaceId }
      : {}),
    ...(partial.params !== undefined ? { params: partial.params } : {}),
    ...(partial.pinned !== undefined ? { pinned: partial.pinned } : {}),
    ...(partial.surfaceId !== undefined ? { surfaceId: partial.surfaceId } : {}),
    ...(partial.associations !== undefined
      ? { associations: partial.associations }
      : {}),
  };
}

describe("rail contract builder", () => {
  it("derives single-pane full-rail projects and coding rails from panes", () => {
    const projects = buildRailContractFromPanes({
      id: "left",
      panes: [pane({ id: "pane-projects", title: "Projects" })],
      activePaneId: "pane-projects",
      header,
      regionChrome,
    });
    const coding = buildRailContractFromPanes({
      id: "left",
      panes: [
        pane({
          id: "extension:lens.projects:project-coding-files:left",
          kind: "extension",
          title: "Files",
          extensionId: "lens.projects",
          extensionSurfaceId: "project-coding-files",
          surfaceId: "project-coding-files",
          params: { projectId: "p1", sessionId: "s1" },
        }),
      ],
      activePaneId: null,
      header,
      regionChrome,
    });

    expect(projects?.composition).toMatchObject({
      kind: "single",
      paneChrome: "none",
      backdrop: "full-rail",
    });
    expect(projects?.chrome.controls).toBe("none");
    expect(projects?.chrome.region.styleVars).toBe(regionChrome.styleVars);
    expect(coding?.composition.kind).toBe("single");
    if (coding?.composition.kind !== "single") {
      throw new Error("expected coding rail to be single-pane");
    }
    expect(coding.composition.pane.surfaceId).toBe("project-coding-files");
    expect(coding.composition.pane.paneId).toBe(
      "extension:lens.projects:project-coding-files:left",
    );
    expect(workbenchPaneForRailSeed(coding, coding.composition.pane)?.params).toEqual({
      projectId: "p1",
      sessionId: "s1",
    });
  });

  it("round-trips rail pane associations through contract seeds", () => {
    const contract = buildRailContractFromPanes({
      id: "left",
      panes: [
        pane({
          id: "pane-files",
          kind: "explorer",
          associations: [
            {
              type: "scaffold",
              scaffoldKey: "file_manager",
              role: "context",
              direction: "bidirectional",
            },
          ],
        }),
      ],
      header,
    });

    expect(contract?.composition.kind).toBe("single");
    if (contract?.composition.kind !== "single") {
      throw new Error("expected single rail");
    }
    expect(contract.composition.pane.associations).toEqual([
      {
        type: "scaffold",
        scaffoldKey: "file_manager",
        role: "context",
        direction: "bidirectional",
      },
    ]);
    expect(
      workbenchPaneForRailSeed(contract, contract.composition.pane)?.associations,
    ).toEqual(contract.composition.pane.associations);
  });

  it("derives tabbed rail composition only for multi-pane rails", () => {
    const focused: string[] = [];
    const contract = buildRailContractFromPanes({
      id: "left",
      panes: [
        pane({ id: "pane-projects", title: "Projects" }),
        pane({ id: "pane-settings", kind: "settings", title: "Settings" }),
      ],
      activePaneId: "pane-settings",
      header,
      actions: {
        focusPane(id) {
          focused.push(id);
        },
      },
    });

    expect(contract?.composition.kind).toBe("tabs");
    if (contract?.composition.kind !== "tabs") {
      throw new Error("expected tabbed rail");
    }
    expect(contract.chrome.controls).toBe("tabs");
    expect(contract.composition.activePaneId).toBe("pane-settings");
    expect(contract.capabilities.rail.available).toBe(true);
    if (contract.capabilities.rail.available) {
      contract.capabilities.rail.setActivePane?.("pane-projects");
    }
    expect(focused).toEqual(["pane-projects"]);
  });

  // Task 4a-rail: buildRailContractFromPanes threads exit through to the contract.
  it("threads exit from BuildRailContractFromPanesInput onto the resulting RailContract", () => {
    const exit = { kind: "deactivate-view" as const, viewId: "coding" };
    const contract = buildRailContractFromPanes({
      id: "left",
      panes: [
        pane({
          id: "extension:lens.projects:project-coding-files:left",
          kind: "extension",
          title: "Files",
          extensionId: "lens.projects",
          extensionSurfaceId: "project-coding-files",
          surfaceId: "project-coding-files",
        }),
      ],
      activePaneId: null,
      header,
      exit,
    });

    expect(contract?.exit).toEqual(exit);
  });

  it("leaves RailContract.exit undefined when no exit is passed to buildRailContractFromPanes", () => {
    const contract = buildRailContractFromPanes({
      id: "left",
      panes: [pane({ id: "pane-projects", title: "Projects" })],
      activePaneId: "pane-projects",
      header,
    });

    expect(contract?.exit).toBeUndefined();
  });

  it("builds explicit tiled rail contracts with tile-frame controls", () => {
    const initialTree: TileNodeSeed = {
      id: "rail-split",
      type: "split",
      direction: "column",
      sizes: [0.6, 0.4],
      children: [
        { id: "files-leaf", type: "leaf", surfaceId: "files" },
        { id: "outline-leaf", type: "leaf", surfaceId: "outline" },
      ],
    };
    const contract: RailContract = buildRailContract({
      id: "left",
      label: "Review",
      composition: {
        kind: "tiles",
        panes: [
          { surfaceId: "files", title: "Files" },
          { surfaceId: "outline", title: "Outline" },
        ],
        initialTree,
        paneChrome: "tile-frame",
        backdrop: "framed",
      },
      header,
      capabilities: createUnavailableCapabilities("fixture"),
    });

    expect(contract.chrome.controls).toBe("tile-frame");
    expect(contract.chrome.safeAreaClassName).toBe(header.safeAreaClassName);
    expect(contract.composition.kind).toBe("tiles");
    if (contract.composition.kind === "tiles") {
      expect(contract.composition.initialTree).toBe(initialTree);
    }
  });
});
