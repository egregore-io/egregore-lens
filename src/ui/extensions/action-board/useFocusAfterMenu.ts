import { useEffect, type RefObject } from "react";

/** A field that a menu's choice opened: the menu gives the focus back to its own button first. */
export function useFocusAfterMenu(field: RefObject<HTMLElement>) {
  useEffect(() => {
    const timer = window.setTimeout(() => field.current?.focus({ preventScroll: true }), 30);
    return () => window.clearTimeout(timer);
  }, [field]);
}
