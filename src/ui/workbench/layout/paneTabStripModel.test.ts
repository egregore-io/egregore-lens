// Which tabs fit, and where over a pane a carried tab would land.
import { describe, expect, it } from "vitest";
import {
  computeTabOverflow,
  openAndLastTabs,
  paneDropZoneAt,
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

  it("keeps the open tab and the last of the others where only a few have a place", () => {
    expect(openAndLastTabs(5, 1, 2)).toEqual({ visible: [1, 3, 4], hidden: [0, 2] });
    expect(openAndLastTabs(1, 0, 2)).toEqual({ visible: [0], hidden: [] });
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
});
