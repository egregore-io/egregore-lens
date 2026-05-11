const CONTEXT_EXPLORER_DETACHED_KEY = "lens:context-explorer-detached";
const CONTEXT_EXPLORER_DOCK_EVENT = "lens:context-explorer-dock";

export function isContextExplorerDetached(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(CONTEXT_EXPLORER_DETACHED_KEY) === "true";
  } catch {
    return false;
  }
}

export function setContextExplorerDetached(detached: boolean): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      CONTEXT_EXPLORER_DETACHED_KEY,
      detached ? "true" : "false",
    );
  } catch {
    // Keep the in-memory event path working even if storage is unavailable.
  }
  window.dispatchEvent(
    new CustomEvent(CONTEXT_EXPLORER_DOCK_EVENT, {
      detail: { detached },
    }),
  );
}

export function subscribeContextExplorerDock(
  listener: (detached: boolean) => void,
): () => void {
  if (typeof window === "undefined") return () => {};

  const onDockEvent = (event: Event) => {
    if (!(event instanceof CustomEvent)) return;
    listener(Boolean(event.detail?.detached));
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key !== CONTEXT_EXPLORER_DETACHED_KEY) return;
    listener(event.newValue === "true");
  };

  window.addEventListener(CONTEXT_EXPLORER_DOCK_EVENT, onDockEvent);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(CONTEXT_EXPLORER_DOCK_EVENT, onDockEvent);
    window.removeEventListener("storage", onStorage);
  };
}
