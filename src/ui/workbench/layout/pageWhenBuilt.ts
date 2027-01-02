import { useDeferredValue, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { SurfaceInstance } from "@/ui/workbench/protocol";

/** So long the page of before may stand in for one that is still being built. */
export const LONGEST_WAIT_MS = 200;
/** These end with their tab: a shell or a web page that is closed is not shown a moment longer. */
const ENDS_AT_ONCE: ReadonlySet<string> = new Set(["terminal", "shell", "browser"]);

/**
 * The page a pane shows. One that has to be built first is built in small pieces, while the one of before still
 * stands and can be used; the pane changes over when it is complete. Tabs, name and rail follow the press at once.
 */
export function usePageWhenBuilt(
  wanted: SurfaceInstance | null,
  { atOnce, canStandIn }: { atOnce: boolean; canStandIn?: (prev: SurfaceInstance) => boolean },
): SurfaceInstance | null {
  const id = wanted?.id ?? null;
  // A page that is shown at once waits for nothing: nothing is drawn a second time for it.
  const built = useDeferredValue(atOnce ? null : id);
  const stands = useRef(wanted);
  const [hurried, setHurried] = useState<string | null>(null);
  const before = stands.current;
  const waits = !atOnce && id !== null && built !== id && hurried !== id
    && before !== null && before.id !== id && !ENDS_AT_ONCE.has(before.kind)
    && (!canStandIn || canStandIn(before));
  const shown = waits ? before : wanted;
  useLayoutEffect(() => { stands.current = shown; });
  useEffect(() => {
    if (!waits) return;
    const late = setTimeout(() => setHurried(id), LONGEST_WAIT_MS);
    return () => clearTimeout(late);
  }, [waits, id]);
  return shown;
}
