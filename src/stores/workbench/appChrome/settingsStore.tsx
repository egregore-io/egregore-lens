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
} from "@/lib/experimental";
import {
  createPaneInputForContribution,
  defaultPaneIdForContribution,
  paneContributionIdForPane,
} from "@/ui/workbench/protocol";
import { useWindowPort } from "@/stores/workbench/windows";

interface SettingsStoreValue {
  appearance: AppearanceSettings;
  experimental: ExperimentalSettings;
  updateAppearance: (patch: Partial<AppearanceSettings>) => void;
  updateExperimental: (patch: Partial<ExperimentalSettings>) => void;
  replaceAppearance: (settings: AppearanceSettings) => void;
  openSettings: () => void;
  closeSettings: () => void;
}

const SettingsStoreContext = createContext<SettingsStoreValue | null>(null);
const CHAT_PANE_ID = defaultPaneIdForContribution("chat");
const SETTINGS_PANE_ID = defaultPaneIdForContribution("settings");

export function SettingsProvider({ children }: { children: ReactNode }) {
  const windows = useWindowPort();
  const [appearance, setAppearance] = useState<AppearanceSettings>(() =>
    readAppearanceSettings(),
  );
  const [experimental, setExperimental] = useState<ExperimentalSettings>(() =>
    readExperimentalSettings(),
  );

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
    const settingsPane = [
      ...Object.values(windows.slots).flat(),
      ...windows.floatingPanes,
    ].find(
      (pane) =>
        paneContributionIdForPane(pane) === "settings" ||
        pane.id === SETTINGS_PANE_ID,
    );
    if (settingsPane) {
      windows.closePane(settingsPane.id);
      return;
    }
    windows.focusPane(CHAT_PANE_ID);
  }, [appearance, windows]);

  const openSettings = useCallback(() => {
    const input = createPaneInputForContribution("settings");
    if (!input) return;
    windows.openPane({
      ...input,
      closable: true,
      focus: true,
    });
  }, [windows]);

  const value = useMemo(
    () => ({
      appearance,
      experimental,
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
