import { useLayoutEffect, useRef, type RefObject } from "react";
import { goesBackInto, growsOutOf } from "./movement";

/** A window that grows out of what was pressed and goes back into it. Marked with
 * `data-goes-elsewhere` it only fades: what it showed opens in another place. */
export function useOutOf(windowRef: RefObject<HTMLElement | null>, source: Element | null | undefined, behind = ".lens-overlay-band"): void {
  const from = useRef(source);
  from.current = source;
  useLayoutEffect(() => {
    const element = windowRef.current;
    growsOutOf(element, from.current);
    return () => goesBackInto(element, element && "goesElsewhere" in element.dataset ? null : from.current, element?.closest<HTMLElement>(behind));
  }, [windowRef, behind]);
}
