// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ClothBackdrop, foldOf, releaseKeptCloth } from "./ClothBackdrop";

const release = vi.fn();
let folds: number[][] = [];
let draws = 0;
let frames: FrameRequestCallback[] = [];
let calm = false;
let hidden = false;
let now = 0;
let sight: (seen: boolean) => void = () => {};

/** Every WebGL2 call the cloth makes; constants read as undefined. */
const card = (renderer = "A graphics card", told: (at: string, value: number) => void = () => {}) => new Proxy({}, {
  get: (_, name) => ({
    getParameter: () => renderer,
    getProgramParameter: () => true,
    getUniformLocation: (_program: unknown, uniform: string) => uniform,
    uniform1fv: (_at: string, fold: number[]) => { folds.push([...fold]); },
    uniform1f: told,
    drawArraysInstanced: () => { draws += 1; },
    getExtension: () => ({ loseContext: release }),
  } as Record<string | symbol, unknown>)[name] ?? (/^[A-Z_]+$/.test(String(name)) ? 0 : () => ({})),
});
const withCard = (context: object | null) =>
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation((() => context) as never);
const run = (count: number) => {
  for (let i = 0; i < count; i++) {
    const due = frames;
    frames = [];
    now += 16;
    due.forEach(frame => frame(now));
  }
};

beforeEach(() => {
  folds = []; draws = 0; frames = []; calm = false; hidden = false; now = 0;
  vi.stubGlobal("requestAnimationFrame", (frame: FrameRequestCallback) => { frames.push(frame); return frames.length; });
  vi.stubGlobal("cancelAnimationFrame", () => { frames = []; });
  vi.stubGlobal("matchMedia", () => ({ get matches() { return calm; }, addEventListener: () => {}, removeEventListener: () => {} }));
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class {
    constructor(notify: (entries: { isIntersecting: boolean }[]) => void) { sight = seen => notify([{ isIntersecting: seen }]); }
    observe() {}
    disconnect() {}
  });
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(1000);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(800);
  vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
});
afterEach(() => { cleanup(); releaseKeptCloth(); vi.restoreAllMocks(); vi.unstubAllGlobals(); release.mockClear(); });

it("is nothing where there is no WebGL2", () => {
  withCard(null);
  const view = render(<ClothBackdrop />);
  view.rerender(<ClothBackdrop fold="other" />);
  expect(view.container.querySelector("canvas")).toBeNull();
  expect(frames).toHaveLength(0);
  view.unmount();
});

it("leaves the processor alone where there is no graphics card", () => {
  withCard(card("ANGLE (Google, Vulkan (SwiftShader Device), SwiftShader driver)"));
  const view = render(<ClothBackdrop />);
  expect(view.container.querySelector("canvas")).toBeNull();
  expect(frames).toHaveLength(0);
  expect(release).toHaveBeenCalledOnce();
});

it("glides into another fold on the same canvas, without a jump", () => {
  withCard(card());
  const view = render(<ClothBackdrop />);
  const canvas = view.container.querySelector("canvas");
  run(3);
  expect(folds.at(-1)).toEqual(foldOf(""));
  view.rerender(<ClothBackdrop fold="other" />);
  const from = folds.length;
  run(400);
  expect(view.container.querySelector("canvas")).toBe(canvas);
  folds.at(-1)!.forEach((value, i) => expect(value).toBeCloseTo(foldOf("other")[i], 1));
  const lean = folds.slice(from).map(fold => fold[1]);
  const whole = Math.abs(foldOf("other")[1] - foldOf("")[1]);
  lean.slice(1).forEach((value, i) => expect(Math.abs(value - lean[i])).toBeLessThan(whole / 20));
});

it("draws every third frame at rest, and every frame from a change until it is calm again", () => {
  withCard(card());
  const view = render(<ClothBackdrop />);
  run(9);
  const drawn = (count: number) => { const before = draws; run(count); return draws - before; };
  expect(drawn(30)).toBe(10);
  view.rerender(<ClothBackdrop fold="other" />);
  expect(drawn(60)).toBe(60);
  run(480);
  expect(drawn(30)).toBe(10);
});

