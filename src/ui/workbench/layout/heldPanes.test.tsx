// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearPanelDrags } from "@/ui/workbench/routing/panelDragSignals";
import { heldAway } from "./heldPanes";
import { SplitHandle } from "./SplitHandle";

let frames: FrameRequestCallback[] = [];
const picture = () => act(() => frames.splice(0).forEach((run) => run(0)));
beforeEach(() => {
  frames = [];
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => frames.push(run));
  // A window of 1000: the center has 600 of it and the side 400.
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    if (this.classList.contains("lens-tiled-main")) return new DOMRect(0, 0, 600, 500);
    return this.classList.contains("lens-tiled-side") ? new DOMRect(600, 0, 400, 500) : new DOMRect(0, 0, 1000, 500);
  });
});
afterEach(() => {
  clearPanelDrags();
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function page() {
  const resized = vi.fn();
  const { container } = render(<div className="lens-app-shell"><div className="lens-header-side-slot" /><div>
    <main className="lens-tiled-main" style={{ flex: "1 1 0%" }} /><SplitHandle axis="row" onResizeRatio={resized} /><aside className="lens-tiled-side" style={{ flex: "0 0 40%" }} />
  </div></div>);
  const at = (name: string) => container.querySelector<HTMLElement>(name)!;
  return { resized, handle: at("[role=separator]"), main: at("main"), side: at("aside"), strip: at(".lens-header-side-slot") };
}
const drag = (x: number) => { fireEvent.pointerMove(window, { clientX: x, buttons: 1 }); picture(); };

it("gives the center its width at every step, and the side its own once the edge is let go", () => {
  const { resized, handle, main, side, strip } = page();
  fireEvent.pointerDown(handle, { button: 0, clientX: 600 });
  drag(450);
  expect([side.style.flex, main.style.flex, main.style.marginRight]).toEqual(["0 0 40%", "0 0 450px", "150px"]);
  expect([side.style.translate, strip.style.translate]).toEqual(["-150px 0", "-150px 0"]);
  expect(heldAway()).toBe(-150);
  fireEvent.pointerUp(window, { clientX: 450 });
  expect(Number.parseFloat(side.style.flex.split(" ")[2])).toBeCloseTo(55);
  expect([side.style.translate, strip.style.translate, main.style.flex, main.style.marginRight, side.style.willChange]).toEqual(["", "", "1 1 0%", "", ""]);
  expect(heldAway()).toBe(0);
  expect(resized).toHaveBeenCalledWith(0.45);
});

it("stands as before when the drag is given up", () => {
  const { resized, handle, main, side } = page();
  fireEvent.pointerDown(handle, { button: 0, clientX: 600 });
  drag(800);
  expect(side.style.translate).toBe("200px 0");
  expect([main.style.flex, main.style.marginRight]).toEqual(["0 0 800px", "-200px"]);
  fireEvent.blur(window);
  expect([side.style.translate, side.style.flex, main.style.flex]).toEqual(["", "0 0 40%", "1 1 0%"]);
  expect(resized).not.toHaveBeenCalled();
});
