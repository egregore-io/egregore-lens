// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Ribbon, type RibbonPart } from "./Ribbon";

let stops: number[] = [];
let ends: number[][] = [];
let frames: FrameRequestCallback[] = [];
beforeEach(() => {
  stops = [];
  ends = [];
  frames = [];
  // As strict as a browser: a stop outside 0 to 1 is refused.
  const gradient = { addColorStop: (at: number) => {
    if (!(at >= 0 && at <= 1)) throw new DOMException(`${at}`, "IndexSizeError");
    stops.push(at);
  } };
  const sheet = new Proxy({ createLinearGradient: (...box: number[]) => { ends.push(box); return gradient; } } as Record<string, unknown>, {
    get: (own, name) => own[name as string] ?? (() => {}), set: () => true,
  });
  vi.stubGlobal("CanvasRenderingContext2D", class {});
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => frames.push(run));
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(sheet as never);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(300);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(90);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("draws on while two stages cross each other on their way to a new place", () => {
  const parts: RibbonPart[] = [{ at: 150, amount: 2, stage: "todo" }, { at: 50, amount: 1, stage: "active" }, { at: 250, amount: 3, stage: "review" }];
  const draws = { current: null as (() => void) | null };
  render(<Ribbon way="across" stages={["todo", "active", "review"]} plan={() => ({ from: 0, parts })} draws={draws} />);
  draws.current!();
  frames.splice(0).forEach((run) => run(performance.now()));
  expect(ends.at(-1)).toEqual([50, 0, 250, 0]);
  expect(stops.slice(-3)).toEqual([0, 0.5, 1]);
  // The plan belongs to whoever made it.
  expect(parts.map(({ at }) => at)).toEqual([150, 50, 250]);
});
