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
  type AppearanceSettings,
} from "@/lib/appearance";
import { readThemingRecord, writeThemingAppearance } from "@/lib/themingStore";
import {
  readExperimentalSettings,
  writeExperimentalSettings,
  type ExperimentalSettings,
} from "./experimentalSettings";
import { uiDebug } from "@/lib/uiLog";
import { useApplyPersistedTheme } from "./themeLoader";
import { requestWorkbenchViewDeactivation } from "@/ui/workbench/routing";
import type { PluginAccessReviewPair } from "@/plugin/interop";

type SettingsSection = string;

interface SettingsStoreValue {
  appearance: AppearanceSettings;
  experimental: ExperimentalSettings;
  section: SettingsSection;
  pluginAccessReview: PluginAccessReviewPair | null;
  openPluginAccessReview: (pair: PluginAccessReviewPair) => void;
  clearPluginAccessReview: () => void;
  updateAppearance: (patch: Partial<AppearanceSettings>) => void;
  updateExperimental: (patch: Partial<ExperimentalSettings>) => void;
  replaceAppearance: (settings: AppearanceSettings) => void;
  setSection: (section: SettingsSection) => void;
  closeSettings: () => void;
}

const SettingsStoreContext = createContext<SettingsStoreValue | null>(null);

export function SettingsProvider({ children }: { children: ReactNode }) {
  useApplyPersistedTheme();
  const [appearance, setAppearance] = useState<AppearanceSettings>(
    () => readThemingRecord().appearance,
  );
  const [experimental, setExperimental] = useState<ExperimentalSettings>(() =>
    readExperimentalSettings(),
  );
  const [section, updateSection] = useState<SettingsSection>("appearance");
  const [pluginAccessReview, setPluginAccessReview] = useState<PluginAccessReviewPair | null>(null);
  const clearPluginAccessReview = useCallback(() => setPluginAccessReview(null), []);
  const setSection = useCallback((next: SettingsSection) => {
    setPluginAccessReview(null);
    updateSection(next);
  }, []);
  const openPluginAccessReview = useCallback((pair: PluginAccessReviewPair) => {
    // Fresh request identity reopens the same pair after Back in a mounted page.
    setPluginAccessReview({ ...pair });
    updateSection("plugins");
  }, []);

  useEffect(() => {
    applyAppearanceSettings(appearance);
    writeThemingAppearance(appearance);
  }, [appearance]);

  useEffect(() => {
    writeExperimentalSettings(experimental);
  }, [experimental]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const query = window.matchMedia?.("(prefers-color-scheme: light)");
    if (!query) return;
    const onChange = () => {
      uiDebug(
        "appearance",
        `system color scheme changed (prefers light=${query.matches}) — reapplying`,
      );
      setAppearance((current) => ({ ...current }));
    };
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, []);

  const updateAppearance = useCallback((patch: Partial<AppearanceSettings>) => {
    uiDebug("appearance", `update: ${Object.keys(patch).join(", ")}`, patch);
    setAppearance((prev) => ({ ...prev, ...patch }));
  }, []);

  const updateExperimental = useCallback(
    (patch: Partial<ExperimentalSettings>) => {
      setExperimental((prev) => ({ ...prev, ...patch }));
    },
    [],
  );

  const replaceAppearance = useCallback((settings: AppearanceSettings) => {
    uiDebug("appearance", "replace (import/reset)", settings);
    setAppearance(settings);
  }, []);

  const closeSettings = useCallback(() => {
    setPluginAccessReview(null);
    requestWorkbenchViewDeactivation("settings");
    applyAppearanceSettings(appearance);
    window.requestAnimationFrame(() => {
      applyAppearanceSettings(appearance);
    });
  }, [appearance]);

  const value = useMemo(
    () => ({
      appearance,
      section,
      pluginAccessReview,
      openPluginAccessReview,
      clearPluginAccessReview,
      experimental,
      setSection,
      updateAppearance,
      updateExperimental,
      replaceAppearance,
      closeSettings,
    }),
    [
      appearance,
      closeSettings,
      experimental,
      replaceAppearance,
      section,
      pluginAccessReview,
      openPluginAccessReview,
      clearPluginAccessReview,
      setSection,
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

// For components that may render outside the provider (the editor in tests
// or standalone surfaces): null when there is no provider.
export function useOptionalSettings() {
  return useContext(SettingsStoreContext);
}

export function useSettings() {
  const ctx = useContext(SettingsStoreContext);
  if (!ctx) {
    throw new Error("useSettings must be used inside SettingsProvider");
  }
  return ctx;
}
