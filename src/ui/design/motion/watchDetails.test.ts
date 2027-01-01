// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { watchDetails } from "./watchDetails";

type Move = { name: string; from: Keyframe; to: Keyframe; onfinish?: () => void; cancel: () => void; pause: () => void; play: () => void };
let moves: Move[] = [];
let forget = () => {};
beforeEach(() => {
  moves = [];
  vi.useFakeTimers();
  Element.prototype.animate = function (this: Element, frames: Keyframe[]) {
    const move: Move = { name: this.id, from: frames[0], to: frames.at(-1)!, cancel: vi.fn(), pause: vi.fn(), play: vi.fn() };
    moves.push(move);
    return move as unknown as Animation;
  } as typeof Element.prototype.animate;
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  document.body.innerHTML = '<details id="fold"><summary>Sources <button id="own">Copy</button></summary><p id="body">Two files</p></details><p id="below">Next</p>';
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const fold = document.querySelector("details")!;
    const room = fold.open && document.querySelector<HTMLElement>("#body")!.style.position !== "absolute";
    return new DOMRect(0, this.id === "below" ? (room ? 80 : 20) : 0, 200, 20);
  });
  forget = watchDetails();
});
afterEach(() => {
  forget();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(Element.prototype, "animate");
});
const fold = () => document.querySelector("details")!;
const press = (selector: string) => { document.querySelector<HTMLElement>(selector)!.click(); vi.advanceTimersByTime(20); };
const move = (name: string) => moves.find((one) => one.name === name);

it("opened, its content is uncovered and what stands below glides", () => {
  press("summary");
  expect(fold().open).toBe(true);
  expect(move("body")!.from.clipPath).toBe("inset(0 0 100% 0)");
  expect(move("below")!.from.translate).toBe("0px -60px");
});

it("closed, it is seen until it is covered", () => {
  fold().open = true;
  press("summary");
  expect(fold().open).toBe(true);
  expect(move("below")!.from.translate).toBe("0px 60px");
  move("body")!.onfinish!();
  expect(fold().open).toBe(false);
  expect(document.querySelector<HTMLElement>("#body")!.style.cssText).toBe("");
});

it("a button in its heading and a press that was refused fold nothing", () => {
  press("#own");
  fold().addEventListener("click", (event) => event.preventDefault());
  press("summary");
  expect(moves).toEqual([]);
});
