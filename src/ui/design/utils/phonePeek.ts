import { useEffect, useRef, useSyncExternalStore, type HTMLAttributes } from "react";
import { phoneMedia } from "@/lib/phoneMedia";

const DOUBLE_TAP = 280;
const LONG_PRESS = 550;
/** Restoring an existing menu is not a new hold or click. */
export const RESTORE_PHONE_MENU = Symbol("restore-phone-menu");

export function holdFeedback() {
  (window as Window & { lensHaptic?: { postMessage(value: string): void } })
    .lensHaptic?.postMessage("hold");
}

const phoneLayoutListeners = new Set<() => void>();
let phoneLayoutUnsub: (() => void) | null = null;

function subscribe(listener: () => void) {
  phoneLayoutListeners.add(listener);
  if (phoneLayoutListeners.size === 1) {
    const media = phoneMedia();
    let pendingTimer: ReturnType<typeof setTimeout> | null = null;
    const onChange = () => {
      // Yield one macrotask after matchMedia change so phoneViewport's
      // data-lens-phone attribute toggle settles before React remounts
      // desktop/phone chrome (avoids forced layout inside the media listener).
      if (pendingTimer !== null) clearTimeout(pendingTimer);
      pendingTimer = setTimeout(() => {
        pendingTimer = null;
        for (const fn of [...phoneLayoutListeners]) fn();
      }, 0);
    };
    media?.addEventListener?.("change", onChange);
    phoneLayoutUnsub = () => {
      if (pendingTimer !== null) {
        clearTimeout(pendingTimer);
        pendingTimer = null;
      }
      media?.removeEventListener?.("change", onChange);
    };
  }
  return () => {
    phoneLayoutListeners.delete(listener);
    if (phoneLayoutListeners.size === 0) {
      phoneLayoutUnsub?.();
      phoneLayoutUnsub = null;
    }
  };
}
function phoneLayout() {
  const media = phoneMedia();
  return !!media && (media.matches || document.documentElement.hasAttribute("data-lens-phone"));
}
export function usePhoneLayout() {
  return useSyncExternalStore(subscribe, phoneLayout, () => false);
}

type Action = (from: HTMLElement) => void;
type Options = {
  enabled?: boolean;
  open: boolean;
  dismiss(): void;
  warm?(): void;
  peek: Action;
  direct?: boolean;
  /** Omit to let the double tap reach the existing activation handler. */
  go?: Action;
  /** Omit to deliver the normal contextmenu event to the touched element. */
  menu?: Action;
  /** This is the wrapper around a chip, not a row containing other controls. */
  wrapTrigger?: boolean;
};

type Gesture = Pick<HTMLAttributes<HTMLElement>,
  "onClickCapture" | "onContextMenuCapture" | "onPointerDownCapture" | "onPointerMoveCapture" | "onPointerUpCapture" | "onPointerCancelCapture">;
export type SheetGesture = Pick<Gesture, "onClickCapture" | "onPointerDownCapture" | "onPointerCancelCapture">;

/**
 * What a hold opens lies under the finger already. Lifting that finger must not press what is there: a menu takes the
 * lift itself, a button the click after it. Everything else goes on, a key and another finger too.
 */
function keepsTheLift(finger: number): void {
  let lifted = false;
  let after: ReturnType<typeof setTimeout>;
  const over = () => {
    clearTimeout(after);
    window.removeEventListener("pointerup", lift, true);
    window.removeEventListener("pointercancel", cancel, true);
    window.removeEventListener("pointerdown", next, true);
    window.removeEventListener("click", click, true);
  };
  const lift = (event: PointerEvent) => {
    if (event.pointerId !== finger || lifted) return;
    lifted = true;
    event.stopPropagation();
    // The click comes right after the finger, or not at all.
    after = setTimeout(over, 80);
  };
  const cancel = (event: PointerEvent) => { if (event.pointerId === finger) over(); };
  // The same finger comes down again: its lift was lost, outside the window for example.
  const next = (event: PointerEvent) => { if (lifted || event.pointerId === finger) over(); };
  const click = (event: MouseEvent) => {
    // A key, a screen reader and a program press without a finger.
    if (!lifted || event.detail === 0) return;
    const by = (event as Partial<PointerEvent>).pointerId;
    if (by !== undefined && by > 0 && by !== finger) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    over();
  };
  window.addEventListener("pointerup", lift, true);
  window.addEventListener("pointercancel", cancel, true);
  window.addEventListener("pointerdown", next, true);
  window.addEventListener("click", click, true);
}

/** One tap previews, two open the target, holding opens the existing menu.
 * Keep native scrolling, modified links and nested row controls independent. */
