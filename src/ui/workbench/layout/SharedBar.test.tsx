// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SharedBar } from "./SharedBar";
import { edgeMoved } from "./edgeMoves";
import { clearPanelDrags, setPanelDragActive } from "@/ui/workbench/routing/panelDragSignals";

let wide = 1000;
let nameAt = 0;
let resized: (() => void)[] = [];

beforeEach(() => {
  wide = 1000;
  resized = [];
  vi.stubGlobal("ResizeObserver", class {
    constructor(private run: () => void) { resized.push(run); }
    observe() {}
    disconnect() { resized = resized.filter((run) => run !== this.run); }
  });
  // Nothing may wait for a later picture.
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const box = (left: number, top: number, width: number, height: number) =>
      ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON() {} }) as DOMRect;
    if (this.matches(".lens-surface-frame-row")) return box(0, 0, wide, 40);
    if (this.matches('[role="tab"]')) return box(0, 4, 120, 36);
    if (this.matches(".lens-surface-frame-identity")) return box(nameAt, 4, 150, 36);
    return box(0, 0, wide, 600);
  });
});
afterEach(() => {
  clearPanelDrags();
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** A browser tells every new observer once, after the page has its places and before it is painted. */
const painted = <T,>(view: T) => { act(() => [...resized].forEach((run) => run())); return view; };

const page = () => painted(render(
  <div>
    <SharedBar stamp={1} />
    <div className="lens-tiled-main">
      <div className="lens-surface-frame-row"><button role="tab" aria-selected="true">One</button></div>
    </div>
  </div>,
));

it("draws the open tab and its pane as one outline", () => {
  const { container } = page();
  expect(container.querySelectorAll('[data-pane-outline="main"] > .lens-shared-bar-pane')).toHaveLength(1);
  expect(container.querySelector("[data-has-bar]")).not.toBeNull();
});

it("begins a name without tabs beside the keys of the window, where they stand over the pane", () => {
  const begin = (at: number) => {
    nameAt = at;
    const { container, unmount } = painted(render(
      <div>
        <SharedBar stamp={1} />
        <div className="lens-tiled-main">
          <div className="lens-surface-frame-row"><div className="lens-surface-frame-identity">One</div></div>
        </div>
      </div>,
    ));
    const top = [...container.querySelector(".lens-shared-bar-pane")!.getAttribute("d")!.matchAll(/([\d.]+) 4\.5/g)].map((point) => Number(point[1]));
    unmount();
    return Math.min(...top);
  };
  expect(begin(12)).toBeLessThan(2);
  expect(begin(124)).toBeGreaterThan(100);
});

it("draws only the large pane while one covers the side", () => {
  const { container } = painted(render(
    <div>
      <SharedBar stamp={1} />
      <div className="lens-tiled-main"><div className="lens-tile-maximized-layer">
        <div className="lens-surface-frame-row"><button role="tab" aria-selected="true">One</button></div>
      </div></div>
      <div className="lens-tiled-side" />
    </div>,
  ));
  expect(container.querySelectorAll("[data-pane-outline]")).toHaveLength(1);
});

it("follows a new width without making its lines anew", () => {
  const { container } = page();
  const line = () => container.querySelector(".lens-shared-bar-cut")!.getAttribute("d");
  const outline = () => container.querySelector(".lens-shared-bar-pane")!.getAttribute("d");
  const [lineBefore, outlineBefore] = [line(), outline()];
  wide = 700;
  act(() => resized.forEach((run) => run()));
  expect(outline()).not.toBe(outlineBefore);
  expect(line()).toBe(lineBefore);
});

it("is redrawn in the same step in which a dragged edge moves the panes", () => {
  const { container } = page();
  const outline = () => container.querySelector(".lens-shared-bar-pane")!.getAttribute("d");
  const before = outline();
  wide = 640;
  edgeMoved();
  expect(outline()).not.toBe(before);
});

it("looks for nothing in the page while an edge is dragged, and once more when it is let go", () => {
  const { container } = page();
  const outline = () => container.querySelector(".lens-shared-bar-pane")!.getAttribute("d");
  setPanelDragActive(true, "horizontal");
  const looked = [vi.spyOn(Element.prototype, "querySelector"), vi.spyOn(Element.prototype, "querySelectorAll")];
  const times = () => looked.reduce((sum, spy) => sum + spy.mock.calls.length, 0);
  for (wide = 900; wide > 700; wide -= 40) {
    edgeMoved();
    act(() => resized.forEach((run) => run()));
  }
  expect(times()).toBe(0);
  const dragged = outline();
  act(() => setPanelDragActive(false, "horizontal"));
  expect(times()).toBeGreaterThan(0);
  expect(outline()).toBe(dragged);
});
