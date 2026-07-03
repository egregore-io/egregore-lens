import { describe, expect, it } from "vitest";
import type { WorkbenchPane, WorkbenchLayoutState } from "@/ui/workbench/protocol";
import { getWorkbenchView } from "@/ui/workbench/protocol";
import "@/ui/workbench/views/register";
import { activeViewCompositionForWorkbenchState } from "./TiledWorkbench";

function region(id: keyof WorkbenchLayoutState["regions"]) {
  return {
    id,
    mode: id === "main" ? "open" : "closed",
    capabilities: {
      close: id !== "main",
      collapse: id !== "main",
      resize: id !== "main",
      tile: true,
    },
    tree: null,
    activeSurfaceId: id === "main" ? "extension:lens.projects:project-coding:main" : null,
    size: 0,
  } satisfies WorkbenchLayoutState["regions"][typeof id];
}

function layoutWithCodingMain(params: Record<string, unknown> = {}): WorkbenchLayoutState {
  return {
    schemaVersion: 2,
    activeRegionId: "main",
    activeSurfaceId: "extension:lens.projects:project-coding:main",
    regions: {
      bottom: region("bottom"),
      left: region("left"),
      main: region("main"),
      right: region("right"),
    },
    surfaces: {
      "extension:lens.projects:project-coding:main": {
        id: "extension:lens.projects:project-coding:main",
        kind: "extension",
        title: "Coding Mode",
        closePolicy: "locked",
        regionAffinity: "main",
        extensionId: "lens.projects",
        extensionSurfaceId: "project-coding",
        params,
      },
    },
    floating: [],
    maximized: null,
  };
}

function codingFilesPane(params: Record<string, unknown>): WorkbenchPane {
  return {
    active: true,
    chrome: "rail",
    id: "extension:lens.projects:project-coding-files:left",
    kind: "extension",
    slot: "left",
    title: "Files",
    componentId: "extension:lens.projects:project-coding-files",
    extensionId: "lens.projects",
    extensionSurfaceId: "project-coding-files",
    surfaceId: "project-coding-files",
    params,
  };
}

describe("TiledWorkbench active view composition", () => {
  it("rebuilds coding rail composition with activation params from the live rail pane", () => {
    const view = getWorkbenchView("coding");
    const composition = activeViewCompositionForWorkbenchState(
      view,
      layoutWithCodingMain(),
      [
        codingFilesPane({
          projectId: "project-1",
          sessionId: "session-1",
          edit: "transient",
        }),
      ],
    );

    const left = composition?.rails.left?.composition;
    expect(left?.kind).toBe("single");
    if (left?.kind !== "single") throw new Error("expected single left rail");
    expect(left.pane.params).toEqual({
      projectId: "project-1",
      sessionId: "session-1",
    });
  });
});
