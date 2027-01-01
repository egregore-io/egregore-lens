// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useMorph } from "./useMorph";

type Move = { element: Element; frames: Keyframe[]; onfinish?: () => void; cancel: () => void };
let moves: Move[] = [];
const SIZES: Record<string, number> = { button: 44, card: 300, talk: 400 };

beforeEach(() => {
  moves = [];
  Element.prototype.animate = function (this: Element, frames: Keyframe[]) {
    const move: Move = { element: this, frames, cancel: vi.fn() };
    moves.push(move);
    return move as unknown as Animation;
  } as typeof Element.prototype.animate;
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  const size = function (this: HTMLElement) { return SIZES[this.closest<HTMLElement>("[data-face]")?.dataset.face ?? "button"]!; };
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(size);
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(size);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(Element.prototype, "animate");
});

function Body({ face }: { face: string }) {
  const body = useRef<HTMLDivElement>(null);
  useMorph(body, face);
  return <div ref={body} data-face={face}><div className="plate" style={{ background: "red" }} /><p>{face}</p></div>;
}

it("nothing is scaled while it shuts, and afterwards the plate is as it was", () => {
  const { container, rerender } = render(<Body face="card" />);
  rerender(<Body face="button" />);
  const plate = container.querySelector<HTMLElement>(".plate")!;
  expect(plate.children).toHaveLength(4);
  expect(moves.flatMap(({ frames }) => frames).some((frame) => "transform" in frame || "scale" in frame)).toBe(false);
  // From the full size down to 44: its upper left corner goes along.
  expect(moves[0]!.frames.map(({ translate }) => translate)).toEqual(["0px 0px", "256px 256px"]);
  act(() => moves.find(({ element }) => element === plate)!.onfinish!());
  expect(plate.children).toHaveLength(0);
  expect(plate.style.background).toBe("red");
});

it("overtaken, only the last plate is drawn, and it goes on from the size that is seen", () => {
  const { container, rerender } = render(<Body face="button" />);
  rerender(<Body face="card" />);
  const plate = container.querySelector(".plate")!;
  // Half way from 44 to 300.
  Object.assign(moves.find(({ element }) => element === plate)!, { effect: { getComputedTiming: () => ({ progress: 0.5 }) } });
  moves = [];
  rerender(<Body face="talk" />);
  expect(plate.children).toHaveLength(4);
  expect(moves.find(({ element }) => element.parentElement === plate)!.frames[0]!.translate).toBe("228px 228px");
});
