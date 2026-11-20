import { describe, expect, it, vi } from "vitest";
import { applyWindowPlacement } from "./applyWindowPlacement";

function port() {
  return {
    moveSurface: vi.fn(),
    floatSurface: vi.fn(),
    openNativeSurfaceWindow: vi.fn(async () => {}),
    closeSurface: vi.fn(),
  };
}

describe("applyWindowPlacement", () => {
  it("tiled → moveSurface (no eviction; moveSurface relocates)", () => {
    const p = port();
    applyWindowPlacement({ mode: "tiled", regionId: "main" }, "s1", p);
    expect(p.moveSurface).toHaveBeenCalledWith("s1", "main");
    expect(p.closeSurface).not.toHaveBeenCalled();
  });
  it("overlay → floatSurface (no closeSurface eviction)", () => {
    const p = port();
    applyWindowPlacement({ mode: "overlay", bounds: undefined }, "s1", p);
    expect(p.floatSurface).toHaveBeenCalledWith("s1", undefined);
    expect(p.closeSurface).not.toHaveBeenCalled();
  });
  it("detached-window → opens the window AND evicts the source (move, not mirror)", async () => {
    const p = port();
    await applyWindowPlacement({ mode: "detached-window", title: "Chat" }, "s1", p);
    expect(p.openNativeSurfaceWindow).toHaveBeenCalledWith({
      surfaceId: "s1",
      title: "Chat",
    });
    // Detach is a move: the surface leaves its tiled source so an emptied rail
    // collapses (via closeSurface → buildRegionVacancyContract).
    expect(p.closeSurface).toHaveBeenCalledWith("s1");
  });

  it("retains the source until native window opening succeeds", async () => {
    const p = port();
    let opened!: () => void;
    p.openNativeSurfaceWindow.mockImplementation(() => new Promise<void>((resolve) => { opened = resolve; }));
    const pending = applyWindowPlacement({ mode: "detached-window", title: "Browser" }, "browser-1", p);
    expect(p.closeSurface).not.toHaveBeenCalled();
    opened();
    await pending;
    expect(p.closeSurface).toHaveBeenCalledWith("browser-1");
  });

  it("keeps the source when native opening rejects", async () => {
    const p = port();
    p.openNativeSurfaceWindow.mockRejectedValueOnce(new Error("window load failed"));
    await applyWindowPlacement({ mode: "detached-window", title: "Browser" }, "browser-1", p);
    expect(p.closeSurface).not.toHaveBeenCalled();
  });
});
