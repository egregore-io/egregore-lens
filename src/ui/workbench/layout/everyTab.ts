import { useLayoutEffect, useSyncExternalStore } from "react";

type Asked = Readonly<{ others: number | null }>;
/** The views that ask for it: a theme whose tabs are part of its picture shows also a tab that is alone. */
let asked: readonly Asked[] = [];
const listeners = new Set<() => void>();
const ask = (next: readonly Asked[]) => { asked = next; listeners.forEach((tell) => tell()); };
const subscribe = (tell: () => void) => { listeners.add(tell); return () => void listeners.delete(tell); };

/**
 * As long as it stands in the view of the window, a pane with one tab shows it too.
 * `others`: so many tabs stand beside the open one, those opened last; the rest is in the list behind "more".
 */
export function EveryTab({ others = null }: { others?: number | null }) {
  useLayoutEffect(() => {
    const mine: Asked = { others };
    ask([...asked, mine]);
    return () => ask(asked.filter((one) => one !== mine));
  }, [others]);
  return null;
}
export const useEveryTab = () => useSyncExternalStore(subscribe, () => asked.length > 0, () => false);
export const useOtherTabs = () => useSyncExternalStore(subscribe, () => asked.at(-1)?.others ?? null, () => null);
