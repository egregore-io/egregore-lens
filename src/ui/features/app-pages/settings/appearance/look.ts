import { useCallback, useMemo, useSyncExternalStore } from "react";
import {
  DEFAULT_APPEARANCE, normalizePresetKnobs, ownLook, type AppearanceKnobs, type AppearanceSettings, type ThemeMode,
} from "@/lib/appearance";
import type { SideName } from "@/lib/theme/themeFile";
import { useWornValue } from "@/lib/theme/wornLook";
import { readThemingRecord, writeSharedSide } from "@/lib/themingStore";
import type { ThemePresetMeta } from "@/runtime";
import { useSettings, useThemeLoader } from "@/stores/workbench/appChrome";
import bundledThemes from "../bundledThemes.json";
import { inksFor } from "./LookFigure";

export type ThemeLoader = ReturnType<typeof useThemeLoader>;
type Entry = ThemePresetMeta & { /** Its name in light, where it has another one. */ day?: string; /** The side it was drawn for: picked, it always starts there. */ side?: SideName };

/** The themes that come with Lens. */
export const LINEUP = (bundledThemes as { themes: Entry[] }).themes;
const LINEUP_IDS = new Set(LINEUP.map((entry) => entry.theme_id));
export const shortName = (entry: Entry) => entry.name.replace("Obsidian ", "");
const DEFAULT_SWATCHES = ["#e6e8ea", "#7a5cc0", "#ffc78b"]; // lens-style-allow: stands for the colours of the themes

export const MODES = [{ value: "dark", label: "Dark" }, { value: "light", label: "Light" }, { value: "system", label: "Computer" }] as const;
export const SURFACES = [{ value: "glass", label: "Glass" }, { value: "matte", label: "Matte" }] as const;

/** What a look that is only colours starts from. A theme is chosen by itself: palette, surface and own changes stay. */
const PLAIN_COLOURS: AppearanceKnobs = {
  themeMode: DEFAULT_APPEARANCE.themeMode, accent: DEFAULT_APPEARANCE.accent, background: DEFAULT_APPEARANCE.background,
  foreground: DEFAULT_APPEARANCE.foreground, contrast: DEFAULT_APPEARANCE.contrast,
};
const OWN_COLOURS = ["accent", "background", "foreground", "contrast", "translucentSidebar"] as const;
export const NO_OWN_COLOURS: Partial<AppearanceSettings> = Object.fromEntries(OWN_COLOURS.map((knob) => [knob, DEFAULT_APPEARANCE[knob]]));

function isOn(entry: ThemePresetMeta, themeId: string | null, appearance: AppearanceSettings): boolean {
  if (entry.kind === "theme") return (entry.theme_id ?? null) === themeId;
  const knobs = normalizePresetKnobs(entry.settings), names = Object.keys(knobs) as (keyof AppearanceKnobs)[];
  return themeId === null && names.length > 0 && names.every((name) => appearance[name] === knobs[name]);
}

const wantsLight = () => window.matchMedia?.("(prefers-color-scheme: light)");
function watchLight(tell: () => void) {
  const media = wantsLight();
  media?.addEventListener?.("change", tell);
  return () => media?.removeEventListener?.("change", tell);
}
/** Dark or light, as it is seen now. */
function useSide(mode: ThemeMode): SideName {
  const light = useSyncExternalStore(watchLight, () => Boolean(wantsLight()?.matches), () => false);
  return mode === "system" ? (light ? "light" : "dark") : mode;
}

/** The look that is on, its layers, and how each of them is changed. No layer touches another one. */
export function useLook() {
  const { appearance, updateAppearance, replaceAppearance } = useSettings();
  const loader = useThemeLoader();
  const themeId = loader.activeThemeId ?? null, side = useSide(appearance.themeMode);
  const palettes = useMemo(() => [
    { value: "", label: "Default", swatches: DEFAULT_SWATCHES },
    ...(loader.palettes ?? []).map(({ id, name, swatches }) => ({ value: id, label: name, swatches: swatches?.length ? swatches : DEFAULT_SWATCHES })),
  ], [loader.palettes]);
  const own = ownLook(appearance);
  const hasOwn = own.accent !== null || own.ground !== null || own.ink !== null || own.contrast !== 0 || appearance.translucentSidebar;
  /** What the person brought: presets of colours, and themes from the folder. */
  const others = useMemo((): ThemePresetMeta[] => [
    ...loader.presets, ...loader.themes.filter(({ id }) => !LINEUP_IDS.has(id)).map((theme): ThemePresetMeta => ({ kind: "theme", id: `theme-${theme.id}`, name: theme.name, theme_id: theme.id })),
  ], [loader.presets, loader.themes]);
  const other = others.find((entry) => isOn(entry, themeId, appearance));
  const chosen = LINEUP.find((entry) => (entry.theme_id ?? null) === themeId);
  const { selectTheme } = loader;
  const wear = useCallback((entry: ThemePresetMeta) => {
    selectTheme(entry.kind === "theme" ? entry.theme_id ?? null : null);
    if (entry.kind === "theme" && entry.id !== chosen?.id) {
      const own = (entry as Entry).side;
      // The side of all other themes waits until one of them is picked again.
      if (own && !chosen?.side) writeSharedSide(appearance.themeMode);
      const themeMode = own ?? (chosen?.side ? readThemingRecord().sharedSide : undefined);
      if (themeMode) updateAppearance({ themeMode });
    }
    if (entry.kind === "appearance") updateAppearance({ ...PLAIN_COLOURS, ...normalizePresetKnobs(entry.settings) });
  }, [selectTheme, updateAppearance, chosen, appearance.themeMode]);
  const accent = useWornValue("accent", side, appearance.surface);
  const inks = useMemo(() => inksFor(side, loader.activePalette || own.accent ? accent : undefined), [side, loader.activePalette, own.accent, accent]);
  // Until the palettes are listed, one that is on has no name yet.
  const colours = loader.activePalette ? palettes.find(({ value }) => value === loader.activePalette)?.label : "Default colours";
  return {
    appearance, updateAppearance, replaceAppearance, loader, side, palettes, others, other, chosen, hasOwn, wear, inks,
    name: other?.name ?? (side === "light" ? chosen?.day : undefined) ?? chosen?.name ?? "Your own theme",
    told: [colours && hasOwn ? `${colours} with your own` : colours, appearance.surface === "matte" ? "Matte" : "Glass"].filter(Boolean).join(", "),
  };
}
export type Look = ReturnType<typeof useLook>;
