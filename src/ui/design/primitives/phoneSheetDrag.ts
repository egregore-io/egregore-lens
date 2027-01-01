import { useRef, type PointerEvent, type UIEvent } from "react";

export function isPhoneFlick(deltaY: number, durationMs: number) {
  return deltaY >= 32 && durationMs > 0 && deltaY / durationMs >= 0.65;
}

/** How far one has to pull before letting go throws it away. */
const THROWN = 0.25;

type Drag = {
  pointer: number;
  x: number;
  y: number;
  at: number;
  height: number;
  handle: boolean;
};

/** Nothing between the finger and the sheet can be scrolled further the way the finger goes. */
function atItsEnd(from: Element, sheet: HTMLElement, upwards: boolean) {
  for (let node: Element | null = from; node; node = node.parentElement) {
    if (upwards ? node.scrollTop + node.clientHeight < node.scrollHeight - 1 : node.scrollTop > 0) return false;
    if (node === sheet) return true;
  }
  return false;
}

/** A gesture starting inside scrolled content always belongs to the reader.
 * Only the grip/header can raise the sheet; a downward swipe from the top
 * can also dismiss it. Paint the pull directly, without rendering per frame.
 * A card that hangs at the top goes the other way: `away` is "up" for it. */
export function usePhoneSheetDrag(expand: () => void, close: () => void, away: "down" | "up" = "down") {
  const sign = away === "up" ? -1 : 1;
  const drag = useRef<Drag>();
  const reset = (sheet: HTMLElement) => {
    drag.current = undefined;
    sheet.style.removeProperty("--sheet-drag");
  };
  return {
    onPointerDown(event: PointerEvent<HTMLElement>) {
      const sheet = event.currentTarget;
      const origin = event.target;
      if (event.button !== 0 || drag.current || !(origin instanceof Element) || !sheet.contains(origin)) return;
      const handle = !!origin.closest(".lens-phone-sheet-head, .lens-phone-sheet-grip, .lens-peek-shell-head");
      if (!handle && (!atItsEnd(origin, sheet, away === "up") || origin.closest("button, a, input, textarea, select, [contenteditable=true]"))) return;
      drag.current = {
        pointer: event.pointerId, x: event.clientX, y: event.clientY, at: event.timeStamp,
        height: sheet.getBoundingClientRect().height, handle,
      };
    },
    onPointerMove(event: PointerEvent<HTMLElement>) {
      const start = drag.current;
      if (!start || start.pointer !== event.pointerId) return;
      const sheet = event.currentTarget;
      const dy = sign * (event.clientY - start.y);
      const dx = Math.abs(event.clientX - start.x);
      if (Math.max(Math.abs(dy), dx) < 6) return;
      if (dx > Math.abs(dy) || (!start.handle && dy < 0)) return reset(sheet);
      if (!sheet.hasPointerCapture?.(event.pointerId)) sheet.setPointerCapture?.(event.pointerId);
      sheet.style.setProperty("--sheet-drag", `${sign * Math.max(0, dy)}px`);
    },
    onPointerUp(event: PointerEvent<HTMLElement>) {
      const start = drag.current;
      if (!start || start.pointer !== event.pointerId) return;
      const sheet = event.currentTarget;
      const dy = sign * (event.clientY - start.y);
      const along = Math.abs(dy) > Math.abs(event.clientX - start.x);
      if (along && (dy > Math.max(12, start.height * THROWN) || isPhoneFlick(dy, event.timeStamp - start.at))) {
        // It leaves from where the finger let it go.
        drag.current = undefined;
        close();
        return;
      }
      reset(sheet);
      if (along && start.handle && dy <= -32) expand();
    },
    onPointerCancel(event: PointerEvent<HTMLElement>) { reset(event.currentTarget); },
    onLostPointerCapture(event: PointerEvent<HTMLElement>) {
      if (drag.current && event.currentTarget === event.target) reset(event.currentTarget);
    },
    onScrollCapture(event: UIEvent<HTMLElement>) {
      // Change allowed native pan directions for the *next* pointerdown.
      const scroller = event.target;
      if (scroller instanceof HTMLElement && scroller.matches("[data-peek-scroll], .lens-agent-peek-list, .lens-phone-sheet")) {
        scroller.toggleAttribute("data-phone-scrolled", scroller.scrollTop > 0);
      }
    },
  };
}
