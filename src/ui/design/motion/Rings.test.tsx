// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NewsRings, Rings } from "./Rings";

let now = 0;
let faded: string[] = [];
beforeEach(() => {
  now = 0;
  faded = [];
  Element.prototype.animate = (function (this: Element, frames: Keyframe[]) {
    if (frames[0].opacity === 0) faded.push(this.textContent!);
    return { cancel() {} };
  }) as unknown as typeof Element.prototype.animate;
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  vi.spyOn(performance, "now").mockImplementation(() => now);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(Element.prototype, "animate");
});
const rings = () => {
  const found = document.querySelectorAll(".lens-ring");
  found.forEach((ring) => ring.remove());
  return found.length;
};

it("a dot rings when its agent does something else, not for another agent and not while it is first read", () => {
  const Dot = ({ state, of }: { state: string; of: string }) => <i><Rings when={state} of={of} /></i>;
  const { rerender } = render(<Dot state="unknown" of="one" />);
  rerender(<Dot state="idle" of="one" />);
  expect(rings()).toBe(0);
  now = 3000;
  rerender(<Dot state="working" of="one" />);
  expect(rings()).toBe(1);
  rerender(<Dot state="idle" of="other" />);
  expect(rings()).toBe(0);
});

it("a mark rings when there is more to read, not when something was read", () => {
  const Mark = ({ count }: { count: number }) => <NewsRings count={count}>{count ? <b><bdi>{count}</bdi></b> : null}</NewsRings>;
  const { rerender } = render(<Mark count={0} />);
  now = 3000;
  rerender(<Mark count={2} />);
  expect(rings()).toBe(1);
  expect(faded).toEqual(["2"]);
  rerender(<Mark count={1} />);
  expect(rings()).toBe(0);
});
