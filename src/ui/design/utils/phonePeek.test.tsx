// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { usePhonePeekGesture } from "./phonePeek";

beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  document.documentElement.setAttribute("data-lens-mobile", "");
  vi.useFakeTimers();
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); document.documentElement.removeAttribute("data-lens-mobile"); });

function touch(on: Element, type: string, finger: number) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0 });
  Object.defineProperty(event, "pointerId", { value: finger });
  fireEvent(on, event);
}

it.each([
  ["our own hold", () => act(() => { vi.advanceTimersByTime(600); })],
  ["the hold of the system, before ours", (row: Element) => fireEvent.contextMenu(row)],
])("presses nothing in the menu that opened under the finger when it is lifted: %s", (_by, hold) => {
  const stop = vi.fn();
  const preview = vi.fn();
  const beside = vi.fn();
  function Row() {
    const [menu, setMenu] = useState(false);
    const { gesture } = usePhonePeekGesture({ open: false, dismiss() {}, peek: preview, menu: () => setMenu(true) });
    return <>
      <div {...gesture}>Agent</div>
      {/* One entry presses on the click, as a button, the other as soon as a finger is lifted over it, as a menu. */}
      {menu ? <><button type="button" onClick={stop}>Stop</button><div role="menuitem" onPointerUp={stop}>Restart</div></> : null}
      <button type="button" onClick={beside}>Beside</button>
    </>;
  }
  render(<Row />);
  const row = screen.getByText("Agent");
  touch(row, "pointerdown", 1);
  hold(row);
  const [button, entry, other] = [screen.getByText("Stop"), screen.getByText("Restart"), screen.getByText("Beside")];

  // A key and a second finger go on meanwhile, and change nothing for the first.
  fireEvent.click(other, { detail: 0 });
  touch(other, "pointerdown", 2);
  touch(other, "pointerup", 2);
  fireEvent.click(other, { detail: 1 });
  expect(beside).toHaveBeenCalledTimes(2);

  touch(entry, "pointerup", 1);
  fireEvent.click(button, { detail: 1 });
  expect(stop).not.toHaveBeenCalled();
  // Keyboard activation after the guard has swallowed the release.
  act(() => { vi.advanceTimersByTime(100); });
  fireEvent.click(row, { detail: 0 });
  expect(preview).toHaveBeenCalledOnce();

  touch(button, "pointerdown", 1);
  touch(button, "pointerup", 1);
  fireEvent.click(button, { detail: 1 });
  expect(stop).toHaveBeenCalledOnce();

  // The lift is lost outside the window. The next press is a new one.
  touch(row, "pointerdown", 1);
  hold(row);
  touch(other, "pointerdown", 1);
  touch(other, "pointerup", 1);
  fireEvent.click(other, { detail: 1 });
  expect(beside).toHaveBeenCalledTimes(3);
});
