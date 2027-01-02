// The theming spine's ONE persisted record (theme-unification-plan.md P4).
// Replaces the split `lens.theme.v1` / `lens.appearance.v1` keys: the active
// config-dir theme, enabled snippets, and the simple themer's knobs travel
// together, so a cold boot rebuilds the whole cascade from a single read.
import {
  normalizeAppearanceSettings,
  type AppearanceSettings,
  type ThemeMode,
} from "./appearance";

export type ThemingSelection = {
  themeId: string | null;
  /** Null: the colours the theme brings, its Default. */
  palette: string | null;
  snippets: string[];
};

export type ThemingRecord = ThemingSelection & {
  appearance: AppearanceSettings;
  /** Dark, light or as the computer, as the themes without a side of their own were last worn. */
  sharedSide?: ThemeMode;
};

const STORAGE_KEY = "lens.theming.v1";
/** The theme Lens wears until somebody chooses another one. A stored null is a choice too: Obsidian Void. */
export const DEFAULT_THEME_ID = "obsidian-deco";

const MODES: ReadonlySet<unknown> = new Set<ThemeMode>(["dark", "light", "system"]);

function readRaw(): Record<string, unknown> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function readThemingRecord(): ThemingRecord {
  const raw = readRaw();
  // An older Lens kept a side for each theme, and under "" the one of all others.
  const kept = raw.sides as Record<string, unknown> | null | undefined;
  const sharedSide = (raw.sharedSide ?? kept?.[""]) as ThemeMode;
  return {
    themeId: raw.themeId === undefined ? DEFAULT_THEME_ID : typeof raw.themeId === "string" ? raw.themeId : null,
    palette: typeof raw.palette === "string" ? raw.palette : null,
    snippets: Array.isArray(raw.snippets)
      ? raw.snippets.filter((item): item is string => typeof item === "string")
      : [],
    appearance: normalizeAppearanceSettings(raw.appearance),
    ...(MODES.has(sharedSide) ? { sharedSide } : {}),
  };
}

function writeRecord(record: ThemingRecord): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(record));
  } catch {
    // Storage can be disabled or full; the in-memory cascade stays applied.
  }
}

export function writeThemingSelection(selection: ThemingSelection): void {
  writeRecord({ ...readThemingRecord(), ...selection });
}

export function writeSharedSide(sharedSide: ThemeMode): void {
  writeRecord({ ...readThemingRecord(), sharedSide });
}

export function writeThemingAppearance(appearance: AppearanceSettings): void {
  writeRecord({ ...readThemingRecord(), appearance });
}

/** Tells when another window of Lens has stored a different look. */
export function onThemingChangedElsewhere(listener: () => void): () => void {
  const changed = (event: StorageEvent) => { if (event.key === STORAGE_KEY) listener(); };
  window.addEventListener("storage", changed);
  return () => window.removeEventListener("storage", changed);
}
