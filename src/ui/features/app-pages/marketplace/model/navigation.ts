import {
  useCallback,
  useEffect,
  useRef,
  type Dispatch,
  type SetStateAction,
} from "react";
import { consumePendingMarketplaceRestore } from "@/stores/workbench/navigation/marketplaceRestore";
import { useNavigation } from "@/stores/workbench/navigation/NavigationProvider";
import { toSubView } from "@/stores/workbench/navigation/marketplaceSubView";
import type { AppPageIntent } from "../../appPageNavigation";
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
  // Stable ref so the tab/view effect below can call record() without adding
  // the navigation context object itself to the effect's dependency array
  // (which would churn on every context identity change). Mirror the chatRef /
  // navigationRef pattern in ChatSurface.tsx.
  const navigation = useNavigation();
  const navigationRef = useRef(navigation);
  navigationRef.current = navigation;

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
    // Genuine new forward entry: push into the internal history and record
    // explicitly in the global nav stack (record-only — the marketplace already
    // realized its own view; calling navigation.to would loop via the realizer's
    // marketplace case → restoreMarketplace → applyRestore → re-trigger this
    // effect). The global observer also records the same ref via
    // lens:marketplace-nav-state; recordTx dedupes equal refs, so only one entry
    // is appended.
    history.entries = [...history.entries.slice(0, history.index + 1), entry];
    history.index = history.entries.length - 1;
    // Only "profiles" and "scaffolds" are valid MarketplaceRef["page"] values
    // (the ViewRef type constrains page to that union, mirrored at viewState.ts:84);
    // other CatalogTab values produce no recordable marketplace ViewRef.
    if (tab === "profiles" || tab === "scaffolds") {
      const subView = toSubView(view);
      if (subView !== null) {
        navigationRef.current.record({ kind: "marketplace", page: tab, subView });
      }
    }
    publishNavState();
  }, [publishNavState, tab, view]);

  const applyRestore = useCallback(
    (nextTab: CatalogTab, nextView: MarketplaceView) => {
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
    },
    [publishNavState, setQuery, setTab, setView],
  );

  // Fresh ref so the mount-only drain effect runs the latest applyRestore
  // without re-firing on every tab/view change.
  const applyRestoreRef = useRef(applyRestore);
  applyRestoreRef.current = applyRestore;

  // Set when the drain below applies a parked restore on mount, so the
  // initialization effect can skip its catalog reset for that first run (which
  // would otherwise clobber the restored sub-view back to initialTab/catalog).
  const restoredOnMountRef = useRef(false);

  // Drain a restore parked before this page's listener attached (a cold restore
  // whose rAF-dispatched event fired before mount). Runs exactly once on mount.
  useEffect(() => {
    const parked = consumePendingMarketplaceRestore();
    if (parked) {
      restoredOnMountRef.current = true;
      applyRestoreRef.current(parked.tab, parked.view);
    }
  }, []);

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
      applyRestore(nextTab, nextView);
      // Discard any duplicate parked request so a later page mount cannot replay it.
      consumePendingMarketplaceRestore();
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
  }, [applyRestore, publishNavState, setQuery, setTab, setView]);

  useEffect(() => {
    // A parked restore (cold Back/Forward) already set the authoritative tab/view
    // on mount via the drain effect above; don't reset it to initialTab/catalog
    // on this first run. Subsequent runs (real intent/tab changes) proceed.
    if (restoredOnMountRef.current) {
      restoredOnMountRef.current = false;
      return;
    }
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
    (view.kind === "agent" || view.kind === "scaffold-profile") &&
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
