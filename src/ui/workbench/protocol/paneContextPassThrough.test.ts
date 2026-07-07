import { describe, expect, it } from "vitest";
import { surfaceOpenInputFromInstance, type SurfaceInstance } from "./tiling";
import { surfaceToPane } from "@/ui/workbench/surfaces/surfacePaneBridge";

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
