import {
  useCallback,
  useEffect,
  useRef,
  type Dispatch,
  type SetStateAction,
} from "react";
import type { AppPageIntent } from "@/stores/workbench/appChrome";
import type {
  CatalogTab,
  MarketplaceHistoryEntry,
  MarketplaceView,
} from "./types";

export function useMarketplaceNavigation({
  activeIntent,
  initialTab,
  setQuery,
  setTab,
  setView,
  tab,
  view,
}: {
  activeIntent: AppPageIntent | null;
  initialTab: CatalogTab;
  setQuery: Dispatch<SetStateAction<string>>;
  setTab: Dispatch<SetStateAction<CatalogTab>>;
  setView: Dispatch<SetStateAction<MarketplaceView>>;
  tab: CatalogTab;
  view: MarketplaceView;
}) {
  const navHistoryRef = useRef<{
    applying: boolean;
    entries: MarketplaceHistoryEntry[];
    index: number;
  }>({ applying: false, entries: [], index: -1 });

  const publishNavState = useCallback(() => {
    const history = navHistoryRef.current;
    window.dispatchEvent(
      new CustomEvent("lens:marketplace-nav-state", {
        detail: {
          activePage: history.entries[history.index]?.tab ?? tab,
          view: history.entries[history.index]?.view ?? view,
          canGoBack: history.index > 0,
          canGoForward:
            history.index >= 0 && history.index < history.entries.length - 1,
        },
      }),
    );
  }, [tab, view]);

  useEffect(() => {
    const entry: MarketplaceHistoryEntry = { tab, view };
    const history = navHistoryRef.current;
    if (history.applying) {
      history.applying = false;
      publishNavState();
      return;
    }
    const current = history.entries[history.index];
    if (current && marketplaceHistoryEntriesEqual(current, entry)) {
      publishNavState();
      return;
    }
    history.entries = [...history.entries.slice(0, history.index + 1), entry];
    history.index = history.entries.length - 1;
    publishNavState();
  }, [publishNavState, tab, view]);

  useEffect(() => {
    const restore = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const nextTab = event.detail?.tab;
      const nextView = event.detail?.view;
      if (
        (nextTab !== "profiles" && nextTab !== "scaffolds") ||
        !isMarketplaceView(nextView)
      ) {
        return;
      }
      const history = navHistoryRef.current;
      const entry = { tab: nextTab, view: nextView };
      const existingIndex = history.entries.findIndex((item) =>
        marketplaceHistoryEntriesEqual(item, entry),
      );
      if (existingIndex >= 0) {
        history.index = existingIndex;
      } else {
        history.entries = [...history.entries.slice(0, history.index + 1), entry];
        history.index = history.entries.length - 1;
      }
      history.applying = true;
      setTab(nextTab);
      setView(nextView);
      setQuery("");
      publishNavState();
    };
    const navigate = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const delta = event.detail?.delta === 1 ? 1 : -1;
      const history = navHistoryRef.current;
      const nextIndex = history.index + delta;
      const next = history.entries[nextIndex];
      if (!next) {
        publishNavState();
        return;
      }
      history.index = nextIndex;
      history.applying = true;
      setTab(next.tab);
      setView(next.view);
      setQuery("");
      publishNavState();
    };
    window.addEventListener("lens:marketplace-restore", restore);
    window.addEventListener("lens:marketplace-navigate", navigate);
    publishNavState();
    return () => {
      window.removeEventListener("lens:marketplace-restore", restore);
      window.removeEventListener("lens:marketplace-navigate", navigate);
    };
  }, [publishNavState, setQuery, setTab, setView]);

  useEffect(() => {
    setTab(initialTab);
    if (!activeIntent) setView({ kind: "catalog" });
    setQuery("");
  }, [activeIntent, initialTab, setQuery, setTab, setView]);

  useEffect(() => {
    if (!activeIntent) return;
    setQuery("");
    if (activeIntent.kind === "catalog") {
      setTab(initialTab);
      setView({ kind: "catalog" });
      return;
    }
    if (activeIntent.kind === "auxiliaries") {
      setTab("profiles");
      setView({ kind: "auxiliaries" });
      return;
    }
    if (activeIntent.kind === "agent-profile") {
      setTab("profiles");
      setView({ kind: "agent", profileId: activeIntent.profileId });
    }
  }, [activeIntent, initialTab, setQuery, setTab, setView]);
}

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
