// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TrackMotion } from "./TrackMotion";

let ends: (() => void)[] = [];
let waits: [string, unknown][] = [];
beforeEach(() => {
  ends = [];
  waits = [];
  Element.prototype.animate = (function (this: Element, _frames: Keyframe[], timing: KeyframeAnimationOptions) {
    waits.push([this.tagName.toLowerCase(), timing.delay]);
    const move = {} as { onfinish?: () => void };
    ends.push(() => move.onfinish?.());
    return move;
  }) as unknown as typeof Element.prototype.animate;
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(Element.prototype, "animate");
});

function Track({ at, of = "one" }: { at: number; of?: string }) {
  const track = useRef<HTMLOListElement>(null);
  return <><TrackMotion within={track} at={at} of={of} /><ol ref={track}>{[0, 1, 2].map((stage) => <li key={stage}><i><svg /></i></li>)}</ol></>;
}
const lines = () => document.querySelectorAll(".chg-track-run").length;

it("the line runs for each stage that was done, and nothing of it stays", () => {
  const { rerender } = render(<Track at={0} />);
  rerender(<Track at={3} />);
  expect(lines()).toBe(2);
  act(() => ends.forEach((end) => end()));
  expect(lines()).toBe(0);
  expect(document.querySelector("[data-runs]")).toBeNull();
});

it("the line sets off at once and the tick follows it", () => {
  const { rerender } = render(<Track at={0} />);
  rerender(<Track at={1} />);
  expect(waits).toEqual([["svg", 150], ["i", 190], ["b", 0]]);
});

it("another change stands there as far as it is", () => {
  const { rerender } = render(<Track at={0} />);
  rerender(<Track at={2} of="other" />);
  expect(lines()).toBe(0);
});
