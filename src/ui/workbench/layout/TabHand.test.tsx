// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { beginPaneTabDrag, endPaneTabDrag } from "./paneTabStripModel";
import { TabHand } from "./TabHand";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); act(() => endPaneTabDrag()); vi.useRealTimers(); });

const NAMES = ["Tilda", "Milo", "Nora"];
function hand(active: string | null, ids = NAMES) {
  const onSelect = vi.fn();
  const tree = (now: string | null, cards = ids) => (
    <div data-hand-strip=""><TabHand ids={cards} active={now} onSelect={onSelect}>{(id) => <button type="button" role="tab" onClick={() => onSelect(id)}>{id}</button>}</TabHand></div>
  );
  const view = render(tree(active));
  return { onSelect, show: (now: string | null, cards?: string[]) => view.rerender(tree(now, cards)) };
}
const own = () => document.querySelector<HTMLElement>(".lens-tab-hand")!;
const sides = () => [...document.querySelectorAll<HTMLElement>("[data-card]")].map((card) => card.dataset.side);
const wait = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

it("opens when it is pointed at for a moment, and closes again when it is left", () => {
  hand("Milo");
  expect(sides()).toEqual(["before", "front", "after"]);
  fireEvent.pointerEnter(own(), { pointerType: "mouse" });
  wait(100);
  expect(own().dataset.open).toBeUndefined();
  wait(60);
  expect(own().dataset.open).toBe("true");
  fireEvent.pointerLeave(own());
  fireEvent.pointerEnter(own(), { pointerType: "mouse" });
  wait(400);
  expect(own().dataset.open).toBe("true");
  fireEvent.pointerLeave(own());
  wait(300);
  expect(own().dataset.open).toBeUndefined();
});

it("keeps the chat in front that was there when another kind of tab is opened", () => {
  const { show } = hand("Tilda");
  show(null);
  expect(sides()).toEqual(["front", "after", "after"]);
  expect(document.querySelector("[data-on]")).toBeNull();
  show(null, ["Milo", "Nora"]);
  expect(sides()).toEqual(["before", "front"]);
});

it("goes from chat to chat with the arrow keys, round the ends", () => {
  const { onSelect } = hand("Nora");
  fireEvent.keyDown(screen.getByRole("tab", { name: "Nora" }), { key: "ArrowRight" });
  expect(onSelect).toHaveBeenLastCalledWith("Tilda");
  fireEvent.keyDown(screen.getByRole("tab", { name: "Nora" }), { key: "ArrowLeft" });
  expect(onSelect).toHaveBeenLastCalledWith("Milo");
});

it("lies open while a tab is carried", () => {
  hand("Milo");
  act(() => beginPaneTabDrag());
  expect(own().dataset.open).toBe("true");
  act(() => endPaneTabDrag());
  expect(own().dataset.open).toBeUndefined();
});
