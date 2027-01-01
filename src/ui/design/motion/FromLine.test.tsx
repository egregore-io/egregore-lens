// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FromLine } from "./FromLine";

type Move = { element: Element; from: Keyframe; waits: number; onfinish?: () => void };
let moves: Move[] = [];
let measured: (() => void) | null = null;
beforeEach(() => {
  moves = [];
  Element.prototype.animate = function (this: Element, frames: Keyframe[], timing: KeyframeAnimationOptions) {
    const move = { element: this, from: frames[0], waits: timing.delay ?? 0, cancel: vi.fn(), pause: vi.fn(), play: vi.fn() };
    moves.push(move);
    return move as unknown as Animation;
  } as typeof Element.prototype.animate;
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  vi.stubGlobal("ResizeObserver", class { constructor(run: () => void) { measured = run; } observe() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(Element.prototype, "animate");
});

const Page = ({ notice }: { notice: string | null }) => <><FromLine>{notice ? <p role="status">{notice}</p> : null}</FromLine><p>Text</p></>;

it("a notice that is there when the page opens stands still", () => {
  render(<Page notice="The reviewer sent it back" />);
  expect(screen.getByRole("status").textContent).toBe("The reviewer sent it back");
  expect(moves).toEqual([]);
});

it("while it closes one still reads what it said, and then nothing is left", () => {
  const { container, rerender } = render(<Page notice="The reviewer sent it back" />);
  rerender(<Page notice={null} />);
  act(() => measured!());
  expect(screen.queryByRole("status")).toBeNull();
  expect(container.textContent).toBe("The reviewer sent it backText");
  act(() => moves.at(-1)!.onfinish!());
  expect(container.textContent).toBe("Text");
  expect(container.querySelector("i")).toBeNull();
});

it("a notice that comes waits for nothing", () => {
  const { rerender } = render(<Page notice={null} />);
  rerender(<Page notice="The reviewer sent it back" />);
  act(() => measured!());
  expect(moves.map(({ waits }) => waits)).toEqual([0, 0]);
});
