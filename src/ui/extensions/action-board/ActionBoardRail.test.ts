import { describe, expect, it } from "vitest";
import type { ViewRef } from "@/stores/workbench/navigation/viewRef";
import { openActionBoardRailSurface } from "./ActionBoardRail";

describe("ActionBoardRail contract helpers", () => {
  it("opens project-scoped Action Board surfaces through canonical navigation", () => {
    const navigated: ViewRef[] = [];

    const result = openActionBoardRailSurface({
      extensionId: "lens.action-board",
      navigate: (ref) => navigated.push(ref),
      params: {
        filter: "all",
        project: "Project One",
        projectId: "p1",
        q: "",
        view: "list",
      },
    });

    expect(result).toBeNull();
    expect(navigated).toEqual([
      {
        kind: "extension-surface",
        extensionId: "lens.action-board",
        extensionSurfaceId: "action-board",
        params: {
          filter: "all",
          project: "Project One",
          projectId: "p1",
          q: "",
          view: "list",
        },
        title: "Action Board",
      },
    ]);
  });

  it("does not open through a side channel when navigation is unavailable", () => {
    const result = openActionBoardRailSurface({
      extensionId: "lens.action-board",
      params: { filter: "today", project: "", projectId: "", q: "", view: "list" },
    });

    expect(result).toBeNull();
  });
});