it("slows down to a stand when it is left alone, ends its loop, and starts again as softly", () => {
  const flows: number[] = [];
  withCard(card("A graphics card", (at, value) => { if (at === "flow") flows.push(value); }));
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, right: 1000, bottom: 800 } as DOMRect);
  const move = (x: number) => window.dispatchEvent(new MouseEvent("pointermove", { clientX: x, clientY: 10 }));
  const steps = () => flows.slice(1).map((value, i) => value - flows[i]);
  const view = render(<ClothBackdrop />);
  run(9 * 60);
  move(20);
  run(9 * 60);
  expect(frames).toHaveLength(1);
  const pace = steps().at(-1)!;
  run(9 * 60);
  expect(frames).toHaveLength(0);
  expect(steps().at(-1)).toBeLessThan(pace / 50);
  steps().slice(1).forEach((step, i) => expect(Math.abs(step - steps()[i])).toBeLessThan(pace / 10));

  move(2000);
  expect(frames).toHaveLength(0);
  flows.length = 0;
  move(20);
  run(4 * 60);
  expect(frames).toHaveLength(1);
  expect(steps()[0]).toBeLessThan(pace / 8);
  expect(steps().at(-1)).toBeGreaterThan(pace * .9);
  run(20 * 60);
  expect(frames).toHaveLength(0);
  view.rerender(<ClothBackdrop fold="other" />);
  expect(frames).toHaveLength(1);
});

it("draws only while it can be seen, and lets the card go when it is taken away", () => {
  withCard(card());
  const view = render(<ClothBackdrop />);
  run(2);
  hidden = true;
  act(() => { document.dispatchEvent(new Event("visibilitychange")); });
  const before = draws;
  run(5);
  expect(draws).toBe(before);
  hidden = false;
  act(() => { document.dispatchEvent(new Event("visibilitychange")); });
  run(3);
  expect(draws).toBeGreaterThan(before);
  sight(false);
  expect(frames).toHaveLength(0);
  sight(true);
  expect(frames).toHaveLength(1);
  view.unmount();
  expect(frames).toHaveLength(0);
  // One cloth is kept folded for reuse until explicitly released or replaced.
  expect(release).not.toHaveBeenCalled();
  releaseKeptCloth();
  expect(release).toHaveBeenCalledOnce();
});

it("keeps at most one folded cloth, pauses listeners while folded, and reuses the canvas on remount", () => {
  const getContext = withCard(card());
  const first = render(<ClothBackdrop fold="one" />);
  const canvas = first.container.querySelector("canvas");
  expect(getContext).toHaveBeenCalledTimes(1);
  first.unmount();
  expect(release).not.toHaveBeenCalled();
  expect(frames).toHaveLength(0);

  // Pointer moves while folded must not wake the hidden cloth.
  window.dispatchEvent(new MouseEvent("pointermove", { clientX: 40, clientY: 10 }));
  expect(frames).toHaveLength(0);

  const second = render(<ClothBackdrop fold="two" />);
  expect(second.container.querySelector("canvas")).toBe(canvas);
  expect(getContext).toHaveBeenCalledTimes(1);
  const third = render(<ClothBackdrop fold="three" />);
  expect(getContext).toHaveBeenCalledTimes(2);
  second.unmount();
  expect(release).not.toHaveBeenCalled();
  third.unmount();
  // Second cloth left replaces/releases excess so at most one stays kept.
  expect(release).toHaveBeenCalledOnce();
});

it("defers initial WebGL creation until idle and cancels if unmounted early", () => {
  const idleQueue: IdleRequestCallback[] = [];
  const cancelIdle = vi.fn();
  vi.stubGlobal("requestIdleCallback", (cb: IdleRequestCallback) => { idleQueue.push(cb); return idleQueue.length; });
  vi.stubGlobal("cancelIdleCallback", cancelIdle);
  const getContext = withCard(card());

  const early = render(<ClothBackdrop fold="early" />);
  expect(getContext).not.toHaveBeenCalled();
  early.unmount();
  expect(cancelIdle).toHaveBeenCalledOnce();
  expect(getContext).not.toHaveBeenCalled();

  const view = render(<ClothBackdrop fold="kept" />);
  expect(getContext).not.toHaveBeenCalled();
  act(() => { idleQueue.pop()!({ didTimeout: false, timeRemaining: () => 50 } as IdleDeadline); });
  expect(view.container.querySelector("canvas")).not.toBeNull();
  expect(getContext).toHaveBeenCalledOnce();
  view.unmount();
});

it("is one still picture of each fold with reduced motion", () => {
  calm = true;
  withCard(card());
  const view = render(<ClothBackdrop />);
  expect(draws).toBeGreaterThan(0);
  view.rerender(<ClothBackdrop fold="other" />);
  expect(folds.at(-1)).toEqual(foldOf("other"));
  expect(frames).toHaveLength(0);
});

it("goes away quietly when the card is lost", () => {
  withCard(card());
  const view = render(<ClothBackdrop />);
  const canvas = view.container.querySelector("canvas")!;
  act(() => { canvas.dispatchEvent(new Event("webglcontextlost")); });
  expect(view.container.querySelector("canvas")).toBeNull();
  expect(frames).toHaveLength(0);
  view.rerender(<ClothBackdrop fold="other" />);
  run(2);
});
