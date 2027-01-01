import { createContext, useContext, useLayoutEffect, useRef, type RefObject } from "react";
import { comesFromBelow, goesBackInto, growsOutOf, leavesDownwards } from "./movement";

/** True once a window is closed but not yet taken apart. */
export const WindowLeaves = createContext(false);

/** A window that grows out of what was pressed and goes back into it. Marked with
 * `data-goes-elsewhere` it only fades: what it showed opens in another place. */
export function useOutOf(windowRef: RefObject<HTMLElement | null>, source: Element | null | undefined, behind = ".lens-overlay-band"): void {
  const from = useRef(source);
  const leaves = useContext(WindowLeaves);
  if (!leaves) from.current = source;
  useLayoutEffect(() => {
    if (leaves) return;
    const element = windowRef.current;
    growsOutOf(element, from.current);
    return () => goesBackInto(element, element && "goesElsewhere" in element.dataset ? null : from.current, element?.closest<HTMLElement>(behind));
  }, [windowRef, behind, leaves]);
}

/** A sheet of the phone: out of the sign it came from and back into it, or from below. */
export function useSheetMotion(sheetRef: RefObject<HTMLElement | null>, veilRef: RefObject<HTMLElement | null>, source: Element | null | undefined): void {
  const from = useRef(source);
  useLayoutEffect(() => {
    const sheet = sheetRef.current;
    const veil = veilRef.current;
    const sign = from.current;
    if (sign) growsOutOf(sheet, sign, veil);
    else comesFromBelow(sheet, veil);
    return () => {
      if (sign) goesBackInto(sheet, sign, veil);
      else leavesDownwards(sheet, veil);
    };
  }, [sheetRef, veilRef]);
}
