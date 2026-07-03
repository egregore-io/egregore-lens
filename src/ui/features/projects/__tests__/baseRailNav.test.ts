// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import { resolveRailExitAction, shouldShowBaseRailNav } from "../ProjectsRail";
import type { RailContract } from "@/ui/workbench/contracts";
import type { WorkbenchLayoutState } from "@/ui/workbench/protocol";
import {
  createDefaultLayout,
  createIdFactory,
  openSurface,
} from "@/ui/workbench/protocol/layoutReducer";

describe("shouldShowBaseRailNav", () => {
  it("shows the base nav (New chat) when neither slot nor scope is active", () => {
    expect(shouldShowBaseRailNav(null, null)).toBe(true);
  });
  it("hides the base nav when a rail slot is active", () => {
    expect(shouldShowBaseRailNav({ id: "slot" }, null)).toBe(false);
  });
  it("hides the base nav when a project scope is active", () => {
    expect(shouldShowBaseRailNav(null, { project: { id: "p1" } })).toBe(false);
  });
});

describe("resolveRailExitAction", () => {
  function layoutPorts(state?: WorkbenchLayoutState) {
    return {
      state: state ?? layoutWithActiveMainSurface("chat"),
      closeSurface: vi.fn(),
      openSurface: vi.fn(),
      replaceRegionSurface: vi.fn(),
    };
  }

  function layoutWithActiveMainSurface(kind: "chat" | "extension"): WorkbenchLayoutState {
    const ids = createIdFactory();
    const state = createDefaultLayout(ids);
    if (kind === "chat") return state;
    return openSurface(
      state,
      {
        kind: "extension",
        placement: "tab",
        regionAffinity: "main",
        extensionId: "lens.action-board",
        extensionSurfaceId: "action-board",
        surfaceId: "extension:lens.action-board:action-board:main",
        title: "Action Board",
      },
      ids,
    ).state;
  }

  it("dispatches takeover deactivation through the existing view exit event", () => {
    const seen: string[] = [];
    window.addEventListener("lens:deactivate-workbench-view", (event) => {
      seen.push((event as CustomEvent<{ viewId: string }>).detail.viewId);
    });

    const action = resolveRailExitAction(
      {
        exit: { kind: "deactivate-view", viewId: "settings" },
      } as RailContract,
      layoutPorts(),
    );

    action?.();

    expect(seen).toEqual(["settings"]);
  });

  it("dispatches close-surface exits through the layout port", () => {
    const layout = layoutPorts();
    const action = resolveRailExitAction(
      {
        exit: { kind: "close-surface", surfaceId: "action-board" },
      } as RailContract,
      layout,
    );

    action?.();

    expect(layout.closeSurface).toHaveBeenCalledWith("action-board");
    expect(layout.openSurface).not.toHaveBeenCalled();
    expect(layout.replaceRegionSurface).not.toHaveBeenCalled();
  });

  it("closes the active main extension surface when the rail contract has no explicit exit", () => {
    const layout = layoutPorts(layoutWithActiveMainSurface("extension"));
    const action = resolveRailExitAction(undefined, layout);

    action?.();

    expect(layout.closeSurface).toHaveBeenCalledWith(
      "extension:lens.action-board:action-board:main",
    );
    expect(layout.openSurface).not.toHaveBeenCalled();
    expect(layout.replaceRegionSurface).not.toHaveBeenCalled();
  });

  it("does not manufacture an exit when the active main surface is chat", () => {
    const layout = layoutPorts(layoutWithActiveMainSurface("chat"));
    const action = resolveRailExitAction(undefined, layout);

    expect(action).toBeUndefined();
    expect(layout.closeSurface).not.toHaveBeenCalled();
  });
});
