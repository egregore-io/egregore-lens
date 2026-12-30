// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { usePhonePeekGesture } from "./phonePeek";

afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); document.documentElement.removeAttribute("data-lens-mobile"); });

it("presses nothing in the menu that a hold opened when the finger is lifted, and takes the next touch", () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
  document.documentElement.setAttribute("data-lens-mobile", "");
  vi.useFakeTimers();
  const stop = vi.fn();
  function Row() {
    const [menu, setMenu] = useState(false);
    const { gesture } = usePhonePeekGesture({ open: false, dismiss() {}, peek() {}, menu: () => setMenu(true) });
    return <><div {...gesture}>Agent</div>{menu ? <button type="button" onClick={stop}>Stop</button> : null}</>;
  }
  render(<Row />);
  fireEvent.pointerDown(screen.getByText("Agent"), { button: 0 });
  act(() => { vi.advanceTimersByTime(600); });
  const under = screen.getByRole("button", { name: "Stop" });

  fireEvent.pointerUp(under);
  fireEvent.click(under);
  expect(stop).not.toHaveBeenCalled();

  fireEvent.pointerDown(under, { button: 0 });
  fireEvent.pointerUp(under);
  fireEvent.click(under);
  expect(stop).toHaveBeenCalledOnce();
});
