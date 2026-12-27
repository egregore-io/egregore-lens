import { useEffect, useSyncExternalStore } from "react";

// Whether the board's own section stands in the rail right now. What stands there is not offered a second time over the board.
let shown = 0;
const listeners = new Set<() => void>();
const tell = (by: number) => { shown += by; listeners.forEach(notify => notify()); };
const subscribe = (notify: () => void) => { listeners.add(notify); return () => { listeners.delete(notify); }; };

/** Called by the section itself. */
export function useStandsInRail(): void {
  useEffect(() => { tell(1); return () => tell(-1); }, []);
}
export function useBoardRailShown(): boolean {
  return useSyncExternalStore(subscribe, () => shown > 0, () => false);
}
