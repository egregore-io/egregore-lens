// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FirstLands } from "./FirstLands";

let moves: { element: Element; from: Keyframe; onfinish?: () => void }[] = [];
let reduced = false;
beforeEach(() => {
  moves = [];
  reduced = false;
  Element.prototype.animate = function (this: Element, frames: Keyframe[]) {
    const move = { element: this, from: frames[0] };
    moves.push(move);
    return move as unknown as Animation;
  } as typeof Element.prototype.animate;
  vi.stubGlobal("matchMedia", () => ({ matches: reduced }));
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return this.matches(".nx-first-well") ? new DOMRect(0, 300, 600, 50) : new DOMRect(100, 700, 600, 100);
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(Element.prototype, "animate");
});

const Page = ({ open }: { open: boolean }) => open
  ? <section className="nx-first-chat"><FirstLands open /><div className="lens-chat-shell-bottom-chrome-inner"><div className="lens-composer-frame" /></div></section>
  : <section className="nx-first-chat"><FirstLands open={false} /><h2 className="nx-first-greeting">Hi</h2><div className="nx-first-well" /></section>;

it("the box falls from where it was written in, and the greeting is gone after it faded", () => {
  const { rerender } = render(<Page open={false} />);
  rerender(<Page open />);
  expect(moves[0].from.translate).toBe("-100px -400px");
  act(() => moves.find(({ element }) => element.matches("h2"))!.onfinish!());
  expect(document.querySelector("h2")).toBeNull();
});

it("less motion: it simply stands there", () => {
  reduced = true;
  const { rerender } = render(<Page open={false} />);
  rerender(<Page open />);
  expect(moves).toEqual([]);
  expect(document.querySelector("h2")).toBeNull();
});
