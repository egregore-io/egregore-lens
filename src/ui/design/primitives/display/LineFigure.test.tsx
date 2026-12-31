// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearPanelDrags, setPanelDragActive } from "@/ui/workbench/routing/panelDragSignals";
import { LineFigure } from "./LineFigure";
import { drawWhileSeen } from "./lineMotion";

let frames: FrameRequestCallback[] = [];
const picture = () => act(() => frames.splice(0).forEach((run) => run(performance.now())));
let colours: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  frames = [];
  vi.stubGlobal("CanvasRenderingContext2D", class {});
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => frames.push(run));
  // Without motion of its own: then only a change paints it.
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ setTransform() {}, clearRect() {} } as never);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(100);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(40);
  colours = vi.spyOn(window, "getComputedStyle");
});
afterEach(() => {
  clearPanelDrags();
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("is not painted again because something around it was rendered", () => {
  const draw = vi.fn();
  const { rerender } = render(<LineFigure draw={draw} />);
  picture();
  draw.mockClear();
  colours.mockClear();
  for (let n = 0; n < 20; n += 1) rerender(<LineFigure draw={draw} />);
  expect(frames).toEqual([]);
  expect(draw).not.toHaveBeenCalled();
  expect(colours).not.toHaveBeenCalled();
});

it("paints something else in the next picture, and asks for its colour only there", () => {
  const { rerender } = render(<LineFigure draw={() => {}} />);
  picture();
  colours.mockClear();
  const other = vi.fn();
  rerender(<LineFigure draw={other} />);
  expect(colours).not.toHaveBeenCalled();
  picture();
  expect(other).toHaveBeenCalledTimes(1);
});

it("follows what stands on the page when it is told to", () => {
  const draw = vi.fn();
  const { rerender } = render(<LineFigure draw={draw} follows />);
  picture();
  draw.mockClear();
  rerender(<LineFigure draw={draw} follows />);
  picture();
  expect(draw).toHaveBeenCalledTimes(1);
});

it("stands still while an edge is dragged, and is painted once when it is let go", () => {
  const { rerender } = render(<LineFigure draw={() => {}} />);
  picture();
  setPanelDragActive(true, "vertical");
  picture();
  const other = vi.fn();
  rerender(<LineFigure draw={other} />);
  picture();
  picture();
  expect(other).not.toHaveBeenCalled();
  act(() => setPanelDragActive(false, "vertical"));
  // The panes are told one after the other, a picture each.
  for (let n = 0; n < 4; n += 1) picture();
  expect(other).toHaveBeenCalledTimes(1);
});

it("does not begin again when the browser tells late that a drawing was seen", () => {
  let tell = (_seen: boolean) => {};
  vi.stubGlobal("IntersectionObserver", class {
    constructor(told: (entries: { isIntersecting: boolean }[]) => void) { tell = (seen) => told([{ isIntersecting: seen }]); }
    observe() {}
    disconnect() {}
  });
  const paint = vi.fn();
  const stop = drawWhileSeen(document.createElement("canvas"), paint);
  tell(true);
  picture();
  expect(paint).toHaveBeenCalledOnce();
  stop();
  frames = [];
  tell(true);
  expect(frames).toHaveLength(0);
});
