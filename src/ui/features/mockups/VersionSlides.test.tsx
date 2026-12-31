// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { VersionSlides } from "./VersionSlides";

type Move = { from: Keyframe; onfinish?: () => void; cancel(): void };
let moves: Move[] = [];
beforeEach(() => {
  moves = [];
  Element.prototype.animate = ((frames: Keyframe[]) => {
    const move: Move = { from: frames[0], cancel() {} };
    moves.push(move);
    return move;
  }) as unknown as typeof Element.prototype.animate;
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(Element.prototype, "animate");
});

const Version = ({ at, ready }: { at: number; ready: boolean }) => <VersionSlides id={ready ? `v${at}` : null} at={at} failed={false} still={(page) => page} otherwise={<p>Opening</p>}>
  {ready ? <iframe title={`v${at}`} /> : null}
</VersionSlides>;
const pages = () => [...document.querySelectorAll("iframe")].map(({ title }) => title);

it("the old version stays, as the same page, until the new one is there", () => {
  const { rerender, queryByText } = render(<Version at={17} ready />);
  const old = document.querySelector("iframe")!;
  rerender(<Version at={18} ready={false} />);
  expect(queryByText("Opening")).toBeNull();
  expect(document.querySelector("iframe")).toBe(old);
  rerender(<Version at={18} ready />);
  expect(pages()).toEqual(["v17", "v18"]);
  expect(moves).toEqual([]);
  fireEvent.load(document.querySelectorAll("iframe")[1]!);
  expect(moves[1]!.from.translate).toBe("100% 0");
  act(() => moves[1]!.onfinish!());
  expect(pages()).toEqual(["v18"]);
});

it("an earlier version comes from the left, and another choice in between leaves none behind", () => {
  const { rerender } = render(<Version at={18} ready />);
  rerender(<Version at={17} ready />);
  fireEvent.load(document.querySelectorAll("iframe")[1]!);
  expect(moves[1]!.from.translate).toBe("-100% 0");
  rerender(<Version at={16} ready />);
  expect(pages()).toEqual(["v17", "v16"]);
  fireEvent.load(document.querySelectorAll("iframe")[1]!);
  act(() => moves.at(-1)!.onfinish!());
  expect(pages()).toEqual(["v16"]);
});

it("simply shows the new version when no movement is wanted any more by the time it has loaded", () => {
  const { rerender } = render(<Version at={17} ready />);
  rerender(<Version at={18} ready />);
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  const next = document.querySelectorAll("iframe")[1];
  if (next) fireEvent.load(next);
  expect(moves).toEqual([]);
  expect(pages()).toEqual(["v18"]);
});
