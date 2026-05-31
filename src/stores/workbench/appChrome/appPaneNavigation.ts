import { useCallback, useMemo } from "react";
import {
  type AppPaneContributionId,
  createPaneInputForContribution,
  defaultPaneIdForContribution,
  findActiveWorkbenchPane,
  isAppPaneContributionId,
  paneContributionIdForPane,
  type WorkbenchPane,
} from "@/ui/workbench/protocol";
import { useWindowPort } from "@/stores/workbench/windows";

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
const CHAT_PANE_ID = defaultPaneIdForContribution("chat");

export function useAppPage(): AppPageNavigation {
  const windows = useWindowPort();
  const activePane = useMemo(
    () => findActiveWorkbenchPane(windows),
    [windows.activePaneId, windows.floatingPanes, windows.slots],
  );
  const activePage = appPageFromPane(activePane);
  const activeIntent = appPageIntentFromPane(activePane);

  const openPage = useCallback(
    (page: AppPage, intent: AppPageIntent | null = null) => {
      const input = createPaneInputForContribution(page);
      if (!input) return;
      windows.openPane({
        ...input,
        closable: true,
        focus: true,
        params: {
          ...input.params,
          [APP_PAGE_INTENT_PARAM]: intent,
        },
      });
    },
    [windows],
  );

  const closePage = useCallback(() => {
    if (activePage && activePane) {
      windows.closePane(activePane.id);
      return;
    }
    windows.focusPane(CHAT_PANE_ID);
  }, [activePage, activePane, windows]);

  return useMemo(
    () => ({ activePage, activeIntent, openPage, closePage }),
    [activeIntent, activePage, closePage, openPage],
  );
}

function isAppPage(value: unknown): value is AppPage {
  return isAppPaneContributionId(value);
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

function appPageFromPane(pane: WorkbenchPane | null): AppPage | null {
  if (!pane) return null;
  const contributionId = paneContributionIdForPane(pane);
  return isAppPage(contributionId) ? contributionId : null;
}

function appPageIntentFromPane(pane: WorkbenchPane | null): AppPageIntent | null {
  if (!pane) return null;
  const intent = pane.params?.[APP_PAGE_INTENT_PARAM];
  return isAppPageIntent(intent) ? intent : null;
}
