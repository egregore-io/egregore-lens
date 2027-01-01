// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { UNFOLDING } from "./unfolding";
import { Unfolds } from "./Unfolds";

type Move = { name: string; from: Keyframe; to: Keyframe; onfinish?: () => void; cancel: () => void; pause: () => void; play: () => void };
let moves: Move[] = [];
let sizes: (() => void)[] = [];
let scrolled = 0;

beforeEach(() => {
  moves = [];
  sizes = [];
  scrolled = 0;
  Element.prototype.animate = function (this: Element, frames: Keyframe[]) {
    const move: Move = { name: this.textContent!, from: frames[0], to: frames.at(-1)!, cancel: vi.fn(), pause: vi.fn(), play: vi.fn() };
    moves.push(move);
    return move as unknown as Animation;
  } as typeof Element.prototype.animate;
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  vi.stubGlobal("ResizeObserver", class { constructor(private run: () => void) {} observe() { sizes.push(this.run); } disconnect() {} });
  // The row above is 40 high, the steps take 100 when they are open.
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const open = !!document.querySelector("[data-steps]")?.closest("div:not([aria-hidden]) > div");
    const top = this.id === "below" ? 40 + (open ? 100 : 0) : 0;
    return new DOMRect(0, top - scrolled, 300, 40);
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(Element.prototype, "animate");
});

const Page = ({ open }: { open: boolean }) => (
  <main style={{ overflowY: "auto" }}><section><p id="row">Ran 3 commands</p><Unfolds open={open}><b data-steps="">steps</b></Unfolds><p id="below">Reply</p></section></main>
);
const move = (name: string) => moves.find((one) => one.name === name);
const told = () => act(() => sizes.splice(0).forEach((run) => run()));

it("the steps are uncovered and what stands below glides from where it was", () => {
  const { rerender } = render(<Page open={false} />);
  rerender(<Page open />);
  expect(moves).toEqual([]);
  told();
  expect(move("steps")!.from.clipPath).toBe("inset(0 0 100% 0)");
  expect(move("Reply")!.from.translate).toBe("0px -100px");
  expect(move("Ran 3 commands")).toBeUndefined();
});

it("everything waits at its beginning until it has been painted there, then goes together", () => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => frames.push(run));
  const { rerender } = render(<Page open={false} />);
  rerender(<Page open />);
  told();
  expect(moves.length).toBeGreaterThan(1);
  for (const one of moves) { expect(one.pause).toHaveBeenCalled(); expect(one.play).not.toHaveBeenCalled(); }
  while (frames.length) frames.shift()!(0);
  for (const one of moves) expect(one.play).toHaveBeenCalledTimes(1);
});

it("a page that holds on to its end carries what stands above instead", () => {
  const { rerender } = render(<Page open={false} />);
  rerender(<Page open />);
  scrolled = 100;
  told();
  expect(move("Ran 3 commands")!.from.translate).toBe("0px 100px");
  expect(move("Reply")).toBeUndefined();
  // What unfolds goes with its heading, so nothing runs over it.
  expect(move("steps")!.from.translate).toBe("0px 100px");
});

it("whoever scrolls the page hears of it before it is laid out anew", () => {
  const heard = vi.fn();
  document.addEventListener(UNFOLDING, heard);
  const { rerender } = render(<Page open={false} />);
  rerender(<Page open />);
  expect(heard.mock.calls[0][0].detail).toEqual({ open: true });
  expect(moves).toEqual([]);
  document.removeEventListener(UNFOLDING, heard);
});

it("folded again, the steps are seen until they are covered, and are gone then", () => {
  const { rerender } = render(<Page open />);
  rerender(<Page open={false} />);
  told();
  expect(screen.getByText("steps")).toBeTruthy();
  let uncoveredInSight = false;
  move("steps")!.cancel = () => { uncoveredInSight = document.body.contains(screen.queryByText("steps")); };
  act(() => move("steps")!.onfinish!());
  expect(screen.queryByText("steps")).toBeNull();
  expect(uncoveredInSight).toBe(false);
});

it("less motion: at once", () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  const { rerender } = render(<Page open />);
  rerender(<Page open={false} />);
  expect(screen.queryByText("steps")).toBeNull();
  expect(moves).toEqual([]);
});

it("steps longer than the window: what comes in from below glides in from its edge, and nothing runs over it", () => {
  const { rerender } = render(<Page open />);
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    if (this.textContent === "steps") return new DOMRect(0, 40, 300, 2000);
    const open = !document.querySelector("[aria-hidden]");
    return new DOMRect(0, this.id === "below" ? 40 + (open ? 2000 : 0) : 0, 300, 40);
  });
  rerender(<Page open />);
  rerender(<Page open={false} />);
  told();
  const room = window.innerHeight - 40;
  expect(move("Reply")!.from.translate).toBe(`0px ${room}px`);
  expect(move("steps")!.from.clipPath).toBe(`inset(0 0 ${2000 - room}px 0)`);
});
