import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from "react";

export type AppPage =
  | "extensions"
  | "extension-surface"
  | "scaffolds"
  | "profiles"
  | "agents";
export type AppPageIntent =
  | { kind: "catalog" }
  | {
      kind: "extension-surface";
      extensionId: string;
      surfaceId: string;
      params?: Record<string, string>;
    }
  | { kind: "agent-profile"; profileId: string }
  | { kind: "auxiliaries" };

interface AppPageContextValue {
  activePage: AppPage | null;
  activeIntent: AppPageIntent | null;
  openPage: (page: AppPage, intent?: AppPageIntent | null) => void;
  closePage: () => void;
}

const AppPageContext = createContext<AppPageContextValue | null>(null);
const APP_PAGE_STORAGE_KEY = "lens:app-page";

export function AppPageProvider({ children }: { children: ReactNode }) {
  const initialRoute = readStoredAppPage();
  const [activePage, setActivePage] = useState<AppPage | null>(initialRoute.activePage);
  const [activeIntent, setActiveIntent] = useState<AppPageIntent | null>(initialRoute.activeIntent);
  const openPage = useCallback(
    (page: AppPage, intent: AppPageIntent | null = null) => {
      setActivePage(page);
      setActiveIntent(intent);
      writeStoredAppPage(page, intent);
    },
    [],
  );
  const closePage = useCallback(() => {
    setActivePage(null);
    setActiveIntent(null);
    clearStoredAppPage();
  }, []);

  const value = useMemo(
    () => ({ activePage, activeIntent, openPage, closePage }),
    [activeIntent, activePage, closePage, openPage],
  );

  return (
    <AppPageContext.Provider value={value}>{children}</AppPageContext.Provider>
  );
}

export function useAppPage() {
  const ctx = useContext(AppPageContext);
  if (!ctx) throw new Error("useAppPage must be used inside AppPageProvider");
  return ctx;
}

function readStoredAppPage(): {
  activePage: AppPage | null;
  activeIntent: AppPageIntent | null;
} {
  if (typeof window === "undefined") return { activePage: null, activeIntent: null };
  try {
    const raw = window.localStorage.getItem(APP_PAGE_STORAGE_KEY);
    if (!raw) return { activePage: null, activeIntent: null };
    const parsed = JSON.parse(raw) as {
      activePage?: unknown;
      activeIntent?: unknown;
    };
    if (!isAppPage(parsed.activePage)) {
      clearStoredAppPage();
      return { activePage: null, activeIntent: null };
    }
    return {
      activePage: parsed.activePage,
      activeIntent: isAppPageIntent(parsed.activeIntent) ? parsed.activeIntent : null,
    };
  } catch {
    clearStoredAppPage();
    return { activePage: null, activeIntent: null };
  }
}

function writeStoredAppPage(page: AppPage, intent: AppPageIntent | null) {
  if (typeof window === "undefined") return;
  window.localStorage.setItem(
    APP_PAGE_STORAGE_KEY,
    JSON.stringify({ activePage: page, activeIntent: intent }),
  );
}

function clearStoredAppPage() {
  if (typeof window === "undefined") return;
  window.localStorage.removeItem(APP_PAGE_STORAGE_KEY);
}

function isAppPage(value: unknown): value is AppPage {
  return (
    value === "extensions" ||
    value === "extension-surface" ||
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
  if (record.kind === "extension-surface") {
    return typeof record.extensionId === "string" && typeof record.surfaceId === "string";
  }
  return false;
}
