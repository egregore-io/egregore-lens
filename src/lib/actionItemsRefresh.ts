import { LENS_ACTION_ITEMS_REFRESH_EVENT } from "@/lib/protocol";

type RefreshListener = (event: Event) => void;
const listeners = new Set<{ listener: RefreshListener }>();

function reportSubscriberError(error: unknown): void {
  if (
    typeof window !== "undefined" &&
    typeof window.dispatchEvent === "function" &&
    typeof ErrorEvent === "function"
  ) {
    const message = error instanceof Error ? error.message : String(error);
    const event = new ErrorEvent("error", { error, message, cancelable: true });
    window.dispatchEvent(event);
    if (!event.defaultPrevented && typeof console !== "undefined" && typeof console.error === "function") {
      console.error(error);
    }
    return;
  }
  queueMicrotask(() => {
    throw error;
  });
}

function dispatch(event: Event): void {
  for (const entry of [...listeners]) {
    if (!listeners.has(entry)) continue;
    try {
      entry.listener(event);
    } catch (error) {
      reportSubscriberError(error);
    }
  }
}

/**
 * Subscribe to the app's single shared window listener for
 * `LENS_ACTION_ITEMS_REFRESH_EVENT`. Ref-counted per subscription so the last
 * unsubscribe removes the window listener cleanly.
 */
export function subscribeActionItemsRefresh(listener: RefreshListener): () => void {
  if (typeof window === "undefined" || typeof window.addEventListener !== "function") {
    return () => undefined;
  }
  const entry = { listener };
  listeners.add(entry);
  if (listeners.size === 1) {
    window.addEventListener(LENS_ACTION_ITEMS_REFRESH_EVENT, dispatch);
  }
  return () => {
    if (!listeners.delete(entry)) return;
    if (listeners.size === 0 && typeof window.removeEventListener === "function") {
      window.removeEventListener(LENS_ACTION_ITEMS_REFRESH_EVENT, dispatch);
    }
  };
}
