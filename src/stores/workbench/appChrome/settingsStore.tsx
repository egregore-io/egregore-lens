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
  type AppearanceSettings,
} from "@/lib/appearance";
import { onThemingChangedElsewhere, readThemingRecord, writeThemingAppearance } from "@/lib/themingStore";
import {
  readExperimentalSettings,
  writeExperimentalSettings,
  type ExperimentalSettings,
} from "./experimentalSettings";
import { uiDebug } from "@/lib/uiLog";
import { useLensRuntime } from "@/runtime";
import { applyThemeAssets, useApplyPersistedTheme } from "./themeLoader";
import { requestWorkbenchViewDeactivation } from "@/ui/workbench/routing";

type SettingsSection = string;

interface SettingsStoreValue {
  appearance: AppearanceSettings;
  experimental: ExperimentalSettings;
  section: SettingsSection;
  updateAppearance: (patch: Partial<AppearanceSettings>) => void;
  updateExperimental: (patch: Partial<ExperimentalSettings>) => void;
  replaceAppearance: (settings: AppearanceSettings) => void;
  setSection: (section: SettingsSection) => void;
  closeSettings: () => void;
}

const SettingsStoreContext = createContext<SettingsStoreValue | null>(null);

const APPEARANCE_SYNC_KEYS = [
  "themeMode", "accent", "surface", "density", "contrast",
  "uiFont", "codeFont", "uiFontSize", "codeFontSize",
  "translucentSidebar", "chatWidth", "chatDetail",
  "chatSenders", "openingAnimation", "movingBackgrounds",
] as const;

function pickAppearancePatch(source: Partial<AppearanceSettings>): Record<string, unknown> {
  const safePatch: Record<string, unknown> = {};
  for (const key of APPEARANCE_SYNC_KEYS) {
    if (!(key in source) || source[key] === undefined) continue;
    const val = source[key];
    if ((key === "accent" || key === "uiFont" || key === "codeFont") && (typeof val !== "string" || !val.trim())) {
      continue;
    }
    if (key === "contrast" && (typeof val !== "number" || !Number.isFinite(val) || val < 0 || val > 100)) {
      continue;
    }
    if ((key === "uiFontSize" || key === "codeFontSize") && (typeof val !== "number" || !Number.isFinite(val) || val < 10 || val > 28)) {
      continue;
    }
    if (key === "chatWidth" && (typeof val !== "number" || !Number.isFinite(val) || val < 480 || val > 1600)) {
      continue;
    }
    safePatch[key] = val;
  }
  return safePatch;
}

function hasStoredThemingAppearance(): boolean {
  if (typeof window === "undefined") return false;
  try {
    const raw = window.localStorage.getItem("lens.theming.v1");
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { appearance?: unknown };
    return Boolean(parsed && typeof parsed.appearance === "object" && parsed.appearance !== null);
  } catch {
    return false;
  }
}

