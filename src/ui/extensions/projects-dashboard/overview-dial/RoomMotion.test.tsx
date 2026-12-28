// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RoomMotion } from "./RoomMotion";

let moves: { what: string; from: Keyframe }[] = [];
beforeEach(() => {
  moves = [];
  Element.prototype.animate = function (this: Element, frames: Keyframe[]) {
    moves.push({ what: `${this.closest("[data-card]")!.getAttribute("data-card")} ${this.className}`.trim(), from: frames[0] });
    return { cancel: vi.fn() } as unknown as Animation;
  } as typeof Element.prototype.animate;
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const card = this.closest("[data-card]");
    return new DOMRect(0, card ? [...card.parentElement!.children].indexOf(card) * 100 : 0, 200, 100);
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(Element.prototype, "animate");
});

function Room({ waits, open = false }: { waits: boolean; open?: boolean }) {
  const room = useRef<HTMLDivElement>(null);
  return <div ref={room}>{[...(waits ? ["needs"] : []), "tickets"].map((card) =>
    <section key={card} data-card={card}><i className="od-plate" /><p className="od-body">{card}</p></section>)}
  <RoomMotion within={room} waits={waits} open={open} /></div>;
}

it("the cards make room and the one that waits rises into the gap", () => {
  const { rerender } = render(<Room waits={false} />);
  rerender(<Room waits />);
  expect(moves.find(({ what }) => what === "needs")!.from).toMatchObject({ opacity: 0, translate: "0 28px" });
  expect(moves.find(({ what }) => what === "tickets od-plate")!.from.transform).toBe("translate(0px, -100px) scale(1, 1)");
  expect(moves.find(({ what }) => what === "tickets od-body")!.from.translate).toBe("0px -100px");
});

it("nothing moves behind a card that fills the room", () => {
  const { rerender } = render(<Room waits={false} open />);
  rerender(<Room waits open />);
  expect(moves).toEqual([]);
});
