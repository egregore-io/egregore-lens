import type {
  MarketplaceHistoryEntry,
  MarketplaceView,
} from "./types";

export function marketplaceHistoryEntriesEqual(
  left: MarketplaceHistoryEntry,
  right: MarketplaceHistoryEntry,
): boolean {
  return (
    left.tab === right.tab &&
    JSON.stringify(left.view) === JSON.stringify(right.view)
  );
}

export function isMarketplaceView(value: unknown): value is MarketplaceView {
  if (!value || typeof value !== "object") return false;
  const view = value as Partial<MarketplaceView>;
  if (
    view.kind === "catalog" ||
    view.kind === "auxiliaries" ||
    view.kind === "agent-current"
  ) {
    return true;
  }
  if (
    (view.kind === "agent" ||
      view.kind === "overseer-profile" ||
      view.kind === "scaffold-profile") &&
    typeof (view as { profileId?: unknown }).profileId === "string"
  ) {
    return true;
  }
  if (
    view.kind === "agent-draft" &&
    typeof (view as { draftKey?: unknown }).draftKey === "string" &&
    typeof (view as { draft?: unknown }).draft === "object" &&
    (view as { draft?: unknown }).draft !== null
  ) {
    return true;
  }
  if (
    view.kind === "scaffold-config" &&
    typeof (view as { profileId?: unknown }).profileId === "string" &&
    typeof (view as { scaffoldId?: unknown }).scaffoldId === "string"
  ) {
    return true;
  }
  return false;
}
