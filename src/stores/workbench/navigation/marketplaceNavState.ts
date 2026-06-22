import { useEffect, useState } from "react";
import type { AppPageId, MarketplaceSubViewRef } from "./viewRef";
import { toSubView } from "./marketplaceSubView";

export type MarketplaceNavigationState = {
  activePage: "profiles" | "scaffolds" | null;
  canGoBack: boolean;
  canGoForward: boolean;
};

/** A sub-view tagged with the marketplace page it belongs to. The page tag lets
 * derivation reject a sub-view left over from a previous page (see
 * `subViewForPage`). */
export type StoredMarketplaceSubView = {
  page: "profiles" | "scaffolds";
  sub: MarketplaceSubViewRef;
};

/**
 * Apply a stored sub-view ONLY when it belongs to the page that is active right
 * now. `marketplaceSubView` is updated by a passive effect that can lag a page
 * switch by a render, so without this synchronous page match the recorder would
 * derive the PREVIOUS page's sub-view for one render and append a bogus
 * cross-page history entry (e.g. a `scaffolds` page recording a `profiles`
 * agent sub-view). A mismatch falls back to the page's default (catalog).
 */
export function subViewForPage(
  stored: StoredMarketplaceSubView | null,
  activePage: AppPageId | null,
): MarketplaceSubViewRef | null {
  if (stored === null) return null;
  return stored.page === activePage ? stored.sub : null;
}

/**
 * Focused hook that listens to `lens:marketplace-nav-state` events and returns
 * the current `MarketplaceNavigationState` plus the latest stored sub-view.
 * Event-fed; never derives from the global nav store.
 */
export function useMarketplaceNavState(activePage: AppPageId | null): {
  marketplaceNav: MarketplaceNavigationState;
  marketplaceSubView: StoredMarketplaceSubView | null;
} {
  const [marketplaceSubView, setMarketplaceSubView] =
    useState<StoredMarketplaceSubView | null>(null);

  const [marketplaceNav, setMarketplaceNav] = useState<MarketplaceNavigationState>({
    activePage: null,
    canGoBack: false,
    canGoForward: false,
  });

  useEffect(() => {
    if (!activePage) {
      setMarketplaceNav({ activePage: null, canGoBack: false, canGoForward: false });
      return;
    }
    // Reset on every page change so a stale sub-view from the previous
    // marketplace page is never used before the new nav-state event fires.
    setMarketplaceSubView(null);
    const updateNavState = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const page = event.detail?.activePage;
      const activeMarketplacePage =
        page === "profiles" || page === "scaffolds" ? page : null;
      setMarketplaceNav({
        activePage: activeMarketplacePage,
        canGoBack: Boolean(event.detail?.canGoBack),
        canGoForward: Boolean(event.detail?.canGoForward),
      });
      // Update the sub-view state so derivation picks it up on the next render.
      // Null-returning toSubView (agent-draft / unrecognised kinds) keeps the
      // last restorable sub-view rather than recording a bogus catalog entry.
      if (activeMarketplacePage) {
        const sub = toSubView(event.detail?.view);
        if (sub !== null) {
          setMarketplaceSubView({ page: activeMarketplacePage, sub });
        }
      } else {
        setMarketplaceSubView(null);
      }
    };
    window.addEventListener("lens:marketplace-nav-state", updateNavState);
    return () => {
      window.removeEventListener("lens:marketplace-nav-state", updateNavState);
    };
  }, [activePage]);

  return { marketplaceNav, marketplaceSubView };
}
