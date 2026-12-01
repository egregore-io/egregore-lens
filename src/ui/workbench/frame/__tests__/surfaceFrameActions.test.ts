/**
 * The general header's ONE action list, by placement policy
 * (docs/contracts/surface-frame.md; Earl 2026-11-25, surface header v2).
 */
import { describe, expect, it, vi } from "vitest";
import {
  SURFACE_FRAME_SHORTCUTS,
  surfaceFrameActions,
  surfaceFrameMenuActions,
  surfaceFramePolicy,
  type SurfaceFrameActionId,
  type SurfaceFramePolicyInput,
} from "../surfaceFrameActions";
import type { SurfacePlacement } from "../surfaceHeader";

const ALL: SurfaceFrameActionId[] = [
  "expand",
  "split-right",
  "split-down",
  "move-to-main",
  "move-to-right",
  "dock-left",
  "dock-right",
  "dock-center",
  "dock-bottom",
  "pop-out",
  "pop-out-window",
  "copy-link",
  "keep-open",
  "close",
  "close-others",
];

function input(placement: SurfacePlacement, extra: Partial<SurfaceFramePolicyInput> = {}): SurfaceFramePolicyInput {
  const handlers = Object.fromEntries(ALL.map((id) => [id, vi.fn()]));
  return {
    placement,
    title: "T-156",
    detachable: true,
    hasSiblings: true,
    link: "T-156",
    keepOpen: { kept: false },
    handlers,
    ...extra,
  };
}

const rowIds = (placement: SurfacePlacement, extra?: Partial<SurfaceFramePolicyInput>) => {
  const order = surfaceFramePolicy(placement).row;
  return surfaceFrameActions(input(placement, extra))
    .filter((a) => a.inRow)
    .map((a) => a.id)
    .sort((a, b) => order.indexOf(a) - order.indexOf(b));
};
const menuIds = (placement: SurfacePlacement, extra?: Partial<SurfaceFramePolicyInput>) =>
  surfaceFrameMenuActions(input(placement, extra)).map((a) => a.id);

describe("one action list, placements differ only by policy", () => {
  it("main, split and rail show expand and close in the row; the rail adds pop out", () => {
    expect(rowIds("main")).toEqual(["expand", "close"]);
    expect(rowIds("split")).toEqual(["expand", "close"]);
    // Mock-up screen 3: pop out · expand · more · close.
    expect(rowIds("rail")).toEqual(["pop-out", "expand", "close"]);
  });

  it("the ⋯ menu offers split, pop out, its own window, copy link and close in every tiled placement", () => {
    for (const placement of ["main", "split", "rail"] as const) {
      const ids = menuIds(placement);
      for (const id of ["expand", "split-right", "split-down", "pop-out", "pop-out-window", "copy-link", "close", "close-others"] as const) {
        expect(ids, `${placement} ${id}`).toContain(id);
      }
    }
    expect(menuIds("rail")).toContain("move-to-main");
    expect(menuIds("rail")).toContain("keep-open");
    expect(menuIds("rail")).not.toContain("move-to-right");
    expect(menuIds("main")).not.toContain("move-to-main");
    expect(menuIds("main")).toContain("move-to-right");
    expect(menuIds("split")).toContain("move-to-main");
    expect(menuIds("split")).toContain("move-to-right");
    expect(
      surfaceFrameMenuActions(input("rail")).find((action) => action.id === "move-to-main"),
    ).toMatchObject({
      label: "Move to center",
      shortcut: "Ctrl+K Ctrl+T",
    });
    expect(
      surfaceFrameMenuActions(input("main")).find((action) => action.id === "move-to-right"),
    ).toMatchObject({
      label: "Move to right rail",
      enabled: true,
    });
  });

  it("withholds native detach until closing the window can return the original pane", () => {
    for (const placement of ["main", "rail", "split"] as const) {
      const model = input(placement);
      const action = surfaceFrameMenuActions(model).find((item) => item.id === "pop-out-window")!;
      expect(action.enabled).toBe(false);
      expect(action.reason).toMatch(/return/);
      action.run();
      expect(model.handlers["pop-out-window"]).not.toHaveBeenCalled();
    }
  });

  it("floating overlays offer dock actions in More menu while modal overlays and windows stay clean", () => {
    expect(rowIds("overlay")).toEqual(["close"]);
    expect(menuIds("overlay")).toEqual([
      "dock-left",
      "dock-right",
      "dock-center",
      "dock-bottom",
      "copy-link",
      "close",
    ]);
    // Modal overlay with only `close` handler has zero menu items (no More button).
    expect(
      surfaceFrameMenuActions({
        placement: "overlay",
        title: "Ticket modal",
        handlers: { close: vi.fn() },
      }),
    ).toEqual([]);
    expect(rowIds("window")).toEqual([]);
    expect(menuIds("window")).toEqual([]);
  });

  it("no dock control exists in tiled or window placements", () => {
    for (const placement of ["main", "split", "rail", "window"] as const) {
      for (const action of surfaceFrameActions(input(placement))) {
        expect(action.id).not.toMatch(/dock/i);
        expect(action.label).not.toMatch(/dock/i);
      }
    }
  });

  it("every row shows its key, from one shortcut table", () => {
    for (const action of surfaceFrameMenuActions(input("rail"))) {
      expect(action.shortcut).toBe(SURFACE_FRAME_SHORTCUTS[action.id]);
    }
    expect(SURFACE_FRAME_SHORTCUTS.expand).toBe("Ctrl+K Ctrl+M");
    expect(SURFACE_FRAME_SHORTCUTS["split-right"]).toBe("Ctrl+\\");
    expect(SURFACE_FRAME_SHORTCUTS.close).toBe("Ctrl+W");
  });

  it("a row that cannot apply stays in the menu, greyed, with the reason; its row icon is not drawn", () => {
    const locked = surfaceFrameActions(input("main", { locked: true }));
    const close = locked.find((a) => a.id === "close")!;
    expect(close.enabled).toBe(false);
    expect(close.reason).toBe("main lane stays open");
    expect(close.inRow).toBe(false);
    const moveToRight = locked.find((a) => a.id === "move-to-right")!;
    expect(moveToRight.enabled).toBe(false);
    expect(moveToRight.reason).toBe("main lane stays open");
    const exclusive = surfaceFrameMenuActions(input("rail", { exclusive: true }));
    expect(exclusive.find((a) => a.id === "split-right")).toMatchObject({ enabled: false, reason: "one ticket per rail" });
    const noLink = surfaceFrameMenuActions(input("main", { link: null }));
    expect(noLink.find((a) => a.id === "copy-link")).toMatchObject({ enabled: false });
  });

  it("running an action calls its handler; a greyed one does nothing", () => {
    const value = input("rail", { locked: true });
    const actions = surfaceFrameActions(value);
    actions.find((a) => a.id === "expand")!.run();
    actions.find((a) => a.id === "close")!.run();
    expect(value.handlers.expand).toHaveBeenCalledTimes(1);
    expect(value.handlers.close).not.toHaveBeenCalled();
  });

  it("expanded, the expand row reads Restore", () => {
    expect(surfaceFrameActions(input("main", { expanded: true })).find((a) => a.id === "expand")!.label).toBe("Restore");
  });
});
