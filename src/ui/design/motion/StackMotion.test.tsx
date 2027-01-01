// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NeedCards } from "@/ui/extensions/projects-dashboard/NeedCards";
import { MovingList } from "./MovingList";
import { StackMotion } from "./StackMotion";

type Move = { name: string; from: Keyframe; to: Keyframe; timing: KeyframeAnimationOptions; onfinish?: () => void; cancel: () => void };
let moves: Move[] = [];
const shown = new Map<string, Keyframe[]>();
beforeEach(() => {
  moves = [];
  Element.prototype.animate = function (this: Element, frames: Keyframe[], timing: KeyframeAnimationOptions) {
    const move = { name: this.textContent!, from: frames[0], to: frames.at(-1)!, timing, cancel: vi.fn(), effect: { getTiming: () => timing } };
    moves.push(move);
    shown.set(move.name, frames);
    return move as unknown as Animation;
  } as typeof Element.prototype.animate;
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    if (!(this instanceof HTMLLIElement)) return new DOMRect(0, 0, 200, 400);
    return new DOMRect(0, [...(this.parentElement?.children ?? [])].indexOf(this) * 40, 200, 40);
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(Element.prototype, "animate");
});

function List({ rows, wave, still, fades }: { rows: string[]; wave?: boolean; still?: boolean; fades?: boolean }) {
  const within = useRef<HTMLUListElement>(null);
  return <><ul ref={within}>{rows.map((row) => <li key={row}>{row}</li>)}</ul><StackMotion within={within} stamp={rows.join()} wave={wave} still={still} fades={fades} /></>;
}
const move = (name: string) => moves.find((one) => one.name === name);

it("rows glide from where they stood, one after the other, and none runs into the next", () => {
  const { rerender } = render(<List rows={["a", "b", "c"]} wave />);
  rerender(<List rows={["c", "a", "b"]} wave />);
  expect(move("c")!.from.translate).toBe("0px 80px");
  expect(move("a")!.from.translate).toBe("0px -40px");
  expect(["c", "a", "b"].map((name) => move(name)!.timing.delay)).toEqual([0, 56, 28]);
});

it("one that comes is uncovered while the others make room", () => {
  const { rerender } = render(<List rows={["a", "b"]} />);
  rerender(<List rows={["a", "new", "b"]} />);
  expect(move("new")!.from.clipPath).toBe("inset(0 0 100% 0)");
  expect(move("b")!.from.translate).toBe("0px -40px");
  expect(move("a")).toBeUndefined();
});

it("one that goes is covered again and is gone at the end", () => {
  const { rerender } = render(<List rows={["a", "b", "c"]} />);
  rerender(<List rows={["a", "c"]} />);
  expect(screen.getByText("b").inert).toBe(true);
  expect(move("b")!.to.clipPath).toBe("inset(0 0 100% 0)");
  expect(move("c")!.from.translate).toBe("0px 40px");
  act(() => moves.at(-1)!.onfinish!());
  expect(screen.queryByText("b")).toBeNull();
});

it("nothing moves when nothing changed its place, or when it is another list", () => {
  const { rerender } = render(<List rows={["a", "b"]} />);
  rerender(<List rows={["a", "b"]} />);
  rerender(<List rows={["b", "a"]} still />);
  expect(moves).toEqual([]);
});

it("neighbours that come together are uncovered by one edge", () => {
  const { rerender } = render(<List rows={["a", "d"]} />);
  rerender(<List rows={["a", "b", "c", "d"]} />);
  expect(move("b")!.from.clipPath).toBe("inset(0 0 100% 0)");
  expect(shown.get("c")![1]).toMatchObject({ clipPath: "inset(0 0 100% 0)", offset: 0.5 });
  expect(move("d")!.from.translate).toBe("0px -80px");
});

it("the same thing drawn anew glides on, and another list simply stands there", () => {
  const Groups = ({ first, second, list }: { first: string[]; second: string[]; list?: string }) => {
    const within = useRef<HTMLDivElement>(null);
    return <><div ref={within}><ul>{first.map((row) => <li key={row} data-ticket={row}>{row}</li>)}</ul><ol>{second.map((row) => <li key={row} data-ticket={row}>{row}</li>)}</ol></div>
      <StackMotion within={within} stamp={[...first, "/", ...second].join()} list={list} pieces={(box) => box.querySelectorAll("li")} nameOf={(piece) => piece.dataset.ticket} /></>;
  };
  const { rerender } = render(<Groups first={["a", "b", "c"]} second={[]} />);
  rerender(<Groups first={["a", "b"]} second={["c"]} />);
  expect(move("c")!.from.translate).toBe("0px 80px");
  expect(document.querySelector("[data-leaves]")).toBeNull();
  moves = [];
  rerender(<Groups first={["b"]} second={[]} list="another" />);
  expect(moves).toEqual([]);
});

