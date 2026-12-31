// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CardsMotion } from "./CardsMotion";

type Move = { element: HTMLElement; from: Keyframe; onfinish?: () => void };
let moves: Move[] = [];
beforeEach(() => {
  moves = [];
  Element.prototype.animate = function (this: HTMLElement, frames: Keyframe[]) {
    const move = { element: this, from: frames[0], cancel: vi.fn() };
    moves.push(move);
    return move as unknown as Animation;
  } as typeof Element.prototype.animate;
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  vi.stubGlobal("CSS", { escape: (text: string) => text });
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const stage = this.closest(".board-stage");
    const left = stage ? [...stage.parentElement!.children].indexOf(stage) * 200 : 0;
    if (!this.matches("[data-ticket]")) return new DOMRect(left, 0, 200, 600);
    return new DOMRect(left, 50 + [...this.parentElement!.children].indexOf(this) * 100, 190, 90);
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(Element.prototype, "animate");
});

type Stages = Record<string, string[]>;
function Board({ stages, hand = null }: { stages: Stages; hand?: { id: string; seq: number; x: number; y: number; when: number } | null }) {
  const board = useRef<HTMLDivElement>(null);
  return <div ref={board}>
    {Object.entries(stages).map(([stage, cards]) => <section key={stage} className="board-stage" data-stage={stage}>
      <header className="board-stage-head" />
      <div className="board-stage-cards">{cards.map((card) => <div key={card} data-ticket={card}>{card}</div>)}</div>
    </section>)}
    <CardsMotion within={board} hand={hand} stamp={Object.entries(stages).map(([stage, cards]) => [stage, ...cards].join(" ")).join("\n")} />
  </div>;
}
const card = (id: string) => document.querySelector<HTMLElement>(`[data-ticket="${id}"]`)!;

it("a ticket that changes its stage flies over there, and the others close the gap", () => {
  const { container, rerender } = render(<Board stages={{ work: ["a", "b"], review: [] }} />);
  rerender(<Board stages={{ work: ["b"], review: ["a"] }} />);
  expect(moves.map(({ element, from }) => [element.textContent, from.translate])).toEqual([["b", "0px 100px"], ["a", "-200px 0px"]]);
  expect(card("a").style.visibility).toBe("hidden");
  act(() => moves[1].onfinish!());
  expect(card("a").style.visibility).toBe("");
  expect(container.querySelector(".board-card-flies")).toBeNull();
});

it("one that was dropped by hand comes from the hand, and another view of the board does not move", () => {
  const many = Array.from({ length: 9 }, (_, index) => `t${index}`);
  const { rerender } = render(<Board stages={{ work: ["a"], review: [] }} />);
  rerender(<Board stages={{ work: [], review: ["a"] }} hand={{ id: "a", seq: 1, x: 395, y: 395, when: performance.now() }} />);
  expect(moves[0].from.translate).toBe("100px 300px");
  moves = [];
  rerender(<Board stages={{ work: many, review: ["a"] }} />);
  expect(moves).toEqual([]);
});
