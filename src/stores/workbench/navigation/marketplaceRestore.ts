import type { MarketplaceSubViewRef } from "./viewRef";

/**
 * A parked marketplace restore. `restoreMarketplace` dispatches a
 * `lens:marketplace-restore` event inside `requestAnimationFrame`, but that
 * event fires BEFORE the next paint while the marketplace page attaches its
 * listener in a post-paint effect — so a cold restore (the page is still
 * mounting) loses the event, and the nav recorder's restore marker stays stuck
 * forever. Parking the request in this module-level slot lets the page drain it
 * on mount regardless of event timing. The page tag rides along so the consumer
 * can route it to the correct catalog tab.
 */
export type MarketplaceRestoreRequest = {
  tab: "profiles" | "scaffolds";
  view: MarketplaceSubViewRef;
};

let pending: MarketplaceRestoreRequest | null = null;

/** Park a restore request for a marketplace page that may not be mounted yet. */
export function setPendingMarketplaceRestore(
  request: MarketplaceRestoreRequest,
): void {
  pending = request;
}

/** Take and clear the parked restore request, if any. */
export function consumePendingMarketplaceRestore(): MarketplaceRestoreRequest | null {
  const request = pending;
  pending = null;
  return request;
}