it("one opens while the other closes: the open one is uncovered and what stands between them glides", () => {
  const Cards = ({ open }: { open: string }) => {
    const within = useRef<HTMLUListElement>(null);
    return <><ul ref={within}>{["a", "b", "c"].map((row) => <li key={row} data-open={row === open}>{row}</li>)}</ul><StackMotion within={within} stamp={open} grows /></>;
  };
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const tall = (one: Element) => one.getAttribute("data-open") === "true" ? 100 : 40;
    const before = this instanceof HTMLLIElement ? [...this.parentElement!.children].slice(0, [...this.parentElement!.children].indexOf(this)) : [];
    return new DOMRect(0, before.reduce((sum, one) => sum + tall(one), 0), 200, this instanceof HTMLLIElement ? tall(this) : 400);
  });
  const { rerender } = render(<Cards open="a" />);
  rerender(<Cards open="c" />);
  const shuts = document.querySelector<HTMLElement>("[data-leaves]")!;
  expect([shuts.textContent, shuts.style.height, shuts.inert]).toEqual(["a", "100px", true]);
  expect(move("a")!.to.clipPath).toContain("inset(27px 0px 60px 0px");
  expect(new Set(moves.map(({ timing }) => timing.duration))).toEqual(new Set([200]));
  expect(move("b")!.from.translate).toBe("0px 60px");
  expect(moves.filter(({ name }) => name === "c").map(({ from }) => from.clipPath ?? from.translate)).toEqual(["inset(0 0 60px 0)", "0px 60px"]);
});

it("when a group folds, all that stands below closes the gap together", () => {
  const { rerender } = render(<List rows={["a", "b", "c", "d"]} wave />);
  rerender(<List rows={["a", "c", "d"]} wave />);
  expect(["c", "d"].map((name) => move(name)!.timing.delay)).toEqual([0, 0]);
});

it("one that was answered fades, and the others wait until it is nearly gone", () => {
  const { rerender } = render(<List rows={["a", "b"]} fades />);
  rerender(<List rows={["b"]} fades />);
  expect(move("a")!.from.opacity).toBe(1);
  expect(move("b")!.timing.delay).toBe(90);
  act(() => move("b")!.onfinish!());
  expect(screen.queryByText("a")).toBeNull();
});

it("a card that waits for somebody rises, and the whole page below it makes room", () => {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const cards = document.querySelectorAll("li:not([data-leaves])").length;
    if (this.tagName === "FOOTER") return new DOMRect(0, cards * 40, 200, 40);
    return new DOMRect(0, this instanceof HTMLLIElement ? [...this.parentElement!.children].indexOf(this) * 40 : 0, 200, 40);
  });
  const Page = ({ cards }: { cards: string[] }) => <div><section><NeedCards keys={cards} open={null}>{cards.map((card) => <li key={card}>{card}</li>)}</NeedCards></section><footer>below</footer></div>;
  const { rerender } = render(<Page cards={["a"]} />);
  rerender(<Page cards={["a", "new"]} />);
  expect(move("new")!.from).toEqual({ opacity: 0, translate: "0 10px" });
  expect(move("new")!.timing.delay ?? 0).toBe(0);
  expect(move("below")!.from.translate).toBe("0px -40px");
  expect(move("below")!.timing.duration).toBe(240);
});

const News = ({ rows, end = "first" }: { rows: string[]; end?: "first" | "last" }) => <MovingList as="ul" news={end} keys={rows}>{rows.map((row) => <li key={row}>{row}</li>)}</MovingList>;

it("only what is really new comes into a list of events, not the first ones and not older ones", async () => {
  const { rerender } = render(<News rows={[]} />);
  const show = (rows: string[]) => act(async () => rerender(<News rows={rows} />));
  await show(["b", "a"]);
  await show(["b", "a", "older"]);
  expect(moves).toEqual([]);
  await show(["new", "b", "a", "older"]);
  expect(move("new")!.from.translate).toBe("0 10px");
  expect(move("b")!.from.translate).toBe("0px -40px");
});

it("the last one shrinks into the word that counts it, also when the list is gone with it", async () => {
  const Notes = ({ rows }: { rows: string[] }) => <div><MovingList as="ul" news="any" keys={rows} into={() => document.querySelector("b")}>{rows.map((row) => <li key={row}>{row}</li>)}</MovingList><b>Resolved</b></div>;
  const { rerender } = render(<Notes rows={["a"]} />);
  await act(async () => rerender(<Notes rows={[]} />));
  expect(move("a")!.to.opacity).toBe(0);
  act(() => move("a")!.onfinish!());
  expect(screen.queryByText("a")).toBeNull();
});

it("of two that change places one passes over the other, on a ground that is gone afterwards", () => {
  const { rerender } = render(<List rows={["a", "b"]} />);
  rerender(<List rows={["b", "a"]} />);
  const [up, down] = [screen.getByText("b"), screen.getByText("a")];
  expect([up.style.zIndex, down.style.zIndex]).toEqual(["1", ""]);
  expect([up.childElementCount, down.childElementCount]).toEqual([1, 0]);
  act(() => { for (const one of moves) one.onfinish?.(); });
  expect([up.childElementCount, up.style.zIndex]).toEqual([0, ""]);
});