export function SettingsProvider({ children }: { children: ReactNode }) {
  useApplyPersistedTheme();
  const runtime = useLensRuntime();
  const coreOwnedRef = useRef(false);
  const lastCoreThemeIdRef = useRef<string | null | undefined>(undefined);
  const [appearance, setAppearance] = useState<AppearanceSettings>(
    () => readThemingRecord().appearance,
  );
  const [experimental, setExperimental] = useState<ExperimentalSettings>(() =>
    readExperimentalSettings(),
  );
  const [section, updateSection] = useState<SettingsSection>("profile");
  const setSection = useCallback((next: SettingsSection) => {
    updateSection(next);
  }, []);

  useEffect(() => {
    applyAppearanceSettings(appearance);
    // While core settings own the window's look, do not write profile-merged appearance
    // back into legacy localStorage (prevents profile switches from mutating the legacy
    // fingerprint and overwriting core_settings_global).
    if (!coreOwnedRef.current) {
      writeThemingAppearance(appearance);
    }
  }, [appearance]);

  // Sync appearance with Electron core settings bridge when active (push events, zero polling).
  useEffect(() => {
    const bridge = typeof window !== "undefined" ? window.lensElectron?.coreSettings : undefined;
    if (!bridge) return;
    let alive = true;
    const pull = () => {
      void bridge
        .call("getEffectiveSettings", [])
        .then((res) => {
          if (!alive || !res?.ok || !res.value || typeof res.value !== "object") return;
          const settings = (res.value as { settings?: Record<string, unknown> }).settings;
          if (!settings) return;
          coreOwnedRef.current = true;
          const nextThemeId =
            typeof settings.themeId === "string" && settings.themeId.trim().length > 0
              ? settings.themeId.trim()
              : null;
          if (lastCoreThemeIdRef.current !== nextThemeId) {
            lastCoreThemeIdRef.current = nextThemeId;
            void applyThemeAssets(runtime.themes, {
              themeId: nextThemeId,
              palette: readThemingRecord().palette,
              snippets: readThemingRecord().snippets,
            }).catch(() => {});
          }
          setAppearance((current) => {
            const next: AppearanceSettings = {
              ...current,
              ...(settings.themeMode === "light" || settings.themeMode === "dark" || settings.themeMode === "system"
                ? { themeMode: settings.themeMode }
                : {}),
              ...(typeof settings.accent === "string" ? { accent: settings.accent } : {}),
              ...(settings.surface === "glass" || settings.surface === "matte" ? { surface: settings.surface } : {}),
              ...(settings.density === "comfortable" || settings.density === "compact"
                ? { density: settings.density }
                : {}),
              ...(typeof settings.contrast === "number" ? { contrast: settings.contrast } : {}),
              ...(typeof settings.uiFont === "string" ? { uiFont: settings.uiFont } : {}),
              ...(typeof settings.codeFont === "string" ? { codeFont: settings.codeFont } : {}),
              ...(typeof settings.uiFontSize === "number" ? { uiFontSize: settings.uiFontSize } : {}),
              ...(typeof settings.codeFontSize === "number" ? { codeFontSize: settings.codeFontSize } : {}),
              ...(typeof settings.translucentSidebar === "boolean"
                ? { translucentSidebar: settings.translucentSidebar }
                : {}),
              ...(typeof settings.chatWidth === "number" ? { chatWidth: settings.chatWidth } : {}),
              ...(settings.chatDetail === "sleek" || settings.chatDetail === "detailed"
                ? { chatDetail: settings.chatDetail }
                : {}),
              ...(typeof settings.chatSenders === "boolean"
                ? { chatSenders: settings.chatSenders }
                : {}),
              ...(typeof settings.openingAnimation === "boolean"
                ? { openingAnimation: settings.openingAnimation }
                : {}),
              ...(typeof settings.movingBackgrounds === "boolean"
                ? { movingBackgrounds: settings.movingBackgrounds }
                : {}),
            };
            return JSON.stringify(current) === JSON.stringify(next) ? current : next;
          });
        })
        .catch(() => {});
    };

    // Run legacy localStorage look takeover ONCE on initial connect, never inside bridge.watch.
    const init = async () => {
      try {
        if (hasStoredThemingAppearance()) {
          const record = readThemingRecord();
          const takeoverRes = await bridge.call("takeoverWindowLook", [
            { themeId: record.themeId, appearance: pickAppearancePatch(record.appearance) },
          ]);
          if (!alive) return;
          // If the bridge call failed (bridge offline or unavailable), do NOT pull defaults over localStorage.
          if (!takeoverRes?.ok) return;
        }
      } catch {
        // Without the bridge or on transient failure, keep localStorage look untouched.
        return;
      }
      if (alive) {
        coreOwnedRef.current = true;
        pull();
      }
    };

    void init();
    const unwatch = bridge.watch(null, () => {
      if (alive) pull();
    });
    return () => {
      alive = false;
      coreOwnedRef.current = false;
      unwatch();
    };
  }, [runtime]);

  // Every window wears what was chosen in one of them.
  useEffect(() => onThemingChangedElsewhere(() => {
    const chosen = readThemingRecord().appearance;
    setAppearance((current) => (JSON.stringify(current) === JSON.stringify(chosen) ? current : chosen));
  }), []);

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
    const bridge = typeof window !== "undefined" ? window.lensElectron?.coreSettings : undefined;
    if (bridge) {
      const safePatch = pickAppearancePatch(patch);
      if (Object.keys(safePatch).length > 0) {
        void bridge.call("patchGlobalSettings", [safePatch]).catch(() => {});
      }
    }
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
    const bridge = typeof window !== "undefined" ? window.lensElectron?.coreSettings : undefined;
    if (bridge) {
      const safePatch = pickAppearancePatch(settings);
      if (Object.keys(safePatch).length > 0) {
        void bridge.call("patchGlobalSettings", [safePatch]).catch(() => {});
      }
    }
  }, []);

  const closeSettings = useCallback(() => {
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

export function useSettings() {
  const ctx = useContext(SettingsStoreContext);
  if (!ctx) {
    throw new Error("useSettings must be used inside SettingsProvider");
  }
  return ctx;
}
