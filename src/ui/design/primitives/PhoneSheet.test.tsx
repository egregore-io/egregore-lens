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

it("hangs a card under the sign it came from and throws it back upwards", () => {
  vi.stubGlobal("PointerEvent", MouseEvent);
  const sign = document.createElement("button");
  vi.spyOn(sign, "getBoundingClientRect").mockReturnValue({ height: 44, top: 60, bottom: 104 } as DOMRect);
  const close = vi.fn();
  render(<PhoneSheet label="Waiting" from={sign} onClose={close}><article>Body</article></PhoneSheet>);
  const dialog = screen.getByRole("dialog");
  vi.spyOn(dialog, "getBoundingClientRect").mockReturnValue({ height: 400 } as DOMRect);
  expect(dialog.dataset.at).toBe("top");
  const head = screen.getByText("Waiting");
  swipe(head, 200, 330);
  expect(close).not.toHaveBeenCalled();
  swipe(head, 330, 200);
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

it("traps Tab and Shift+Tab focus inside the sheet and restores previous focus on close", () => {
  const trigger = document.createElement("button");
  trigger.textContent = "Outside trigger";
  document.body.appendChild(trigger);
  trigger.focus();
  expect(document.activeElement).toBe(trigger);

  const { unmount } = render(
    <PhoneSheet label="Focus Trap" onClose={() => {}}>
      <button type="button">Action 1</button>
      <button type="button">Action 2</button>
    </PhoneSheet>,
  );

  const dialog = screen.getByRole("dialog");
  const closeBtn = screen.getByRole("button", { name: "Close" });
  const action2 = screen.getByRole("button", { name: "Action 2" });

  // Focus enters the dialog on mount.
  expect(dialog.contains(document.activeElement)).toBe(true);

  // Tab on the last focusable wraps to the first (Close).
  action2.focus();
  fireEvent.keyDown(dialog, { key: "Tab" });
  expect(document.activeElement).toBe(closeBtn);

  // Shift+Tab on the first focusable wraps to the last (Action 2).
  fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true });
  expect(document.activeElement).toBe(action2);

  // Unmounting restores focus back to the original outside trigger.
  unmount();
  expect(document.activeElement).toBe(trigger);
  trigger.remove();
});

it("ignores Escape during IME composition and dismisses on plain Escape", () => {
  const { dialog, close } = sheet();
  fireEvent.keyDown(dialog, { key: "Escape", isComposing: true, keyCode: 229 });
  expect(close).not.toHaveBeenCalled();
  fireEvent.keyDown(dialog, { key: "Escape" });
  expect(close).toHaveBeenCalledOnce();
});