export function usePhonePeekGesture({ peek, go, menu, enabled = true, wrapTrigger, open, dismiss, warm, direct }: Options): {
  gesture: Gesture; sheetGesture: SheetGesture;
} {
  const phone = usePhoneLayout();
  const tap = useRef<{ x: number; y: number; until: number; target: HTMLElement; from: HTMLElement; second: boolean }>();
  const hold = useRef<ReturnType<typeof setTimeout>>();
  const start = useRef<{ x: number; y: number }>();
  const consumed = useRef(false);
  /** The finger that is down now. */
  const finger = useRef<number>();
  function guardLift() {
    if (finger.current !== undefined) keepsTheLift(finger.current);
    finger.current = undefined;
  }
  function cancelHold() {
    clearTimeout(hold.current);
    start.current = undefined;
  }
  function cancelTap() {
    tap.current = undefined;
  }
  useEffect(() => () => { cancelTap(); cancelHold(); }, [phone, enabled]);
  useEffect(() => { if (!open) cancelTap(); }, [open]);
  if (!phone || !enabled) return { gesture: {}, sheetGesture: {} };
  function owns(from: HTMLElement, target: EventTarget) {
    if (!(target instanceof Element) || !from.contains(target)) return false;
    const control = target.closest("button,a,input,textarea,select,[role=button],[contenteditable=true],[data-phone-gesture]");
    return !control || control === from || !from.contains(control)
      || control.hasAttribute("data-phone-trigger") || Boolean(wrapTrigger && control === from.firstElementChild);
  }
  // The first click mounts a modal immediately. A second tap at the same point
  // now hits the sheet or its backdrop, not the original chip. Only claim a
  // complete second press, never keyboard clicks or a scroll.
  const sheetGesture: SheetGesture = {
    onPointerDownCapture(event) {
      const first = tap.current;
      if (!first || event.button !== 0 || performance.now() > first.until
          || Math.hypot(event.clientX - first.x, event.clientY - first.y) > 20) {
        cancelTap();
        return;
      }
      first.second = true;
      event.stopPropagation();
    },
    onPointerCancelCapture: cancelTap,
    onClickCapture(event) {
      const first = tap.current;
      if (!first?.second || performance.now() > first.until
          || Math.hypot(event.clientX - first.x, event.clientY - first.y) > 20) return;
      event.preventDefault();
      event.stopPropagation();
      if (!first.from.isConnected || !first.from.contains(first.target)) return;
      // Use the same checked activation as a second click directly on the chip.
      first.target.click();
    },
  };
  const gesture: Gesture = {
    onPointerDownCapture(event) {
      if (event.button !== 0 || !owns(event.currentTarget, event.target)) return;
      warm?.();
      cancelHold();
      consumed.current = false;
      const { currentTarget: from, clientX, clientY, target } = event;
      start.current = { x: clientX, y: clientY };
      finger.current = event.pointerId;
      hold.current = setTimeout(() => {
        if (!from.isConnected || !(target instanceof Element) || !from.contains(target)) return;
        cancelTap();
        guardLift();
        if (menu) { consumed.current = true; holdFeedback(); menu(from); }
        else target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX, clientY, button: 2 }));
      }, LONG_PRESS);
    },
    onPointerMoveCapture(event) {
      if (start.current && Math.hypot(event.clientX - start.current.x, event.clientY - start.current.y) > 10) {
        cancelHold();
        consumed.current = true;
      }
    },
    onPointerUpCapture() { cancelHold(); finger.current = undefined; },
    onPointerCancelCapture() { cancelHold(); finger.current = undefined; consumed.current = true; },
    onContextMenuCapture(event) {
      if (!owns(event.currentTarget, event.target)) return;
      cancelTap();
      cancelHold();
      if (RESTORE_PHONE_MENU in event.nativeEvent) { consumed.current = false; return; }
      // The system's own hold may come before ours.
      guardLift();
      const alreadyHandled = consumed.current;
      if (!alreadyHandled) holdFeedback();
      consumed.current = true;
      if (menu || alreadyHandled) {
        event.preventDefault();
        event.stopPropagation();
        if (!alreadyHandled) menu?.(event.currentTarget);
      }
    },
    onClickCapture(event) {
      const from = event.currentTarget;
      if (event.button !== 0 || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey || !owns(from, event.target)) return;
      cancelHold();
      // A key, a screen reader and a program press without a finger: no hold or pull before it was theirs.
      if (event.detail === 0) consumed.current = false;
      const double = open && tap.current?.from === from && performance.now() <= tap.current.until;
      cancelTap();
      if (double && !consumed.current) dismiss();
      if ((direct || (double && !go)) && !consumed.current) return;
      event.preventDefault();
      event.stopPropagation();
      if (consumed.current) { consumed.current = false; return; }
      if (double) { go?.(from); return; }
      const target = event.target instanceof HTMLElement ? event.target
        : (event.target as Element).closest<HTMLElement>("button,a,[role=button]") ?? from;
      tap.current = { x: event.clientX, y: event.clientY, until: performance.now() + DOUBLE_TAP, from, target, second: false };
      peek(from);
    },
  };
  return { gesture, sheetGesture };
}
