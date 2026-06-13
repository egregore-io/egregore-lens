import { describe, expect, it } from "vitest";
import {
  buildRailContract,
  createUnavailableCapabilities,
  DEFAULT_HEADER_CHROME,
} from "@/ui/workbench/contracts";
import type { SurfaceOpenInput } from "@/ui/workbench/protocol";
import { openActionBoardRailSurface } from "./ActionBoardRail";

describe("ActionBoardRail contract helpers", () => {
  it("opens project-scoped Action Board surfaces through layout capability", () => {
    const opened: SurfaceOpenInput[] = [];
    const contract = buildRailContract({
      id: "left",
      label: "Action Board",
      composition: {
        kind: "single",
        pane: { surfaceId: "action-board" },
        paneChrome: "none",
        backdrop: "full-rail",
      },
      header: DEFAULT_HEADER_CHROME,
      capabilities: {
        ...createUnavailableCapabilities("test"),
        layout: {
          available: true,
          openSurface(input) {
            opened.push(input);
            return "surface-action-board";
          },
          focusSurface() {},
          updateSurfaceParams() {},
        },
      },
    });

    const result = openActionBoardRailSurface({
      contract,
      extensionId: "lens.action-board",
      params: {
        filter: "all",
        project: "Project One",
        projectId: "p1",
        q: "",
        view: "list",
      },
    });

    expect(result).toBe("surface-action-board");
    expect(opened).toEqual([
      {
        extensionId: "lens.action-board",
        extensionSurfaceId: "action-board",
        kind: "extension",
        params: {
          filter: "all",
          project: "Project One",
          projectId: "p1",
          q: "",
          view: "list",
        },
        placement: "tab",
        regionAffinity: "main",
        title: "Action Board",
      },
    ]);
  });

  it("does not open through a side channel when layout is unavailable", () => {
    const contract = buildRailContract({
      id: "left",
      label: "Action Board",
      composition: {
        kind: "single",
        pane: { surfaceId: "action-board" },
        paneChrome: "none",
        backdrop: "full-rail",
      },
      header: DEFAULT_HEADER_CHROME,
      capabilities: createUnavailableCapabilities("test"),
    });

    const result = openActionBoardRailSurface({
      contract,
      extensionId: "lens.action-board",
      params: { filter: "today", project: "", projectId: "", q: "", view: "list" },
    });

    expect(result).toBeNull();
  });
});
