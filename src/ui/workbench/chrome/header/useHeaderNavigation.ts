import { useCallback, useEffect, useRef, useState } from "react";
import type { OpenPaneContributionOptions } from "@/stores/workbench/windows";
import type { AppPaneContributionId } from "@/ui/workbench/protocol";

type AppPage = AppPaneContributionId;

type HeaderNavEntry =
  | { kind: "session"; sessionId: string }
  | { kind: "app"; page: AppPage }
  | { kind: "marketplace"; page: AppPage; view: unknown }
  | {
      kind: "extension-surface";
      extensionId: string;
      extensionSurfaceId: string;
      params: Record<string, unknown>;
      title: string;
    };

export type HeaderNavExtensionSurface = {
  extensionId: string;
  extensionSurfaceId: string;
  params: Record<string, unknown>;
  title: string;
};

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
  // The active MAIN surface, so history can track extension surfaces (the
  // Projects dashboard scopes, expanded wiki, coding) and so session entries
  // only record while a chat actually owns main.
  mainExtensionSurface: HeaderNavExtensionSurface | null;
  mainSurfaceKind: string | null;
  // Bring the main-region chat surface forward (history may land on a session
  // entry while an extension surface owns main).
  focusMainChat: () => void;
  openExtensionSurface: (entry: HeaderNavExtensionSurface) => void;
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
  focusMainChat,
  loadSession,
  mainExtensionSurface,
  mainSurfaceKind,
  openExtensionSurface,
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
    // Session switches made while a non-chat surface owns main (concierge
    // overlay over the dashboard, fleet windows) are not navigation.
    if (mainSurfaceKind && mainSurfaceKind !== "chat") return;
    const restoringSessionId = restoringSessionIdRef.current;
    if (restoringSessionId && restoringSessionId !== sessionId) return;
    restoringSessionIdRef.current = null;
    recordGlobalNavEntry({ kind: "session", sessionId });
  }, [activePage, mainSurfaceKind, recordGlobalNavEntry, sessionId]);

  const mainExtensionSurfaceKey = mainExtensionSurface
    ? `${mainExtensionSurface.extensionId}:${mainExtensionSurface.extensionSurfaceId}:${JSON.stringify(mainExtensionSurface.params)}`
    : null;
  useEffect(() => {
    if (!mainExtensionSurface || !mainExtensionSurfaceKey) return;
    recordGlobalNavEntry({
      kind: "extension-surface",
      extensionId: mainExtensionSurface.extensionId,
      extensionSurfaceId: mainExtensionSurface.extensionSurfaceId,
      params: mainExtensionSurface.params,
      title: mainExtensionSurface.title,
    });
    // mainExtensionSurfaceKey captures everything navigation-relevant.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mainExtensionSurfaceKey, recordGlobalNavEntry]);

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
        focusMainChat();
        void loadSession(target.sessionId).catch(() => {
          restoringSessionIdRef.current = null;
          history.index -= delta;
          history.applying = false;
          publishGlobalNavState();
        });
        return;
      }
      if (target.kind === "extension-surface") {
        closePane();
        openExtensionSurface(target);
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
    [
      closePane,
      focusMainChat,
      loadSession,
      openExtensionSurface,
      openPane,
      publishGlobalNavState,
    ],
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
  if (left.kind === "extension-surface") {
    return (
      right.kind === "extension-surface" &&
      left.extensionId === right.extensionId &&
      left.extensionSurfaceId === right.extensionSurfaceId &&
      JSON.stringify(left.params) === JSON.stringify(right.params)
    );
  }
  return (
    right.kind === "marketplace" &&
    left.page === right.page &&
    JSON.stringify(left.view) === JSON.stringify(right.view)
  );
}
