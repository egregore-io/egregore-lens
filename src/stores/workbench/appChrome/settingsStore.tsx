import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  applyAppearanceSettings,
  readAppearanceSettings,
  writeAppearanceSettings,
  type AppearanceSettings,
} from "@/lib/appearance";
import {
  readExperimentalSettings,
  writeExperimentalSettings,
  type ExperimentalSettings,
} from "./experimentalSettings";
import {
  createPaneInputForContribution,
  defaultPaneIdForContribution,
  findWorkbenchPane,
  findWorkbenchPaneByContributionId,
} from "@/ui/workbench/protocol";
import { useWindowPort } from "@/stores/workbench/windows";
import { requestWorkbenchViewActivation } from "@/ui/workbench/routing";

type SettingsSection = "appearance" | "archived" | "context" | "experimental";

interface SettingsStoreValue {
  appearance: AppearanceSettings;
  experimental: ExperimentalSettings;
  section: SettingsSection;
  updateAppearance: (patch: Partial<AppearanceSettings>) => void;
  updateExperimental: (patch: Partial<ExperimentalSettings>) => void;
  replaceAppearance: (settings: AppearanceSettings) => void;
  setSection: (section: SettingsSection) => void;
  openSettings: () => void;
  closeSettings: () => void;
}

const SettingsStoreContext = createContext<SettingsStoreValue | null>(null);
const SETTINGS_PANE_ID = defaultPaneIdForContribution("settings");
const SETTINGS_RAIL_PANE_ID = defaultPaneIdForContribution("settings_nav");

export function SettingsProvider({ children }: { children: ReactNode }) {
  const windows = useWindowPort();
  const [appearance, setAppearance] = useState<AppearanceSettings>(() =>
    readAppearanceSettings(),
  );
  const [experimental, setExperimental] = useState<ExperimentalSettings>(() =>
    readExperimentalSettings(),
  );
  const [section, setSection] = useState<SettingsSection>("appearance");

  useEffect(() => {
    applyAppearanceSettings(appearance);
    writeAppearanceSettings(appearance);
  }, [appearance]);

  useEffect(() => {
    writeExperimentalSettings(experimental);
  }, [experimental]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const query = window.matchMedia?.("(prefers-color-scheme: light)");
    if (!query) return;
    const onChange = () => {
      setAppearance((current) => ({ ...current }));
    };
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, []);

  const updateAppearance = useCallback((patch: Partial<AppearanceSettings>) => {
    setAppearance((prev) => ({ ...prev, ...patch }));
  }, []);

  const updateExperimental = useCallback(
    (patch: Partial<ExperimentalSettings>) => {
      setExperimental((prev) => ({ ...prev, ...patch }));
    },
    [],
  );

  const replaceAppearance = useCallback((settings: AppearanceSettings) => {
    setAppearance(settings);
  }, []);

  const closeSettings = useCallback(() => {
    applyAppearanceSettings(appearance);
    window.requestAnimationFrame(() => {
      applyAppearanceSettings(appearance);
    });
    const settingsPane =
      findWorkbenchPaneByContributionId(windows, "settings") ??
      findWorkbenchPane(windows, (pane) => pane.id === SETTINGS_PANE_ID);
    const settingsRailPane =
      findWorkbenchPaneByContributionId(windows, "settings_nav") ??
      findWorkbenchPane(windows, (pane) => pane.id === SETTINGS_RAIL_PANE_ID);
    const paneIdsToClose = [settingsPane?.id, settingsRailPane?.id].filter(
      (paneId) => typeof paneId === "string",
    );
    const chatInput = createPaneInputForContribution("chat");
    if (chatInput) {
      windows.openPanes([{ ...chatInput, focus: true }], paneIdsToClose);
      return;
    }
    windows.closePanes(paneIdsToClose);
  }, [appearance, windows]);

  const openSettings = useCallback(() => {
    requestWorkbenchViewActivation("settings");
  }, []);

  const value = useMemo(
    () => ({
      appearance,
      section,
      experimental,
      setSection,
      updateAppearance,
      updateExperimental,
      replaceAppearance,
      openSettings,
      closeSettings,
    }),
    [
      appearance,
      closeSettings,
      experimental,
      openSettings,
      replaceAppearance,
      section,
      updateAppearance,
      updateExperimental,
    ],
  );

  return (
    <SettingsStoreContext.Provider value={value}>
      {children}
    </SettingsStoreContext.Provider>
  );
}

export function useSettings() {
  const ctx = useContext(SettingsStoreContext);
  if (!ctx) {
    throw new Error("useSettings must be used inside SettingsProvider");
  }
  return ctx;
}
