// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { PhoneSheet } from "./PhoneSheet";
import { isPhoneFlick } from "./phoneSheetDrag";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function sheet() {
  vi.stubGlobal("PointerEvent", MouseEvent);
  const close = vi.fn();
  render(<PhoneSheet label="Preview" onClose={close}><article>Body</article></PhoneSheet>);
  const dialog = screen.getByRole("dialog");
  vi.spyOn(dialog, "getBoundingClientRect").mockReturnValue({ height: 400 } as DOMRect);
  return { dialog, close };
}

function swipe(target: Element, from: number, to: number) {
  fireEvent.pointerDown(target, { button: 0, clientY: from });
  fireEvent.pointerMove(target, { clientY: to });
  fireEvent.pointerUp(target, { clientY: to });
}

it("expands from the header, ignores jitter, dismisses beyond 25% via the handle", () => {
  const { dialog, close } = sheet();
  swipe(screen.getByText("Preview"), 330, 200);
  expect(dialog.dataset.tall).toBe("true");
  const grip = dialog.querySelector(".lens-phone-sheet-grip")!;
  swipe(grip, 200, 205);
  expect(close).not.toHaveBeenCalled();
  swipe(grip, 200, 310);
  expect(close).toHaveBeenCalledOnce();
});

it("keeps scroll ownership until a downward gesture starts at the top", () => {
  const { close } = sheet();
  const body = screen.getByText("Body");
  body.scrollTop = 40;
  swipe(body, 100, 250);
  expect(close).not.toHaveBeenCalled();
  body.scrollTop = 0;
  swipe(body, 100, 250);
  expect(close).toHaveBeenCalledOnce();
});

it("dismisses a backdrop tap", () => {
  const { close } = sheet();
  fireEvent.click(document.querySelector(".lens-phone-sheet-overlay")!);
  expect(close).toHaveBeenCalledOnce();
});

it("distinguishes a short fast flick from jitter and slow movement", () => {
  expect(isPhoneFlick(40, 46)).toBe(true);
  expect(isPhoneFlick(12, 5)).toBe(false);
  expect(isPhoneFlick(40, 300)).toBe(false);
  expect(isPhoneFlick(-40, 32)).toBe(false);
});
