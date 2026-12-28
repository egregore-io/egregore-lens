import {
  createContext,
  startTransition,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";

const SurfaceVisibilityContext = createContext<boolean>(true);

const NOOP_SUBSCRIBE = () => () => {};

function readDocumentVisible(): boolean {
  if (typeof document === "undefined") return true;
  return !document.hidden;
}

const docListeners = new Set<() => void>();
let docListenerInstalled = false;

function ensureDocListener(): void {
  if (docListenerInstalled || typeof document === "undefined") return;
  docListenerInstalled = true;
  document.addEventListener("visibilitychange", () => {
    for (const listener of [...docListeners]) listener();
  });
}

function subscribeDocumentVisible(listener: () => void): () => void {
  ensureDocListener();
  docListeners.add(listener);
  return () => {
    docListeners.delete(listener);
  };
}

/** True when the browser/Electron window document is not hidden or minimised. */
export function useDocumentVisible(): boolean {
  return useSyncExternalStore(
    subscribeDocumentVisible,
    readDocumentVisible,
    () => true,
  );
}

/**
 * Provides visibility for a mounted surface subtree (for example a warm tab in
 * `TiledRegion`). Hidden subtrees stay mounted to preserve local state and
 * scroll offset, while consumers of `useVisibleExternalStore` unsubscribe and
 * skip renders until visible again.
 */
export function SurfaceVisibilityProvider({
  visible,
  children,
}: {
  visible: boolean;
  children: ReactNode;
}) {
  const parentVisible = useContext(SurfaceVisibilityContext);
  return (
    <SurfaceVisibilityContext.Provider value={parentVisible && visible}>
      {children}
    </SurfaceVisibilityContext.Provider>
  );
}

/**
 * True when BOTH this surface tab AND the host window document are visible.
 * Defaults to `true` outside a `SurfaceVisibilityProvider`.
 */
export function useSurfaceVisible(): boolean {
  const surfaceVisible = useContext(SurfaceVisibilityContext);
  const docVisible = useDocumentVisible();
  return surfaceVisible && docVisible;
}

/**
 * Shared visibility-aware external store subscription hook.
 *
 * - Visible: subscribes normally to `subscribe`. When `options.transition` is
 *   `true`, store notifications are wrapped in `React.startTransition` so user
 *   key presses, clicks, and scrolls can interrupt background stream updates.
 * - Hidden: unsubscribes completely (zero renders, zero style/layout work) and
 *   returns the last seen snapshot. The store itself keeps receiving all data,
 *   unread marks, and notices. On returning to visible, it reads the latest
 *   snapshot once and re-subscribes.
 */
export function useVisibleExternalStore<T>(
  subscribe: (onStoreChange: () => void) => () => void,
  getSnapshot: () => T,
  getServerSnapshot?: () => T,
  options?: { transition?: boolean },
): T {
  const visible = useSurfaceVisible();
  const transition = options?.transition === true;
  const frozenRef = useRef<{ has: boolean; value: T }>({
    has: false,
    value: undefined as T,
  });
  const [, forceCatchUp] = useState(0);
  const wasVisibleRef = useRef(visible);

  // When transitioning back from hidden to visible, force a single catch-up
  // read if the underlying snapshot changed while unsubscribed.
  useEffect(() => {
    const wasVisible = wasVisibleRef.current;
    wasVisibleRef.current = visible;
    if (!wasVisible && visible) {
      const next = getSnapshot();
      if (!frozenRef.current.has || !Object.is(frozenRef.current.value, next)) {
        frozenRef.current = { has: true, value: next };
        if (transition) {
          startTransition(() => forceCatchUp((n) => n + 1));
        } else {
          forceCatchUp((n) => n + 1);
        }
      }
    }
  }, [visible, getSnapshot, transition]);

  const transitionSubscribe = useCallback(
    (onStoreChange: () => void) =>
      subscribe(() => {
        startTransition(onStoreChange);
      }),
    [subscribe],
  );

  const activeSubscribe = visible
    ? transition
      ? transitionSubscribe
      : subscribe
    : NOOP_SUBSCRIBE;

  const readSnapshot = (): T => {
    if (!visible && frozenRef.current.has) {
      return frozenRef.current.value;
    }
    const next = getSnapshot();
    frozenRef.current = { has: true, value: next };
    return next;
  };

  return useSyncExternalStore(
    activeSubscribe,
    readSnapshot,
    getServerSnapshot ?? getSnapshot,
  );
}
