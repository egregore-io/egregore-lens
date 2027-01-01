// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BOX_MOVES, watchBoxMoves } from "./boxMoves";

type Move = { element: Element; from: Keyframe; onfinish?: () => void };
let moves: Move[] = [];
let tall = 60;
beforeEach(() => {
  moves = [];
  tall = 60;
  Element.prototype.animate = function (this: Element, frames: Keyframe[]) {
    const move = { element: this, from: frames[0], cancel: vi.fn() };
    moves.push(move);
    return move as unknown as Animation;
  } as typeof Element.prototype.animate;
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(() => tall);
});
afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(Element.prototype, "animate");
});

function chat() {
  document.body.innerHTML = `<div class="lens-chat-shell-root"><div class="lens-chat-shell-bottom-chrome"><div class="lens-composer-frame">
    <div class="lens-composer-strip"></div><div class="lens-composer-shell"><textarea></textarea></div></div></div></div>`;
  const find = (name: string) => document.querySelector<HTMLElement>(name)!;
  const [frame, strip, shell] = [find(".lens-composer-frame"), find(".lens-composer-strip"), find(".lens-composer-shell")];
  const watch = watchBoxMoves(frame);
  const change = (target: Element, now: number, change: { addedNodes?: Node[]; removedNodes?: Node[] }) => {
    tall = now;
    watch.changed([{ target, addedNodes: change.addedNodes ?? [], removedNodes: change.removedNodes ?? [] } as unknown as MutationRecord]);
  };
  return { frame, strip, shell, change };
}
const bar = () => Object.assign(document.createElement("b"), { textContent: "Working" });

it("the bar opens from a line and closes into one, and the chat is told of its room", () => {
  const { frame, strip, change } = chat();
  const told = vi.fn();
  document.querySelector(".lens-chat-shell-bottom-chrome")!.addEventListener(BOX_MOVES, told);
  const working = bar();
  strip.append(working);
  change(strip, 100, { addedNodes: [working] });
  expect(told).toHaveBeenCalledTimes(1);
  expect(moves.find(({ element }) => element === frame)!.from.clipPath).toMatch(/^polygon\(-1px 61px, /);
  working.remove();
  change(strip, 60, { removedNodes: [working] });
  const ghost = frame.querySelector<HTMLElement>(".lens-composer-frame-goes")!;
  expect(ghost.inert).toBe(true);
  expect(ghost.querySelector(".lens-composer-strip")!.textContent).toBe("Working");
  moves.at(-1)!.onfinish!();
  expect(frame.querySelector(".lens-composer-frame-goes")).toBeNull();
});

it("a question that was answered only fades", () => {
  const { frame, change } = chat();
  const card = document.createElement("section");
  card.dataset.auxActionCard = "";
  change(frame, 40, { removedNodes: [card] });
  const ghost = frame.querySelector(".lens-composer-frame-goes")!;
  expect(moves.filter(({ element }) => element === ghost).map(({ from }) => from)).toEqual([{ opacity: 1 }]);
  moves.at(-1)!.onfinish!();
  expect(frame.contains(ghost)).toBe(false);
});

it("writing makes the box higher without any movement", () => {
  const { shell, change } = chat();
  change(shell, 84, { addedNodes: [document.createElement("br")] });
  expect(moves).toEqual([]);
});
