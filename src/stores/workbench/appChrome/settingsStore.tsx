import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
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
import { useApplyPersistedTheme } from "./themeLoader";
import {
  createPaneInputForContribution,
  defaultPaneIdForContribution,
  findWorkbenchPane,
  findWorkbenchPaneByContributionId,
  paneContributionIdForPane,
  type WorkbenchLayoutState,
} from "@/ui/workbench/protocol";
import { useWindowPort } from "@/stores/workbench/windows";
import { useLayoutPort } from "@/stores/workbench/layout";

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
  useApplyPersistedTheme();
  const windows = useWindowPort();
  const layout = useLayoutPort();
  const [appearance, setAppearance] = useState<AppearanceSettings>(() =>
    readAppearanceSettings(),
  );
  const [experimental, setExperimental] = useState<ExperimentalSettings>(() =>
    readExperimentalSettings(),
  );
  const [section, setSection] = useState<SettingsSection>("appearance");
  // Workspace captured when settings opens, so closing returns the user
  // exactly where they were (same main surface, rail panes, right region)
  // instead of rebuilding a default projects+new-chat workspace.
  const preSettingsLayoutRef = useRef<WorkbenchLayoutState | null>(null);
  const preSettingsLeftPanesRef = useRef<string[] | null>(null);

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
    const savedLayout = preSettingsLayoutRef.current;
    const savedLeftPanes = preSettingsLeftPanesRef.current;
    preSettingsLayoutRef.current = null;
    preSettingsLeftPanesRef.current = null;
    const restoredPaneInputs = (savedLeftPanes ?? [])
      .map((contributionId) => createPaneInputForContribution(contributionId))
      .filter((input): input is NonNullable<typeof input> => input !== null)
      .map((input) => ({ ...input, focus: false, slot: "left" as const }));
    if (restoredPaneInputs.length > 0) {
      windows.openPanes(restoredPaneInputs, paneIdsToClose);
    } else {
      const projectsInput = createPaneInputForContribution("projects");
      if (projectsInput) {
        windows.openPanes(
          [{ ...projectsInput, focus: false, slot: "left" }],
          paneIdsToClose,
        );
      } else {
        windows.closePanes(paneIdsToClose);
      }
    }
    if (savedLayout) {
      layout.restoreLayout(savedLayout);
    } else {
      // No snapshot (settings restored from persisted boot state) — fall
      // back to a fresh chat rather than leaving the settings surface up.
      layout.replaceRegionSurface("main", {
        kind: "chat",
        title: "New conversation",
      });
    }
  }, [appearance, layout, windows]);

  const openSettings = useCallback(() => {
    setSection("appearance");
    preSettingsLayoutRef.current = layout.state;
    preSettingsLeftPanesRef.current = windows.slots.left.map((pane) =>
      paneContributionIdForPane(pane),
    );
    const settingsNavInput = createPaneInputForContribution("settings_nav");
    const leftPaneIds = windows.slots.left.map((pane) => pane.id);
    if (settingsNavInput) {
      windows.openPanes(
        [{ ...settingsNavInput, focus: false, slot: "left" }],
        leftPaneIds,
      );
    }
    layout.closeRegion("right");
    layout.replaceRegionSurface("main", {
      closePolicy: "close-leaf",
      kind: "settings",
      title: "Settings",
    });
  }, [layout, windows]);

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
