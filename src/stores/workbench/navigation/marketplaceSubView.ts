import type { MarketplaceSubViewRef } from "./viewRef";

/**
 * Map a raw MarketplaceView (or any unknown value from a CustomEvent detail)
 * to a typed `MarketplaceSubViewRef` that can be stored in the nav stack.
 *
 * Returns `null` for views that are not restorable (agent-draft holds
 * non-serialisable draft state) or for any unrecognised kind.
 *
 * Extracted here so it can be shared between `useMarketplaceNavState`
 * (the focused marketplace-nav listener) and `useMarketplaceNavigation`
 * (the direct record-at-navigation hook added in Task 9).
 */
export function toSubView(view: unknown): MarketplaceSubViewRef | null {
  const v = view as { kind?: string; profileId?: string; scaffoldId?: string } | null;
  if (v?.kind === "catalog") return { kind: "catalog" };
  if (v?.kind === "auxiliaries") return { kind: "auxiliaries" };
  if (v?.kind === "agent-current") return { kind: "agent-current" };
  if (v?.kind === "agent" && typeof v.profileId === "string") {
    return { kind: "agent", profileId: v.profileId };
  }
  if (v?.kind === "scaffold-profile" && typeof v.profileId === "string") {
    return { kind: "scaffold-profile", profileId: v.profileId };
  }
  if (
    v?.kind === "scaffold-config" &&
    typeof v.profileId === "string" &&
    typeof v.scaffoldId === "string"
  ) {
    return { kind: "scaffold-config", profileId: v.profileId, scaffoldId: v.scaffoldId };
  }
  // agent-draft and any unrecognised kind hold non-serialisable draft state;
  // they are not restorable, so we return null to keep the last good sub-view.
  return null;
}
