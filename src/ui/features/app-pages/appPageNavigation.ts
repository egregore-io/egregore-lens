import { useCallback } from "react";
import { usePaneNavigation } from "@/stores/workbench/windows";
import {
  APP_PANE_CONTRIBUTION_IDS,
  isAppPaneContributionId,
  type AppPaneContributionId,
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
    closeActivePaneIfContributionId,
    openContributionPane,
  } = usePaneNavigation();
  const activePage = isAppPaneContributionId(activePaneContributionId)
    ? activePaneContributionId
    : null;
  const activeIntent = activePane ? appPageIntentFromPane(activePane) : null;

  const openPage = useCallback(
    (page: AppPage, intent: AppPageIntent | null = null) => {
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
    closeActivePaneIfContributionId(APP_PANE_CONTRIBUTION_IDS, "chat");
  }, [closeActivePaneIfContributionId]);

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
