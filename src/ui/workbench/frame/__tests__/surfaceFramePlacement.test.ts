import { expect, it, vi } from "vitest";
import { markNavDriven } from "@/ui/workbench/contracts/conformanceGate";
import { createDefaultLayout, createIdFactory, openSurface, registerPaneContribution } from "@/ui/workbench/protocol";
import { surfaceFramePolicyFor } from "../surfaceFrameLayout";
import { surfaceFrameActions } from "../surfaceFrameActions";

it("refuses a singleton split and an occupied move destination before dispatch", () => {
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
  for (const id of ["split-right", "split-down", "move-to-main"]) {
    const action = actions.find((candidate) => candidate.id === id)!;
    expect(action.enabled, id).toBe(false);
    expect(action.reason).toBeTruthy();
    action.run();
  }
  expect(port.moveSurface).not.toHaveBeenCalled();
  expect(port.splitSurface).not.toHaveBeenCalled();
});
