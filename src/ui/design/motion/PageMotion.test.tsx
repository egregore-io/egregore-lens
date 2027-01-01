// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PageMotion } from "./PageMotion";
import { BarFill, Rolls } from "./Rolls";

type Move = { name: string; from: Keyframe; to: Keyframe; onfinish?: () => void };
let moves: Move[] = [];
beforeEach(() => {
  moves = [];
  Element.prototype.animate = function (this: Element, frames: Keyframe[]) {
    const move = { name: this.textContent!, from: frames[0], to: frames.at(-1)!, cancel: vi.fn() };
    moves.push(move);
    return move as unknown as Animation;
  } as typeof Element.prototype.animate;
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, 0, 500, 300));
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(Element.prototype, "animate");
});

const Pages = ({ page, depth }: { page: string; depth?: number }) =>
  <div><section key={page}>{page}</section><PageMotion page={page} depth={depth} /></div>;
const move = (name: string) => moves.find((one) => one.name === name);

it("a page deeper pushes the old one to the left, and the way back to the right", () => {
  const { rerender } = render(<Pages page="Changes" depth={0} />);
  rerender(<Pages page="One change" depth={1} />);
  expect(move("One change")!.from.translate).toBe("500px 0px");
  expect(move("Changes")!.to.translate).toBe("-500px 0px");
  expect(screen.getByText("Changes").inert).toBe(true);
  act(() => moves.at(-1)!.onfinish!());
  expect(screen.queryByText("Changes")).toBeNull();
  moves = [];
  rerender(<Pages page="Changes" depth={0} />);
  expect(move("Changes")!.from.translate).toBe("-500px 0px");
});

it("another view of the same page comes where the old one was, which is gone at once", () => {
  const { rerender } = render(<Pages page="Cards" />);
  rerender(<Pages page="List" />);
  expect(moves.map(({ name, from }) => [name, from])).toEqual([["List", { opacity: 0 }]]);
  expect(screen.queryByText("Cards")).toBeNull();
});

it.each([["a page deeper", 2], ["another view on the same level", 1]])("overtaken by %s, only the last page is left", (_name, depth) => {
  const { rerender } = render(<Pages page="Cards" depth={0} />);
  rerender(<Pages page="One" depth={1} />);
  rerender(<Pages page="Other" depth={depth} />);
  expect(screen.queryByText("Cards")).toBeNull();
  act(() => moves.at(-1)?.onfinish?.());
  expect(document.querySelectorAll("section")).toHaveLength(1);
});

it("a number rolls up when it grows, and what was not known yet simply stands there", () => {
  const { rerender } = render(<Rolls>—</Rolls>);
  rerender(<Rolls>{12}</Rolls>);
  expect(moves).toEqual([]);
  rerender(<Rolls>{13}</Rolls>);
  expect(move("13")!.from.transform).toBe("translateY(100%)");
  act(() => moves.at(-1)!.onfinish!());
  expect(document.body.textContent).toBe("13");
});

it("a bar stretches from its old length", () => {
  const { rerender } = render(<BarFill percent={25} />);
  rerender(<BarFill percent={50} />);
  expect(moves[0].from.transform).toBe("scaleX(0.5)");
});
