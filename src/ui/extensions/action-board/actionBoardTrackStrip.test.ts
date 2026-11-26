// @vitest-environment jsdom
// Hand check 2026-11-25 (1100 px): the track tabs ran off the right edge with
// the active one ("All tasks") cut. The strip scrolls; the active tab is kept
// whole in view, and each edge says when more tabs lie beyond it.
import { describe, expect, it } from "vitest";
import { keepActiveTabInView } from "./actionBoardTrackStrip";

function strip(width: number, scrollLeft: number, tabs: { left: number; width: number; active?: boolean }[]) {
  const root = document.createElement("div");
  Object.defineProperty(root, "clientWidth", { value: width });
  Object.defineProperty(root, "scrollWidth", { value: Math.max(...tabs.map((tab) => tab.left + tab.width)) });
  root.scrollLeft = scrollLeft;
  Object.defineProperty(root, "scrollLeft", { value: scrollLeft, writable: true });
  for (const tab of tabs) {
    const node = document.createElement("button");
    node.setAttribute("role", "tab");
    node.setAttribute("aria-selected", String(Boolean(tab.active)));
    Object.defineProperty(node, "offsetLeft", { value: tab.left });
    Object.defineProperty(node, "offsetWidth", { value: tab.width });
    root.append(node);
  }
  return root;
}

describe("the track strip", () => {
  it("scrolls a cut active tab fully into view at the right edge", () => {
    const root = strip(600, 0, [{ left: 0, width: 300 }, { left: 300, width: 250 }, { left: 550, width: 120, active: true }]);
    keepActiveTabInView(root);
    // As far as the strip scrolls (its right end), the tab whole.
    expect(root.scrollLeft).toBe(670 - 600);
    expect(root.dataset.more).toBe("start");
  });

  it("scrolls back for an active tab hidden at the left, and leaves a visible one alone", () => {
    const left = strip(600, 400, [{ left: 0, width: 200, active: true }, { left: 200, width: 900 }]);
    keepActiveTabInView(left);
    expect(left.scrollLeft).toBe(0);
    expect(left.dataset.more).toBe("end");
    const seen = strip(600, 0, [{ left: 0, width: 100 }, { left: 100, width: 100, active: true }, { left: 200, width: 900 }]);
    keepActiveTabInView(seen);
    expect(seen.scrollLeft).toBe(0);
  });

  it("marks no edge when everything fits", () => {
    const root = strip(600, 0, [{ left: 0, width: 100, active: true }, { left: 100, width: 100 }]);
    keepActiveTabInView(root);
    expect(root.dataset.more).toBeUndefined();
  });
});
