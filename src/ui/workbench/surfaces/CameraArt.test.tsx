// @vitest-environment jsdom
import { createRef } from "react";
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CameraArt, type CameraHandle } from "./CameraArt";
import { shortTransition } from "./shortTransition";
import { openingTiming, shortTiming } from "./openingTiming";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it("peaks once on the first rendered shutter frame, including a slow frame", () => {
  const ref = createRef<CameraHandle>();
  const { container } = render(<CameraArt ref={ref} />);
  const art = container.querySelector<HTMLElement>(".camera-art")!;
  const exposure = container.querySelector<HTMLElement>(".camera-exposure")!;
  vi.spyOn(art, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 900, 640));
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  function draw(t: number) {
    ref.current!.draw(t, true, new DOMRect(30, 20, 185, 40));
    return Number(exposure.style.opacity);
  }
  expect(draw(openingTiming.shutter - .01)).toBe(0);
  const frame = openingTiming.shutter + .07;
  expect(draw(frame)).toBe(.97);
  expect(draw(frame + .1)).toBeLessThan(.97);
  expect(draw(frame + .14)).toBeCloseTo(0);
  expect(draw(openingTiming.transition)).toBe(0);
  expect(draw(openingTiming.end)).toBe(0);
  expect(container.querySelector<HTMLElement>(".camera-brand")!.style.opacity).toBe("0");
});

it.each([60, 75, 144])("caches layout while the mark travels at %i Hz and remeasures on resize", hz => {
  const ref = createRef<CameraHandle>();
  const { container } = render(<div data-theme="light"><CameraArt ref={ref} /></div>);
  const art = container.querySelector<HTMLElement>(".camera-art")!;
  const veil = container.querySelector<HTMLElement>(".camera-veil")!;
  const bounds = vi.spyOn(art, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 900, 640));
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  const target = new DOMRect(24.5, 30.25, 185, 40);
  ref.current!.draw(0, false, target);
  expect(veil.dataset.lit).toBeUndefined();
  ref.current!.draw(openingTiming.shutter, false, target);
  expect(veil.dataset.lit).toBe("true");
  for (let frame = 0; frame / hz < openingTiming.end - openingTiming.transition; ++frame) {
    ref.current!.draw(openingTiming.transition + frame / hz, false, target);
  }
  expect(bounds).toHaveBeenCalledTimes(1);
  window.dispatchEvent(new Event("resize"));
  ref.current!.draw(openingTiming.end, false, target);
  expect(bounds).toHaveBeenCalledTimes(2);
});

it("flashes once and lets the glow fade while waiting on a later start", () => {
  const ref = createRef<CameraHandle>();
  const { container } = render(<CameraArt ref={ref} />);
  const art = container.querySelector<HTMLElement>(".camera-art")!;
  const exposure = container.querySelector<HTMLElement>(".camera-exposure")!;
  const glow = container.querySelector<HTMLElement>(".camera-glow")!;
  vi.spyOn(art, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 900, 640));
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  ref.current!.draw(shortTiming.shutter, false, null, 0);
  expect(Number(exposure.style.opacity)).toBe(.97);
  ref.current!.draw(shortTiming.transition, false, null, 0);
  const start = Number(glow.style.opacity);
  expect(start).toBeGreaterThan(0);
  ref.current!.draw(shortTiming.transition, false, null, 4);
  expect(Number(glow.style.opacity)).toBeLessThan(start);
  expect(Number(exposure.style.opacity)).toBe(0);
});

it("centers only the ring on the actual rail mark, or fades without a rail", () => {
  const bounds = new DOMRect(5, 10, 900, 640);
  const target = new DOMRect(24, 33, 20, 20);
  const end = shortTransition(shortTiming.end, 1, 462.5, 100, bounds, target);
  expect(end.x + .433 * end.height).toBeCloseTo(29);
  expect(end.y + end.height / 2).toBeCloseTo(33);
  expect(end.word).toBe(0);
  expect(end.opacity).toBe(1);
  expect(shortTransition(shortTiming.end, 1, 462.5, 100, bounds, null).opacity).toBe(0);
});

it("lands one blurred piece with each note, waits apart and is shut and sharp at the flash", () => {
  const ref = createRef<CameraHandle>();
  const { container } = render(<CameraArt ref={ref} />);
  vi.spyOn(container.querySelector<HTMLElement>(".camera-art")!, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 900, 640));
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  const paths = [...container.querySelectorAll<SVGPathElement>(".camera-brand path")].slice(0, 3);
  const seen = () => paths.map(path => Number(path.style.opacity) > .5);
  const at = (t: number, waiting = false) => ref.current!.draw(t, false, null, undefined, waiting, true);
  const [first, second, third] = openingTiming.pieces;
  at(first + .03); expect(seen()).toEqual([true, false, false]);
  at(second + .03); expect(seen()).toEqual([true, true, false]);
  at(third + .03); expect(seen()).toEqual([true, true, true]);
  expect(paths.every(path => path.style.filter.startsWith("blur("))).toBe(true);
  at(openingTiming.wait, true);
  const brand = container.querySelector<HTMLElement>(".camera-brand")!;
  expect(brand.style.opacity).toBe("1");
  expect(paths.every(path => path.style.filter === "blur(3px)")).toBe(true);
  at(openingTiming.shutter - .001);
  expect(paths.every(path => path.style.filter === "none")).toBe(true);
  expect(paths.every(path => Math.abs(parseFloat(path.style.transform.slice("rotate(".length))) < 2)).toBe(true);
  at(openingTiming.shutter);
  expect(brand.style.opacity).toBe("0");
});
