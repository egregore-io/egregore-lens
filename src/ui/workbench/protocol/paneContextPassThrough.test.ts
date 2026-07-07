import { describe, expect, it } from "vitest";
import { surfaceOpenInputFromInstance, type SurfaceInstance } from "./tiling";
import { surfaceToPane } from "@/ui/workbench/surfaces/surfacePaneBridge";
import {
  createDefaultLayout,
  createIdFactory,
  openSurface,
  restoreRegion,
  splitSurface,
  floatSurface,
  dockFloatingSurface,
  updateSurfaceParams,
} from "./layoutReducer";

const ctx = { subject: { kind: "lens.thread", id: "t1" } };
const base = (over: Partial<SurfaceInstance> = {}): SurfaceInstance => ({
  id: "s1",
  kind: "chat",
  title: "Chat",
  closePolicy: "close-leaf",
  regionAffinity: "main",
  ...over,
});

describe("pane context pass-through", () => {
  it("surfaceOpenInputFromInstance copies paneContextBinding", () => {
    expect(surfaceOpenInputFromInstance(base({ paneContextBinding: ctx })).paneContextBinding).toEqual(ctx);
  });
  it("surfaceOpenInputFromInstance omits paneContextBinding when absent", () => {
    expect("paneContextBinding" in surfaceOpenInputFromInstance(base())).toBe(false);
  });
  it("surfaceToPane copies paneContextBinding onto the WorkbenchPane", () => {
    expect(surfaceToPane(base({ paneContextBinding: ctx }), true).paneContextBinding).toEqual(ctx);
  });
  // A1 (Bianca nit): a context-only surface never fabricates chat routing.
  it("a surface carrying ONLY paneContextBinding never produces a chatBinding", () => {
    const pane = surfaceToPane(base({ paneContextBinding: ctx }), true);
    expect(pane.chatBinding).toBeUndefined();
    expect("chatBinding" in surfaceOpenInputFromInstance(base({ paneContextBinding: ctx }))).toBe(false);
  });
});

describe("pane context survives real reducer derivation paths (I4)", () => {
  it("splitSurface: a split derived from a context-bearing source carries the same context", () => {
    const ids = createIdFactory();
    const layout = restoreRegion(createDefaultLayout(ids), "right", ids);
    const src = openSurface(layout, { kind: "context", regionAffinity: "right", paneContextBinding: ctx }, ids);
    const srcInstance = src.state.surfaces[src.surfaceId];
    // Real UI split flow: input is derived from the source instance, so the
    // Task-7 spread carries context into materializeSurface's new leaf.
    const split = splitSurface(src.state, src.surfaceId, "row", surfaceOpenInputFromInstance(srcInstance), ids);
    expect(split.surfaceId).not.toBe("");
    expect(split.state.surfaces[split.surfaceId].paneContextBinding).toEqual(ctx);
  });

  it("floatSurface -> dockFloatingSurface preserves context on the moved instance (no rebuild)", () => {
    const ids = createIdFactory();
    const layout = restoreRegion(createDefaultLayout(ids), "right", ids);
    const src = openSurface(layout, { kind: "context", regionAffinity: "right", paneContextBinding: ctx }, ids);
    const floated = floatSurface(src.state, src.surfaceId, ids);
    expect(floated.surfaces[src.surfaceId].paneContextBinding).toEqual(ctx);
    const overlayId = floated.floating[0].id;
    const docked = dockFloatingSurface(floated, overlayId, "right", ids);
    expect(docked.surfaces[src.surfaceId].paneContextBinding).toEqual(ctx);
  });
});

describe("surface title updates travel with surface params", () => {
  it("updateSurfaceParams can rename a mounted surface without reopening it", () => {
    const ids = createIdFactory();
    const layout = restoreRegion(createDefaultLayout(ids), "right", ids);
    const opened = openSurface(
      layout,
      { kind: "context", regionAffinity: "right", title: "Nexus" },
      ids,
    );

    const updated = updateSurfaceParams(
      opened.state,
      opened.surfaceId,
      { mode: "thread", target: "egregore-lens" },
      { title: "# egregore-lens" },
    );

    expect(updated.surfaces[opened.surfaceId].params).toMatchObject({
      mode: "thread",
      target: "egregore-lens",
    });
    expect(updated.surfaces[opened.surfaceId].title).toBe("# egregore-lens");
  });
});
