import { useEffect } from "react";

/** How long something may load on the phone before Lens says that the connection is slow. */
export const SLOW_LOADING_MS = 8000;
/** One thing that opens hands over to the next (the page, the plugin, the chat): for the person that is one wait. */
const HANDOVER_MS = 1000;
const waiting = new Set<symbol>();
const listeners = new Set<() => void>();
let slow = false;
let timer: ReturnType<typeof setTimeout> | undefined;
let over: ReturnType<typeof setTimeout> | undefined;

function tell(next: boolean) {
  if (slow === next) return;
  slow = next;
  for (const listener of [...listeners]) listener();
}

/** Something that the person waits for is loading. Call the answer when it is there. */
export function phoneLoading(): () => void {
  const mine = Symbol();
  waiting.add(mine);
  clearTimeout(over);
  over = undefined;
  timer ??= setTimeout(() => tell(true), SLOW_LOADING_MS);
  return () => {
    if (!waiting.delete(mine) || waiting.size) return;
    over = setTimeout(() => {
      clearTimeout(timer);
      timer = over = undefined;
      tell(false);
    }, slow ? 0 : HANDOVER_MS);
  };
}

export const phoneLoadsSlowly = () => slow;

export function subscribePhoneLoading(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** While `active`, the person looks at something that is still loading. Nothing happens on the computer. */
export function usePhoneLoading(active: boolean): void {
  useEffect(() => {
    if (active && document.documentElement.dataset.lensMobile) return phoneLoading();
  }, [active]);
}
