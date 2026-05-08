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

interface SettingsContextValue {
  appearance: AppearanceSettings;
  experimental: ExperimentalSettings;
  updateAppearance: (patch: Partial<AppearanceSettings>) => void;
  updateExperimental: (patch: Partial<ExperimentalSettings>) => void;
  replaceAppearance: (settings: AppearanceSettings) => void;
  openSettings: () => void;
  closeSettings: () => void;
  settingsOpen: boolean;
}

const SettingsContext = createContext<SettingsContextValue | null>(null);

export function SettingsProvider({ children }: { children: ReactNode }) {
  const [settingsOpen, setSettingsOpen] = useState(false);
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

  // The app workspace remounts when leaving settings. Reapply after that
  // mode flip so newly-mounted shell surfaces pick up the current theme.
  useEffect(() => {
    applyAppearanceSettings(appearance);
  }, [appearance, settingsOpen]);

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
    setSettingsOpen(false);
    applyAppearanceSettings(appearance);
    window.requestAnimationFrame(() => {
      applyAppearanceSettings(appearance);
    });
  }, [appearance]);

  const value = useMemo(
    () => ({
      appearance,
      experimental,
      updateAppearance,
      updateExperimental,
      replaceAppearance,
      openSettings: () => setSettingsOpen(true),
      closeSettings,
      settingsOpen,
    }),
    [
      appearance,
      closeSettings,
      experimental,
      replaceAppearance,
      settingsOpen,
      updateAppearance,
      updateExperimental,
    ],
  );

  return (
    <SettingsContext.Provider value={value}>
      {children}
    </SettingsContext.Provider>
  );
}

export function useSettings() {
  const ctx = useContext(SettingsContext);
  if (!ctx) {
    throw new Error("useSettings must be used inside SettingsProvider");
  }
  return ctx;
}
