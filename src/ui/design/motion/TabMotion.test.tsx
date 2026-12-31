// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TabMotion } from "./TabMotion";

type Move = { text: string; from: Keyframe; onfinish?: () => void };
let moves: Move[] = [];
beforeEach(() => {
  moves = [];
  Element.prototype.animate = function (this: Element, frames: Keyframe[]) {
    const move = { text: this.textContent ?? "", from: frames[0], cancel: vi.fn() };
    moves.push(move);
    return move as unknown as Animation;
  } as typeof Element.prototype.animate;
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const at = this.parentElement ? [...this.parentElement.children].indexOf(this) : 0;
    return this.getAttribute("role") === "tab" ? new DOMRect(at * 100, 0, 100, 40) : new DOMRect(0, 0, 900, 40);
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(Element.prototype, "animate");
});

function Bar({ tabs, along }: { tabs: string[]; along?: () => () => void }) {
  const strip = useRef<HTMLDivElement>(null);
  return <div ref={strip}>{tabs.map((tab) => <button key={tab} type="button" role="tab" data-drag-tab={tab}>{tab}</button>)}
    <TabMotion within={strip} stamp={tabs.join()} along={along} /></div>;
}
const way = (text: string, name: "translate" | "clipPath") => moves.find((move) => move.text === text && move.from[name])?.from[name];

it("the next one closes the gap, and what is left of a closed tab is no tab", () => {
  const { container, rerender } = render(<Bar tabs={["Board", "Notes"]} />);
  rerender(<Bar tabs={["Notes"]} />);
  expect(way("Notes", "translate")).toBe("100px 0");
  expect(screen.getAllByRole("tab")).toHaveLength(1);
  expect(container.querySelectorAll("[data-drag-tab]")).toHaveLength(1);
  act(() => { for (const move of moves) move.onfinish?.(); });
  expect(container.textContent).toBe("Notes");
});

it("a tab that opens comes from above, and one in the place of another simply stands there", () => {
  const { rerender } = render(<Bar tabs={["Board"]} />);
  rerender(<Bar tabs={["Board", "Notes"]} />);
  expect(moves.map(({ text, from }) => [text, from.translate])).toEqual([["Notes", "0 -30px"]]);
  rerender(<Bar tabs={["Board", "Plans"]} />);
  expect(moves).toHaveLength(1);
});

it("a bar that is closed while its tabs still glide stops what was drawn along", () => {
  const stop = vi.fn();
  const { rerender, unmount } = render(<Bar tabs={["Board", "Notes"]} along={() => stop} />);
  rerender(<Bar tabs={["Notes"]} along={() => stop} />);
  expect(stop).not.toHaveBeenCalled();
  unmount();
  expect(stop).toHaveBeenCalledOnce();
});
