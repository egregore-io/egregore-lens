import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from "react";

export type AppPage = "scaffolds" | "profiles";

interface AppPageContextValue {
  activePage: AppPage | null;
  openPage: (page: AppPage) => void;
  closePage: () => void;
}

const AppPageContext = createContext<AppPageContextValue | null>(null);

export function AppPageProvider({ children }: { children: ReactNode }) {
  const [activePage, setActivePage] = useState<AppPage | null>(null);
  const openPage = useCallback((page: AppPage) => setActivePage(page), []);
  const closePage = useCallback(() => setActivePage(null), []);

  const value = useMemo(
    () => ({ activePage, openPage, closePage }),
    [activePage, closePage, openPage],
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
