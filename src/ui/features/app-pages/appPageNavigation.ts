import { useCallback } from "react";
import { egregoreChatEnabled } from "@/lib/buildFeatures";
import { usePaneNavigation } from "@/stores/workbench/windows";
import { useLayoutPort } from "@/stores/workbench/layout";
import {
  isAppPaneContributionId,
  type AppPaneContributionId,
  type WorkbenchLayoutState,
} from "@/ui/workbench/protocol";

export type AppPage = AppPaneContributionId;
export type AppPageIntent =
  | { kind: "catalog" }
  | { kind: "agent-profile"; profileId: string }
  | { kind: "auxiliaries" };

type AppPageNavigation = {
  activePage: AppPage | null;
  activeIntent: AppPageIntent | null;
  openPage: (page: AppPage, intent?: AppPageIntent | null) => void;
  closePage: () => void;
};

const APP_PAGE_INTENT_PARAM = "appPageIntent";

export function useAppPageNavigation(): AppPageNavigation {
  const {
    activePane,
    activePaneContributionId,
    openContributionPane,
  } = usePaneNavigation();
  const layout = useLayoutPort();
  const activePage = isAppPaneContributionId(activePaneContributionId)
    ? activePaneContributionId
    : null;
  // Main app-pages route through `layout.replaceRegionSurface("main", …)` (no
  // WindowPort pane), so their intent lives in the MAIN PAGE surface params, not
  // `activePane`. Read that first; fall back to a window pane for any side page.
  const mainPageSurface = activeMainPageSurface(layout.state);
  const activeIntent =
    appPageIntentFromPane({ params: mainPageSurface?.params }) ??
    (activePane ? appPageIntentFromPane(activePane) : null);

  const openPage = useCallback(
    (page: AppPage, intent: AppPageIntent | null = null) => {
      if (!egregoreChatEnabled && page !== "extensions") return;
      openContributionPane(page, {
        closable: true,
        params: {
          [APP_PAGE_INTENT_PARAM]: intent,
        },
      });
    },
    [openContributionPane],
  );

  const closePage = useCallback(() => {
    // App pages live in the `main` layout region as `kind:"page"` surfaces —
    // NOT as window panes.  `closeActivePaneIfContributionId` operates on
    // window panes and is a no-op here.  Instead, close the layout surface
    // directly; `ensureMainInvariant` will restore main to a chat surface.
    const pageSurface = activeMainPageSurface(layout.state);
    if (pageSurface) {
      layout.closeSurface(pageSurface.id);
    }
  }, [layout]);

  return { activePage, activeIntent, openPage, closePage };
}

function isAppPageIntent(value: unknown): value is AppPageIntent {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  if (record.kind === "catalog" || record.kind === "auxiliaries") return true;
  if (record.kind === "agent-profile") {
    return typeof record.profileId === "string";
  }
  return false;
}

function appPageIntentFromPane(pane: {
  params?: Record<string, unknown>;
}): AppPageIntent | null {
  const intent = pane.params?.[APP_PAGE_INTENT_PARAM];
  return isAppPageIntent(intent) ? intent : null;
}

/** The active main-region surface, if it is a generic app "page" surface (the
 *  carrier for main app-pages opened via `replaceRegionSurface`). */
function activeMainPageSurface(
  layout: WorkbenchLayoutState,
): { id: string; params?: Record<string, unknown> } | null {
  const id = layout.regions.main?.activeSurfaceId;
  const surface = id ? layout.surfaces[id] : null;
  return surface && surface.kind === "page" ? surface : null;
}
