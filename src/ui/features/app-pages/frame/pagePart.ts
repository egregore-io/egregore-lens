import { createContext, useContext, useEffect, useRef, useSyncExternalStore } from "react";

/** What a page that somebody else fills in says to the frame around it. */
export type PagePart = Readonly<{
  /** The one thing it shows now; empty where it begins. */
  here: string;
  /** Back to where it begins. */
  home: () => void;
  /** It goes back to where one was in it by itself; the frame leaves its height alone. */
  keepsPlace?: boolean;
}>;

let part: PagePart | null = null;
const listeners = new Set<() => void>();
/** The list may stand far from the page, so what the page says is kept here. */
export function publishPagePart(next: PagePart | null) {
  part = next;
  for (const listener of [...listeners]) listener();
}
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
export const usePublishedPagePart = () => useSyncExternalStore(subscribe, () => part, () => part);

export const PagePartContext = createContext<((part: PagePart | null) => void) | null>(null);

export function usePagePart({ here, home, keepsPlace }: PagePart) {
  const publish = useContext(PagePartContext);
  const latest = useRef(home);
  latest.current = home;
  useEffect(() => { publish?.({ here, home: () => latest.current(), keepsPlace }); }, [publish, here, keepsPlace]);
  useEffect(() => () => publish?.(null), [publish]);
}
