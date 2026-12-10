// T-910 story 1: tab overflow ("⋯ n more", narrow-v3), drop zones, and the
// left rail refusing dragged tabs.
import { describe, expect, it, vi } from "vitest";
import {
  computeTabOverflow,
  isPaneTabDrag,
  PANE_TAB_MIME,
  paneDropZoneAt,
  refusePaneTabDrop,
  tabDropIndex,
} from "./paneTabStripModel";

describe("computeTabOverflow", () => {
  it("shows every tab when they fit", () => {
    expect(computeTabOverflow([100, 100, 100], 0, 400, 88)).toEqual({ visible: [0, 1, 2], hidden: [] });
  });

  it("folds the tabs that do not fit, keeping room for the more button", () => {
    // 5 tabs of 100 in 330: room is 330 - 88 - 3 = 239, so two fit.
    expect(computeTabOverflow([100, 100, 100, 100, 100], 0, 330, 88)).toEqual({
      visible: [0, 1],
      hidden: [2, 3, 4],
    });
  });

  it("always shows the active tab, giving up the last fitting one for it", () => {
    expect(computeTabOverflow([100, 100, 100, 100, 100], 4, 330, 88)).toEqual({
      visible: [0, 4],
      hidden: [1, 2, 3],
    });
  });

  it("does nothing before the strip is measured", () => {
    expect(computeTabOverflow([100, 100], 1, 0, 88).hidden).toEqual([]);
  });
});

describe("paneDropZoneAt", () => {
  const rect = { left: 0, top: 0, width: 400, height: 400 };
  it("an edge splits that way; the middle joins the pane's tabs", () => {
    expect(paneDropZoneAt(rect, 10, 200)).toBe("left");
    expect(paneDropZoneAt(rect, 390, 200)).toBe("right");
    expect(paneDropZoneAt(rect, 200, 10)).toBe("top");
    expect(paneDropZoneAt(rect, 200, 390)).toBe("bottom");
    expect(paneDropZoneAt(rect, 200, 200)).toBe("center");
  });

  it("the strip index is before or after the tab under the pointer", () => {
    expect(tabDropIndex({ left: 100, width: 80 }, 2, 110)).toBe(2);
    expect(tabDropIndex({ left: 100, width: 80 }, 2, 170)).toBe(3);
  });
});

describe("the left rail refuses dragged tabs", () => {
  const transfer = (types: string[]) => ({ types, dropEffect: "move" }) as unknown as DataTransfer;

  it("stops a tab drag before any rail row sees it and refuses the drop", () => {
    const dataTransfer = transfer([PANE_TAB_MIME, "text/plain"]);
    const stopPropagation = vi.fn();
    refusePaneTabDrop({ dataTransfer, stopPropagation });
    expect(stopPropagation).toHaveBeenCalledOnce();
    expect(dataTransfer.dropEffect).toBe("none");
    expect(isPaneTabDrag(dataTransfer)).toBe(true);
  });

  it("lets every other drag through (files, text)", () => {
    const dataTransfer = transfer(["Files", "text/plain"]);
    const stopPropagation = vi.fn();
    refusePaneTabDrop({ dataTransfer, stopPropagation });
    expect(stopPropagation).not.toHaveBeenCalled();
    expect(dataTransfer.dropEffect).toBe("move");
  });
});
