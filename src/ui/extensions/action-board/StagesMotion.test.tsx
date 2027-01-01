// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { createRef, useRef } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { StagesMotion } from "./StagesMotion";

type Move = { what: string; frames: Keyframe[]; onfinish?: () => void; effect: { getComputedTiming(): { progress: number } } };
let moves: Move[] = [];
beforeEach(() => {
  moves = [];
  Element.prototype.animate = function (this: Element, frames: Keyframe[]) {
    const move = { what: this.id || this.textContent!, frames, cancel: vi.fn(), effect: { getComputedTiming: () => ({ progress: 0.5 }) } };
    moves.push(move);
    return move as unknown as Animation;
  } as typeof Element.prototype.animate;
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  // An open stage is 260 wide, a closed one 60.
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const stage = this.closest("section");
    if (!stage) return new DOMRect(0, 0, 800, 400);
    const width = (one: Element) => one.hasAttribute("data-open") ? 260 : 60;
    const all = [...stage.parentElement!.querySelectorAll("section")];
    return new DOMRect(all.slice(0, all.indexOf(stage)).reduce((sum, one) => sum + width(one), 0), 0, width(stage), 400);
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(Element.prototype, "animate");
});

const motion = createRef<StagesMotion>(), draw = vi.fn();
function Board({ open }: { open: string[] }) {
  const board = useRef<HTMLDivElement>(null), ribbon = useRef<(() => void) | null>(draw);
  return <div ref={board}>{["first", "second"].map((stage) => <section key={stage} id={stage} className="board-stage" data-open={open.includes(stage) || undefined}><div id={`name of ${stage}`} className="board-stage-head" />
    {open.includes(stage) ? <div className="board-stage-cards">{`cards of ${stage}`}</div> : null}</section>)}
  <StagesMotion ref={motion} within={board} ribbon={ribbon} stamp={open.join()} /></div>;
}
const move = (what: string) => moves.find((one) => one.what === what);

it("folds a stage that closes towards its name while the others glide and the ribbon goes along", () => {
  const { rerender } = render(<Board open={["first", "second"]} />);
  rerender(<Board open={["second"]} />);
  expect(move("second")!.frames[0].translate).toBe("200px 0px");
  expect(move("cards of first")!.frames.at(-1)!.clipPath).toBe("inset(0 200px 0 0)");
  expect(move("name of first")!.frames).toEqual([{ opacity: 0 }, { opacity: 1 }]);
  expect(draw).toHaveBeenCalled();
  expect(motion.current!.widthOf(document.querySelector("#first")!, 60)).toBe(160);
  act(() => moves.at(-1)!.onfinish!());
  expect(document.querySelector("#first")!.textContent).toBe("");
  expect(motion.current!.widthOf(document.querySelector("#first")!, 60)).toBe(60);
});

it("uncovers the cards of a stage that opens", () => {
  const { rerender } = render(<Board open={["second"]} />);
  rerender(<Board open={["first", "second"]} />);
  expect(move("cards of first")!.frames[0].clipPath).toBe("inset(0 200px 0 0)");
  expect(move("second")!.frames[0].translate).toBe("-200px 0px");
});
