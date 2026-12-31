// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { Landing, clearLanding, landsAt } from "./landing";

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

it("clearing one surface keeps another's landing and its own leave grace period, then removes both listeners", () => {
  vi.useFakeTimers();
  const [ownerA, ownerB] = [{}, {}];
  const [one, two] = [document.createElement("div"), document.createElement("div")];
  one.getBoundingClientRect = () => new DOMRect(10, 20, 100, 50);
  two.getBoundingClientRect = () => new DOMRect(30, 40, 120, 60);
  const remove = vi.spyOn(window, "removeEventListener");
  landsAt(one, ownerA);
  landsAt(two, ownerB);
  clearLanding(ownerA);
  expect(document.querySelector<HTMLElement>(".lens-lands")!.style.left).toBe("30px");
  expect(remove.mock.calls.filter((call) => call[0] === "drop" || call[0] === "dragend")).toEqual([]);
  landsAt(null, ownerB);
  clearLanding(ownerA);
  expect(vi.getTimerCount()).toBe(1);
  expect(document.querySelector(".lens-lands")).not.toBeNull();
  clearLanding(ownerB);
  expect(document.querySelector(".lens-lands")).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
  expect(new Set(remove.mock.calls.map((call) => call[0]))).toEqual(new Set(["drop", "dragend"]));
  window.dispatchEvent(new Event("dragend"));
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});

it("expiry detaches both listeners so a later unmount and unrelated drop leave no timers", () => {
  vi.useFakeTimers();
  const owner = {};
  const one = document.createElement("div");
  one.getBoundingClientRect = () => new DOMRect(10, 20, 100, 50);
  landsAt(one, owner);
  landsAt(null, owner);
  expect(vi.getTimerCount()).toBe(1);
  vi.advanceTimersByTime(40);
  expect(vi.getTimerCount()).toBe(0);
  expect(document.querySelector(".lens-lands")).toBeNull();
  clearLanding(owner);
  window.dispatchEvent(new Event("drop"));
  window.dispatchEvent(new Event("dragend"));
  expect(vi.getTimerCount()).toBe(0);
  expect(document.querySelector(".lens-lands")).toBeNull();
  vi.useRealTimers();
});
