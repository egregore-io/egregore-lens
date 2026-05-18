import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from "react";

export type AppPage = "extensions" | "scaffolds" | "profiles" | "agents";
export type AppPageIntent =
  | { kind: "catalog" }
  | { kind: "agent-profile"; profileId: string }
  | { kind: "auxiliaries" };

interface AppPageContextValue {
  activePage: AppPage | null;
  activeIntent: AppPageIntent | null;
  openPage: (page: AppPage, intent?: AppPageIntent | null) => void;
  closePage: () => void;
}

const AppPageContext = createContext<AppPageContextValue | null>(null);

export function AppPageProvider({ children }: { children: ReactNode }) {
  const [activePage, setActivePage] = useState<AppPage | null>(null);
  const [activeIntent, setActiveIntent] = useState<AppPageIntent | null>(null);
  const openPage = useCallback(
    (page: AppPage, intent: AppPageIntent | null = null) => {
      setActivePage(page);
      setActiveIntent(intent);
    },
    [],
  );
  const closePage = useCallback(() => {
    setActivePage(null);
    setActiveIntent(null);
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
