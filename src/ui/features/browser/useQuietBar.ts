import { useCallback, useEffect, useRef, useState, type FocusEvent, type RefObject } from "react";

/** How long the pointer rests before the bar comes, by where it is, and before it goes. */
const REST_MS = { row: 170, lip: 90, bar: 0 } as const;
const LEAVE_MS = 420;
type Zone = keyof typeof REST_MS;

function zoneOf(target: EventTarget | null, root: HTMLElement, surfaceId: string): Zone | null {
  if (!(target instanceof Element)) return null;
  if (root.contains(target)) return target.closest(".browser-bar") ? "bar" : target.closest(".browser-lip") ? "lip" : null;
  // The row with the tabs, where this pane has its seat, or the pane's own row.
  const row = target.closest<HTMLElement>(".lens-header-side-tab-area, .lens-surface-frame-row");
  if (!row) return null;
  const mine = row.matches(".lens-surface-frame-row")
    ? row.dataset.surfaceIdSeated === surfaceId || root.closest(".lens-surface-frame")?.contains(row)
    : row.querySelector<HTMLElement>("[data-surface-id-seated]")?.dataset.surfaceIdSeated === surfaceId;
  return mine ? "row" : null;
}

function seenFocus(target: Element): boolean {
  try {
    return target.matches(":focus-visible");
  } catch {
    return false;
  }
}

/**
 * A bar that lies out of sight over the page and comes when it is wanted: by the
 * pointer, by a press, or by the keyboard standing in it. `held` keeps it.
 */
export function useQuietBar(root: RefObject<HTMLElement | null>, surfaceId: string, held: boolean) {
  const [asked, setAsked] = useState(false);
  const [keys, setKeys] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  const wait = useCallback((wanted: boolean, ms: number) => {
    window.clearTimeout(timer.current);
    if (ms <= 0) setAsked(wanted);
    else timer.current = window.setTimeout(() => setAsked(wanted), ms);
  }, []);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  useEffect(() => {
    let at: Zone | null = null;
    const move = (target: EventTarget | null) => {
      const next = root.current ? zoneOf(target, root.current, surfaceId) : null;
      if (next === at) return;
      at = next;
      wait(next !== null, next ? REST_MS[next] : LEAVE_MS);
    };
    const over = (event: PointerEvent) => {
      if (event.pointerType === "mouse" && !event.buttons) move(event.target);
    };
    // Into a page or out of the window nothing says where the pointer went.
    const out = (event: PointerEvent) => {
      if (event.pointerType !== "mouse") return;
      if (!event.relatedTarget || (event.relatedTarget as Element).localName === "webview") move(null);
    };
    document.addEventListener("pointerover", over);
    document.addEventListener("pointerout", out);
    return () => {
      document.removeEventListener("pointerover", over);
      document.removeEventListener("pointerout", out);
    };
  }, [root, surfaceId, wait]);
  return {
    shown: held || asked || keys,
    /** Brings it now. With `ms` it goes again unless something holds it by then. */
    call: useCallback((ms?: number) => {
      wait(true, 0);
      if (ms) timer.current = window.setTimeout(() => setAsked(false), ms);
    }, [wait]),
    dismiss: useCallback(() => {
      wait(false, 0);
      setKeys(false);
    }, [wait]),
    /** For the bar: the keyboard standing in it holds it. */
    focus: {
      onFocus: (event: FocusEvent<HTMLElement>) => {
        // A menu of the bar stands elsewhere in the page and is held by itself.
        if (event.currentTarget.contains(event.target) && seenFocus(event.target)) setKeys(true);
      },
      onBlur: (event: FocusEvent<HTMLElement>) => { if (!event.currentTarget.contains(event.relatedTarget)) setKeys(false); },
    },
  };
}
