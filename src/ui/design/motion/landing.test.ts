// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { Landing, landsAt } from "./landing";

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(Element.prototype, "animate");
});

it("there is one area, and it stretches from where it is seen", () => {
  const starts: string[] = [];
  Element.prototype.animate = function (frames: Keyframe[]) {
    if (frames[0].transform) starts.push(`${frames[0].transform}`);
    return {} as Animation;
  } as typeof Element.prototype.animate;
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  const landing = new Landing();
  landing.show({ left: 0, top: 0, width: 100, height: 200 });
  expect(starts).toEqual([]);
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 100, 200));
  landing.show({ left: 0, top: 100, width: 200, height: 100 });
  expect(document.querySelectorAll(".lens-lands")).toHaveLength(1);
  expect(starts[0]).toBe("translate(0px, -100px) scale(0.5, 2)");
  // A line gets longer, never thicker.
  expect(starts[1]).toBe("translate(0px, -100px) scale(0.5, 1)");
});

it("from one place that would take it to the next there is one area, and none after it was let go", () => {
  vi.useFakeTimers();
  const [one, other] = [document.createElement("div"), document.createElement("div")];
  landsAt(one);
  landsAt(null);
  landsAt(other);
  vi.runAllTimers();
  expect(document.querySelectorAll(".lens-lands")).toHaveLength(1);
  window.dispatchEvent(new Event("dragend"));
  vi.runAllTimers();
  expect(document.querySelector(".lens-lands")).toBeNull();
  vi.useRealTimers();
});
