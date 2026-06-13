import { describe, expect, it } from "vitest";
import { buildContainerContract } from ".";

describe("container contract builder", () => {
  it("keeps tiled container chrome separate from surface identity", () => {
    const container = buildContainerContract({
      kind: "tiled",
      title: "Editor",
      chrome: { titlebar: "tile", dragRegion: false },
      actions: {
        focus() {},
        close() {},
      },
    });

    expect(container.kind).toBe("tiled");
    expect(container.chrome.titlebar).toBe("tile");
    expect("surfaceId" in container).toBe(false);
  });

  it("builds floating containers with bounds and z-order", () => {
    const container = buildContainerContract({
      kind: "floating",
      title: "Context",
      bounds: { x: 10, y: 20, width: 640, height: 480 },
      state: "normal",
      zIndex: 8,
      chrome: { titlebar: "floating", dragRegion: true },
      actions: {
        focus() {},
        close() {},
        dock() {},
      },
    });

    expect(container.kind).toBe("floating");
    expect(container.bounds?.width).toBe(640);
    expect(container.zIndex).toBe(8);
    expect(container.actions.dock).toBeTypeOf("function");
  });

  it("builds native containers with native window actions", () => {
    let minimized = false;
    const container = buildContainerContract({
      kind: "native",
      title: "Native Context",
      chrome: { titlebar: "native", dragRegion: true },
      actions: {
        focus() {},
        close() {},
        minimize() {
          minimized = true;
        },
      },
    });

    container.actions.minimize?.();

    expect(container.kind).toBe("native");
    expect(container.chrome.titlebar).toBe("native");
    expect(minimized).toBe(true);
  });
});
