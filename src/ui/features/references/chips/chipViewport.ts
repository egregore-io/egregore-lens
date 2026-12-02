// Shared viewport/interaction gate for reference chips (T-662).
// Off-screen chips in long chats stay dormant until they scroll near the
// viewport (ONE shared IntersectionObserver) or are hovered/focused/clicked.
// When IntersectionObserver is unavailable (e.g. jsdom unit tests without a
// stub), chips activate immediately to preserve unit-test behavior.
import { useCallback, useEffect, useRef, useState } from "react";

type IntersectListener = (intersecting: boolean) => void;

const VIEWPORT_ROOT_MARGIN = "200px 0px";

let sharedObserver: IntersectionObserver | null = null;
let sharedObserverCtor: typeof IntersectionObserver | undefined;
const observedElements = new Map<Element, IntersectListener>();

function ensureObserver(): IntersectionObserver | null {
  if (typeof IntersectionObserver !== "function") return null;
  if (sharedObserver && sharedObserverCtor === IntersectionObserver) {
    return sharedObserver;
  }
  sharedObserver?.disconnect();
  sharedObserver = null;
  sharedObserverCtor = IntersectionObserver;
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const listener = observedElements.get(entry.target);
        if (listener) listener(entry.isIntersecting);
      }
    },
    { rootMargin: VIEWPORT_ROOT_MARGIN },
  );
  sharedObserver = observer;
  for (const element of observedElements.keys()) {
    observer.observe(element);
  }
  return observer;
}

function observeChipElement(element: Element, listener: IntersectListener): () => void {
  observedElements.set(element, listener);
  const observer = ensureObserver();
  observer?.observe(element);
  return () => {
    if (observedElements.get(element) === listener) {
      observedElements.delete(element);
    }
    sharedObserver?.unobserve(element);
    if (observedElements.size === 0 && sharedObserver) {
      sharedObserver.disconnect();
      sharedObserver = null;
      sharedObserverCtor = undefined;
    }
  };
}

export type ChipActivation = {
  /** Attach to the chip trigger element to observe viewport visibility. */
  ref: (node: HTMLElement | null) => void;
  /** True when the chip is in/near the viewport or the user engaged with it. */
  active: boolean;
  /** True when the user explicitly hovered, focused, or clicked the chip. */
  engaged: boolean;
  /** Increments on each explicit interaction so transient `unavailable` results can retry. */
  engageNonce: number;
  /** Immediately activate (high priority) on hover, focus, or click. */
  engage: () => void;
};

/**
 * Gate chip metadata probes on viewport intersection or direct interaction.
 * Once a chip leaves the viewport, `active` returns to `false` (its cached
 * state stays rendered without flicker while avoiding background refresh
 * bursts for off-screen rows).
 */
export function useChipActivation(): ChipActivation {
  const hasObserver = typeof IntersectionObserver === "function";
  const [inView, setInView] = useState(!hasObserver);
  const [engaged, setEngaged] = useState(false);
  const [engageNonce, setEngageNonce] = useState(0);
  const cleanupRef = useRef<(() => void) | null>(null);

  const ref = useCallback((node: HTMLElement | null) => {
    cleanupRef.current?.();
    cleanupRef.current = null;
    if (!node) return;
    if (typeof IntersectionObserver !== "function") {
      setInView(true);
      return;
    }
    cleanupRef.current = observeChipElement(node, (intersecting) => {
      setInView(intersecting);
      if (!intersecting) setEngaged(false);
    });
  }, []);

  useEffect(() => {
    return () => {
      cleanupRef.current?.();
      cleanupRef.current = null;
    };
  }, []);

  const engage = useCallback(() => {
    setEngaged(true);
    setEngageNonce((count) => count + 1);
  }, []);

  return {
    ref,
    active: inView || engaged,
    engaged,
    engageNonce,
    engage,
  };
}
