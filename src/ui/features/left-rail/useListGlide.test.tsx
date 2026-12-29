// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearMovements, isMovementActive } from "@/ui/workbench/routing/panelDragSignals";
import { useListGlide } from "./useListGlide";

function List({ shown, first }: { shown: boolean; first?: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  useListGlide(box, shown, first);
  return <div ref={box} data-testid="list"><i /></div>;
}

let reduced = false;
beforeEach(() => {
  reduced = false;
  vi.useFakeTimers();
  vi.stubGlobal("matchMedia", () => ({ matches: reduced }));
  HTMLElement.prototype.animate = vi.fn() as never;
});
afterEach(() => {
  cleanup();
  clearMovements();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete (HTMLElement.prototype as { animate?: unknown }).animate;
});

it("says that the list moves until its own glide is over", () => {
  const { getByTestId } = render(<List shown />);
  expect(isMovementActive()).toBe(true);
  getByTestId("list").firstElementChild!.dispatchEvent(new Event("animationend", { bubbles: true }));
  expect(isMovementActive()).toBe(true);
  getByTestId("list").dispatchEvent(new Event("animationend"));
  expect(isMovementActive()).toBe(false);
});

it("ends by itself, and with the list", () => {
  const view = render(<List shown />);
  vi.advanceTimersByTime(260);
  expect(isMovementActive()).toBe(false);
  view.rerender(<List shown={false} />);
  view.rerender(<List shown />);
  expect(isMovementActive()).toBe(true);
  view.unmount();
  expect(isMovementActive()).toBe(false);
});

it("holds nothing up at the start of a window, or when movement is reduced", () => {
  const view = render(<List shown first />);
  expect(isMovementActive()).toBe(false);
  reduced = true;
  view.rerender(<List shown={false} first />);
  view.rerender(<List shown first />);
  expect(isMovementActive()).toBe(false);
});
