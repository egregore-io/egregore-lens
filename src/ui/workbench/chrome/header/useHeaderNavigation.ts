import { useCallback, useEffect, useRef, useState } from "react";
import type { OpenPaneContributionOptions } from "@/stores/workbench/windows";
import type { AppPaneContributionId } from "@/ui/workbench/protocol";

type AppPage = AppPaneContributionId;

type HeaderNavEntry =
  | { kind: "session"; sessionId: string }
  | { kind: "app"; page: AppPage }
  | { kind: "marketplace"; page: AppPage; view: unknown };

type HeaderNavigationState = {
  canGoBack: boolean;
  canGoForward: boolean;
};

type MarketplaceNavigationState = {
  activePage: AppPage | null;
  canGoBack: boolean;
  canGoForward: boolean;
};

type HeaderNavigationOptions = {
  activePage: AppPage | null;
  closePane: () => boolean;
  closeSideAndDockInstantly: () => void;
  loadSession: (sessionId: string) => Promise<void>;
  openPane: (
    page: AppPage,
    options?: OpenPaneContributionOptions,
  ) => string | null;
  sessionId: string | null;
};

export function useHeaderNavigation({
  activePage,
  closePane,
  closeSideAndDockInstantly,
  loadSession,
  openPane,
  sessionId,
}: HeaderNavigationOptions) {
  const [marketplaceNav, setMarketplaceNav] =
    useState<MarketplaceNavigationState>({
      activePage: null,
      canGoBack: false,
      canGoForward: false,
    });
  const [globalNav, setGlobalNav] = useState<HeaderNavigationState>({
    canGoBack: false,
    canGoForward: false,
  });
  const globalNavRef = useRef<{
    applying: boolean;
    entries: HeaderNavEntry[];
    index: number;
  }>({ applying: false, entries: [], index: -1 });
  const restoringSessionIdRef = useRef<string | null>(null);

  const publishGlobalNavState = useCallback(() => {
    const history = globalNavRef.current;
    setGlobalNav({
      canGoBack: history.index > 0,
      canGoForward:
        history.index >= 0 && history.index < history.entries.length - 1,
    });
  }, []);

  const recordGlobalNavEntry = useCallback(
    (entry: HeaderNavEntry) => {
      const history = globalNavRef.current;
      if (history.applying) {
        history.applying = false;
        publishGlobalNavState();
        return;
      }
      const current = history.entries[history.index];
      if (current && headerNavEntriesEqual(current, entry)) {
        publishGlobalNavState();
        return;
      }
      history.entries = [...history.entries.slice(0, history.index + 1), entry];
      history.index = history.entries.length - 1;
      publishGlobalNavState();
    },
    [publishGlobalNavState],
  );

  useEffect(() => {
    if (!activePage) return;
    closeSideAndDockInstantly();
  }, [activePage, closeSideAndDockInstantly]);

  useEffect(() => {
    if (activePage || !sessionId) return;
    const restoringSessionId = restoringSessionIdRef.current;
    if (restoringSessionId && restoringSessionId !== sessionId) return;
    restoringSessionIdRef.current = null;
    recordGlobalNavEntry({ kind: "session", sessionId });
  }, [activePage, recordGlobalNavEntry, sessionId]);

  useEffect(() => {
    if (!activePage) {
      setMarketplaceNav({
        activePage: null,
        canGoBack: false,
        canGoForward: false,
      });
      return;
    }
    if (activePage !== "profiles" && activePage !== "scaffolds") {
      recordGlobalNavEntry({ kind: "app", page: activePage });
    }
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
      if (activeMarketplacePage) {
        recordGlobalNavEntry({
          kind: "marketplace",
          page: activeMarketplacePage,
          view: event.detail?.view ?? { kind: "catalog" },
        });
      }
    };
    window.addEventListener("lens:marketplace-nav-state", updateNavState);
    return () => {
      window.removeEventListener("lens:marketplace-nav-state", updateNavState);
    };
  }, [activePage, recordGlobalNavEntry]);

  const navigateGlobalHistory = useCallback(
    (delta: -1 | 1) => {
      const history = globalNavRef.current;
      const nextIndex = history.index + delta;
      const target = history.entries[nextIndex];
      if (!target) {
        publishGlobalNavState();
        return;
      }
      history.index = nextIndex;
      history.applying = true;
      publishGlobalNavState();
      if (target.kind === "session") {
        restoringSessionIdRef.current = target.sessionId;
        closePane();
        void loadSession(target.sessionId).catch(() => {
          restoringSessionIdRef.current = null;
          history.index -= delta;
          history.applying = false;
          publishGlobalNavState();
        });
        return;
      }
      openPane(target.page, { closable: true });
      if (target.kind === "app") return;
      window.requestAnimationFrame(() => {
        window.dispatchEvent(
          new CustomEvent("lens:marketplace-restore", {
            detail: { tab: target.page, view: target.view },
          }),
        );
      });
    },
    [closePane, loadSession, openPane, publishGlobalNavState],
  );

  return {
    globalNav,
    marketplaceNav,
    navigateGlobalHistory,
  };
}

function headerNavEntriesEqual(
  left: HeaderNavEntry,
  right: HeaderNavEntry,
): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === "session") {
    return right.kind === "session" && left.sessionId === right.sessionId;
  }
  if (left.kind === "app") {
    return right.kind === "app" && left.page === right.page;
  }
  return (
    right.kind === "marketplace" &&
    left.page === right.page &&
    JSON.stringify(left.view) === JSON.stringify(right.view)
  );
}
