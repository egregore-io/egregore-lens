import { useCallback, useEffect, useMemo, useRef } from "react";
import { useStore } from "zustand";
import type { OpenPaneContributionOptions } from "@/stores/workbench/windows";
import type { AppPaneContributionId } from "@/ui/workbench/protocol";
import {
  canGoBack as navCanGoBack,
  canGoForward as navCanGoForward,
  createNavigationStore,
  type NavigationEffects,
} from "@/stores/workbench/navigation/navigationStore";
import { createNavigationEffects } from "@/stores/workbench/navigation/navigationEffects";
import { setPendingMarketplaceRestore } from "@/stores/workbench/navigation/marketplaceRestore";
import type { ViewRef } from "@/stores/workbench/navigation/viewRef";
import {
  requestWorkbenchViewActivation,
  requestWorkbenchViewDeactivation,
} from "@/ui/workbench/routing/viewActivation";
import {
  useNavigationRecording,
  type MarketplaceNavigationState,
} from "./useNavigationRecording";

type AppPage = AppPaneContributionId;

export type HeaderNavExtensionSurface = {
  extensionId: string;
  extensionSurfaceId: string;
  params: Record<string, unknown>;
  title?: string;
};

type HeaderNavigationOptions = {
  activePage: AppPage | null;
  closePane: () => boolean;
  closeSideAndDockInstantly: () => void;
  loadSession: (sessionId: string) => Promise<void>;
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

// Re-export so callers that reference the type by name keep compiling.
export type { MarketplaceNavigationState };

export function useHeaderNavigation({
  activePage,
  closePane,
  closeSideAndDockInstantly,
  focusMainChat,
  loadSession,
  mainSurfaceKind,
  openExtensionSurface,
  openPane,
  sessionId,
}: HeaderNavigationOptions) {
  const restoringViewRef = useRef<ViewRef | null>(null);

  const navStoreRef = useRef<ReturnType<typeof createNavigationStore> | null>(null);
  if (navStoreRef.current === null) navStoreRef.current = createNavigationStore();
  const navStore = navStoreRef.current;
  // Use two separate subscriptions so each returns a primitive — useStore's
  // underlying useSyncExternalStore requires a referentially-stable snapshot.
  // Returning an object literal would create a new reference every call and
  // trigger React's "infinite loop" guard.
  const canGoBack = useStore(navStore, navCanGoBack);
  const canGoForward = useStore(navStore, navCanGoForward);
  const globalNav = { canGoBack, canGoForward };

  const navEffects = useMemo<NavigationEffects>(
    () =>
      createNavigationEffects({
        activateView: (viewDefId, params) =>
          requestWorkbenchViewActivation(viewDefId, { params }),
        deactivateView: (viewDefId) => requestWorkbenchViewDeactivation(viewDefId),
        focusMainChat,
        loadSession,
        openExtensionSurface: (entry) => openExtensionSurface(entry),
        openAppPage: (page) => {
          openPane(page, { closable: true });
        },
        closePane: () => {
          closePane();
        },
        setRestoringView: (ref) => {
          restoringViewRef.current = ref;
        },
        restoreMarketplace: (page, subView) => {
          // Park the request synchronously so a not-yet-mounted marketplace page
          // drains it on mount; ALSO dispatch the event for the already-mounted
          // case (Back/Forward within an open marketplace). The page de-dupes.
          setPendingMarketplaceRestore({ tab: page, view: subView });
          window.requestAnimationFrame(() => {
            window.dispatchEvent(
              new CustomEvent("lens:marketplace-restore", {
                detail: { tab: page, view: subView },
              }),
            );
          });
        },
      }),
    [closePane, focusMainChat, loadSession, openExtensionSurface, openPane],
  );

  useEffect(() => {
    if (!activePage) return;
    closeSideAndDockInstantly();
  }, [activePage, closeSideAndDockInstantly]);

  const { marketplaceNav } = useNavigationRecording({
    navStore,
    activePage,
    activeSessionId: sessionId,
    mainSurfaceKind,
    restoringViewRef,
  });

  const navigateGlobalHistory = useCallback(
    (delta: -1 | 1) => navStore.getState().actions.navigate(delta, navEffects),
    [navStore, navEffects],
  );

  const openView = useCallback(
    (ref: ViewRef) => navStore.getState().actions.openView(ref, navEffects),
    [navStore, navEffects],
  );

  return {
    globalNav,
    marketplaceNav,
    navigateGlobalHistory,
    openView,
  };
}
