// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Choices } from "./Choices";
import { Light } from "./Light";
import { Rises } from "./Rises";
import { Swaps } from "./Swaps";
import { WorkWord } from "./WorkWord";

type Move = { element: Element; from: Keyframe; waits: number; onfinish?: () => void };
let moves: Move[] = [];
let reduced = false;
beforeEach(() => {
  moves = [];
  reduced = false;
  Element.prototype.animate = function (this: Element, frames: Keyframe[], timing?: KeyframeAnimationOptions) {
    const move = { element: this, from: frames[0], waits: timing?.delay ?? 0, cancel: vi.fn(), pause: vi.fn(), play: vi.fn() };
    moves.push(move);
    return move as unknown as Animation;
  } as typeof Element.prototype.animate;
  vi.stubGlobal("matchMedia", () => ({ matches: reduced }));
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return new DOMRect(0, Number((this as HTMLElement).dataset.top ?? 0), 200, 40);
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(Element.prototype, "animate");
});

it("one word takes the place of another, and only the new one is read", () => {
  const Word = ({ word }: { word: string }) => <button type="button"><Swaps name={word} way="flies">{word}</Swaps></button>;
  const { rerender } = render(<Word word="Copy" />);
  rerender(<Word word="Copied" />);
  expect(screen.getByRole("button", { name: "Copied" })).toBeTruthy();
  act(() => moves[1].onfinish!());
  expect(document.body.textContent).toBe("Copied");
  reduced = true;
  rerender(<Word word="Copy" />);
  expect(moves).toHaveLength(2);
});

it("only the next step rises, not those that were there when the list opened", () => {
  function Steps({ steps, open }: { steps: string[]; open: boolean }) {
    const list = useRef<HTMLOListElement>(null);
    return <><ol ref={list}>{open ? steps.map((step) => <li key={step}>{step}</li>) : null}</ol><Rises within={list} open={open} /></>;
  }
  const { rerender } = render(<Steps steps={["one", "two"]} open={false} />);
  rerender(<Steps steps={["one", "two"]} open />);
  expect(moves).toEqual([]);
  rerender(<Steps steps={["one", "two", "three"]} open />);
  expect(moves.map(({ element, waits }) => [element.textContent, waits])).toEqual([["three", 0]]);
});

it("the mark glides to the answer one chooses, and leaves nothing behind", async () => {
  const Ask = ({ chosen }: { chosen: number }) => <Choices role="radiogroup">{[0, 1].map((at) => (
    <button key={at} type="button" role="radio" aria-checked={at === chosen} data-top={at * 50} style={{ background: "red" }}>{at}</button>
  ))}</Choices>;
  const { container, rerender } = render(<Ask chosen={0} />);
  rerender(<Ask chosen={1} />);
  await act(async () => {});
  expect(moves[0].from.translate).toBe("0px -50px");
  const chosen = screen.getAllByRole("radio")[1]!;
  expect(chosen.style.background).toBe("none");
  act(() => moves[0].onfinish!());
  expect(chosen.style.background).toBe("red");
  expect(container.querySelector("i")).toBeNull();
});

it("a button lights up when its work is done, never when it failed", () => {
  const Save = ({ busy, failed }: { busy: boolean; failed?: string }) => <button type="button"><WorkWord busy={busy} failed={failed} words={["Save", "Saving…", "Saved"]} /></button>;
  const { container, rerender } = render(<Save busy />);
  expect(screen.getByRole("button", { name: "Saving…" })).toBeTruthy();
  rerender(<Save busy={false} failed="offline" />);
  expect(container.querySelector(".lens-ring, svg")).toBeNull();
  rerender(<Save busy />);
  moves = [];
  rerender(<Save busy={false} />);
  const said = container.querySelector("[data-shown]")!;
  expect(said.querySelector("svg")).toBeTruthy();
  expect(moves.find(({ element }) => element === said)!.from).toEqual({ opacity: 0 });
  expect(container.querySelectorAll(".lens-ring")).toHaveLength(1);
  expect(screen.getByRole("button", { name: "Save" })).toBeTruthy();
  act(() => moves.findLast(({ element }) => element.matches(".lens-ring"))!.onfinish!());
  expect(container.querySelector(".lens-ring")).toBeNull();
});

it("the light goes over the words every four seconds, also when they change in between", () => {
  vi.useFakeTimers();
  try {
    const { rerender, unmount } = render(<Light>Reading</Light>);
    vi.advanceTimersByTime(600);
    expect(moves).toHaveLength(2);
    rerender(<Light>Testing</Light>);
    vi.advanceTimersByTime(3999);
    expect(moves).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(moves).toHaveLength(4);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
