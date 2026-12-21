import { expect, it, vi } from "vitest";
import { markNavDriven } from "@/ui/workbench/contracts/conformanceGate";
import { createDefaultLayout, createIdFactory, openSurface, registerPaneContribution } from "@/ui/workbench/protocol";
import { surfaceFramePolicyFor } from "../surfaceFrameLayout";
import { surfaceFrameActions } from "../surfaceFrameActions";

it("refuses an occupied move destination before dispatch; a rail singleton's Split opens a New pane picker, never a copy", () => {
  registerPaneContribution({ id: "frame-singleton", kind: "native", title: "Singleton", cardinality: 1, Render: () => null });
  const ids = createIdFactory();
  const page = { kind: "page" as const, params: { contributionId: "frame-singleton" } };
  const main = openSurface(createDefaultLayout(ids), { ...page, regionAffinity: "main", navProvenance: markNavDriven("to") }, ids);
  const rail = openSurface(main.state, { ...page, regionAffinity: "right" }, ids);
  const port = {
    state: rail.state,
    closeSurface: vi.fn(), splitSurface: vi.fn(), moveSurface: vi.fn(),
    restoreMaximizedSurface: vi.fn(), maximizeSurface: vi.fn(), floatSurface: vi.fn(),
    closeFloatingSurface: vi.fn(), dockFloatingSurface: vi.fn(),
  };
  const actions = surfaceFrameActions(surfaceFramePolicyFor({
    port, surface: rail.state.surfaces[rail.surfaceId]!, placement: "rail", decl: null,
  }));
  const move = actions.find((candidate) => candidate.id === "move-to-main")!;
  expect(move.enabled).toBe(false);
  expect(move.reason).toBeTruthy();
  move.run();
  expect(port.moveSurface).not.toHaveBeenCalled();
  // The rail's Split pairs with another tab or, alone, a New pane picker: it
  // never duplicates the one-per-region surface (Reviewer, gate 1 code hold 5).
  for (const id of ["split-right", "split-down"]) {
    const action = actions.find((candidate) => candidate.id === id)!;
    expect(action.enabled, id).toBe(true);
    action.run();
  }
  expect(port.splitSurface).toHaveBeenCalledTimes(2);
  for (const call of port.splitSurface.mock.calls) {
    expect(call[0]).toBe(rail.surfaceId);
    expect(call[2]).toMatchObject({ kind: "picker", regionAffinity: "right" });
  }
});

it("still refuses a singleton's Split where it would duplicate the pane (main)", () => {
  registerPaneContribution({ id: "frame-singleton-main", kind: "native", title: "Singleton", cardinality: 1, Render: () => null });
  const ids = createIdFactory();
  const main = openSurface(createDefaultLayout(ids), { kind: "page" as const, params: { contributionId: "frame-singleton-main" }, regionAffinity: "main", navProvenance: markNavDriven("to") }, ids);
  const port = {
    state: main.state,
    closeSurface: vi.fn(), splitSurface: vi.fn(), moveSurface: vi.fn(),
    restoreMaximizedSurface: vi.fn(), maximizeSurface: vi.fn(), floatSurface: vi.fn(),
    closeFloatingSurface: vi.fn(), dockFloatingSurface: vi.fn(),
  };
  const actions = surfaceFrameActions(surfaceFramePolicyFor({
    port, surface: main.state.surfaces[main.surfaceId]!, placement: "main", decl: null,
  }));
  const split = actions.find((candidate) => candidate.id === "split-right")!;
  expect(split.enabled).toBe(false);
  expect(split.reason).toBe("one per region");
  split.run();
  expect(port.splitSurface).not.toHaveBeenCalled();
});

it("dispatches Move to right rail from main when unlocked and refuses when right already holds a singleton", () => {
  registerPaneContribution({ id: "frame-movable", kind: "native", title: "Movable", Render: () => null });
  registerPaneContribution({ id: "frame-singleton-right", kind: "native", title: "Singleton", cardinality: 1, Render: () => null });
  const ids = createIdFactory();
  const portBase = {
    closeSurface: vi.fn(), splitSurface: vi.fn(), moveSurface: vi.fn(),
    restoreMaximizedSurface: vi.fn(), maximizeSurface: vi.fn(), floatSurface: vi.fn(),
    closeFloatingSurface: vi.fn(), dockFloatingSurface: vi.fn(),
  };

  const movableMain = openSurface(
    createDefaultLayout(ids),
    { kind: "page", params: { contributionId: "frame-movable" }, regionAffinity: "main", navProvenance: markNavDriven("to") },
    ids,
  );
  const moveAction = surfaceFrameActions(surfaceFramePolicyFor({
    port: { ...portBase, state: movableMain.state },
    surface: movableMain.state.surfaces[movableMain.surfaceId]!,
    placement: "main",
    decl: null,
  })).find((candidate) => candidate.id === "move-to-right")!;
  expect(moveAction.enabled).toBe(true);
  moveAction.run();
  expect(portBase.moveSurface).toHaveBeenCalledWith(movableMain.surfaceId, "right");

  const dupIds = createIdFactory();
  const singletonPage = { kind: "page" as const, params: { contributionId: "frame-singleton-right" } };
  const inMain = openSurface(createDefaultLayout(dupIds), { ...singletonPage, regionAffinity: "main", navProvenance: markNavDriven("to") }, dupIds);
  const inBoth = openSurface(inMain.state, { ...singletonPage, regionAffinity: "right" }, dupIds);
  const refused = surfaceFrameActions(surfaceFramePolicyFor({
    port: { ...portBase, state: inBoth.state },
    surface: inBoth.state.surfaces[inMain.surfaceId]!,
    placement: "main",
    decl: null,
  })).find((candidate) => candidate.id === "move-to-right")!;
  expect(refused.enabled).toBe(false);
  expect(refused.reason).toBe("right rail already has this surface");
});
