// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DraftLands } from "./DraftLands";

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
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(() =>
    new DOMRect(0, document.querySelector("[data-chat-empty]") ? 300 : 700, 600, 100));
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(Element.prototype, "animate");
});

const Chat = ({ draft }: { draft: boolean }) => (
  <div className="lens-chat-shell-root" data-chat-empty={draft || undefined}>
    {draft ? <h2 className="lens-chat-shell-empty-hero">Lens</h2> : null}
    <div className="lens-chat-shell-bottom-chrome-inner"><textarea /></div>
    <DraftLands draft={draft} />
  </div>
);

it("the box falls from the middle to the end, and the title is gone after it faded", () => {
  const { rerender } = render(<Chat draft />);
  const field = document.querySelector("textarea")!;
  field.focus();
  rerender(<Chat draft={false} />);
  expect(moves[0].from.translate).toBe("0px -400px");
  expect(document.activeElement).toBe(field);
  act(() => moves[1].onfinish!());
  expect(document.querySelector("h2")).toBeNull();
});

it("an empty chat that opens does not move, nor does anything with less motion", () => {
  const { rerender } = render(<Chat draft={false} />);
  rerender(<Chat draft />);
  reduced = true;
  rerender(<Chat draft={false} />);
  expect(moves).toEqual([]);
});
