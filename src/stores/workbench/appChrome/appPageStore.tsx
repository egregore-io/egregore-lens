import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  type ReactNode,
} from "react";
import { defaultChromeForSlot, type WorkbenchPane } from "@/ui/workbench/protocol";
import { useWindowPort } from "@/stores/workbench/windows";

export type AppPage =
  | "extensions"
  | "scaffolds"
  | "profiles"
  | "agents";
export type AppPageIntent =
  | { kind: "catalog" }
  | { kind: "agent-profile"; profileId: string }
  | { kind: "auxiliaries" };

interface AppPageStoreValue {
  activePage: AppPage | null;
  activeIntent: AppPageIntent | null;
  openPage: (page: AppPage, intent?: AppPageIntent | null) => void;
  closePage: () => void;
}

const AppPageStoreContext = createContext<AppPageStoreValue | null>(null);
const APP_PAGE_INTENT_PARAM = "appPageIntent";
const APP_PAGE_SLOT = "main";

export function AppPageProvider({ children }: { children: ReactNode }) {
  const windows = useWindowPort();
  const activePane = useMemo(
    () =>
      [
        ...Object.values(windows.slots).flat(),
        ...windows.floatingPanes,
      ].find((pane) => pane.id === windows.activePaneId) ?? null,
    [windows.activePaneId, windows.floatingPanes, windows.slots],
  );
  const activePage = appPageFromPane(activePane);
  const activeIntent = appPageIntentFromPane(activePane);

  const openPage = useCallback(
    (page: AppPage, intent: AppPageIntent | null = null) => {
      windows.openPane({
        chrome: defaultChromeForSlot(APP_PAGE_SLOT),
        closable: true,
        componentId: page,
        focus: true,
        id: appPagePaneId(page),
        kind: "app-page",
        params: {
          [APP_PAGE_INTENT_PARAM]: intent,
        },
        slot: APP_PAGE_SLOT,
        title: appPageTitle(page),
      });
    },
    [windows],
  );

  const closePage = useCallback(() => {
    if (activePage && activePane) {
      windows.closePane(activePane.id);
      return;
    }
    windows.focusPane("pane-chat");
  }, [activePage, activePane, windows]);

  useEffect(() => {
    const activePaneIsMissing =
      windows.activePaneId != null &&
      !Object.values(windows.slots)
        .flat()
        .some((pane) => pane.id === windows.activePaneId) &&
      !windows.floatingPanes.some((pane) => pane.id === windows.activePaneId);
    if (activePaneIsMissing) {
      windows.focusPane("pane-chat");
    }
  }, [windows]);

  const value = useMemo(
    () => ({ activePage, activeIntent, openPage, closePage }),
    [activeIntent, activePage, closePage, openPage],
  );

  return (
    <AppPageStoreContext.Provider value={value}>
      {children}
    </AppPageStoreContext.Provider>
  );
}

export function useAppPage() {
  const ctx = useContext(AppPageStoreContext);
  if (!ctx) throw new Error("useAppPage must be used inside AppPageProvider");
  return ctx;
}

function isAppPage(value: unknown): value is AppPage {
  return (
    value === "extensions" ||
    value === "scaffolds" ||
    value === "profiles" ||
    value === "agents"
  );
}

function isAppPageIntent(value: unknown): value is AppPageIntent {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  if (record.kind === "catalog" || record.kind === "auxiliaries") return true;
  if (record.kind === "agent-profile") return typeof record.profileId === "string";
  return false;
}

function appPageFromPane(pane: WorkbenchPane | null): AppPage | null {
  if (!pane || pane.kind !== "app-page") return null;
  return isAppPage(pane.componentId) ? pane.componentId : null;
}

function appPageIntentFromPane(pane: WorkbenchPane | null): AppPageIntent | null {
  if (!pane) return null;
  const intent = pane.params?.[APP_PAGE_INTENT_PARAM];
  return isAppPageIntent(intent) ? intent : null;
}

function appPagePaneId(page: AppPage): string {
  return `pane-app-${page}`;
}

function appPageTitle(page: AppPage): string {
  switch (page) {
    case "agents":
      return "Agents";
    case "extensions":
      return "Extensions";
    case "profiles":
      return "Profiles";
    case "scaffolds":
      return "Scaffolds";
  }
}
