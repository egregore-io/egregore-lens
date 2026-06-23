import { describe, expect, it, vi } from "vitest";
import { applyWindowPlacement } from "./applyWindowPlacement";

function port() {
  return {
    moveSurface: vi.fn(),
    floatSurface: vi.fn(),
    openNativeSurfaceWindow: vi.fn(async () => {}),
  };
}

describe("applyWindowPlacement", () => {
  it("tiled → moveSurface", () => {
    const p = port();
    applyWindowPlacement({ mode: "tiled", regionId: "main" }, "s1", p);
    expect(p.moveSurface).toHaveBeenCalledWith("s1", "main");
  });
  it("overlay → floatSurface", () => {
    const p = port();
    applyWindowPlacement({ mode: "overlay", bounds: undefined }, "s1", p);
    expect(p.floatSurface).toHaveBeenCalledWith("s1", undefined);
  });
  it("detached-window → openNativeSurfaceWindow", () => {
    const p = port();
    applyWindowPlacement({ mode: "detached-window", title: "Chat" }, "s1", p);
    expect(p.openNativeSurfaceWindow).toHaveBeenCalledWith({
      surfaceId: "s1",
      title: "Chat",
    });
  });
});
