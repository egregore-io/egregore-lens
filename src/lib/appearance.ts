import { uiDebug } from "./uiLog";
import { injectCascadeLayerCss } from "./cascadeCss";
import type { OwnLook } from "./theme/resolveLook";
import { wearOwn, wornValue } from "./theme/wornLook";

export type ThemeMode = "light" | "dark" | "system";

/** Surface finish (redesign): Glass draws separate translucent plates on a
 * lit stage; Matte keeps the same plate geometry with flat, solid fills. */
export type SurfaceFinish = "glass" | "matte";

/** How much of an agent's work a chat shows, where the theme offers it. */
export type ChatDetail = "sleek" | "detailed";

/** Row rhythm density (B-164): Comfortable vs Compact. */
export type DensityMode = "comfortable" | "compact";

export interface AppearanceSettings {
  themeMode: ThemeMode;
  accent: string;
  background: string;
  foreground: string;
  uiFont: string;
  codeFont: string;
  translucentSidebar: boolean;
  surface: SurfaceFinish;
  density: DensityMode;
  contrast: number;
  uiFontSize: number;
  codeFontSize: number;
  chatWidth: number;
  chatDetail: ChatDetail;
  /** Off: Lens starts behind a still cover instead of the opening. */
  /** Small faces beside a chat, where messages of others came in. */
  chatSenders: boolean;
  openingAnimation: boolean;
  /** Off: the drawings behind a page stand still. */
  movingBackgrounds: boolean;
}

/** The knob subset a theme/preset JSON entry may carry (bundledThemes.json
 * and <config>/themes/presets.json). Entries are DELTAS: only the knobs an
 * entry names get applied. */
export type AppearanceKnobs = Partial<
  Pick<
    AppearanceSettings,
    | "themeMode"
    | "accent"
    | "background"
    | "foreground"
    | "uiFont"
    | "codeFont"
    | "translucentSidebar"
    | "surface"
    | "density"
    | "contrast"
    | "uiFontSize"
    | "codeFontSize"
    | "chatWidth"
  >
>;

const BUNDLED_UI_FONT =
  '"Google Sans Flex", "Google Sans Text", "Google Sans", Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif';
const PRE_PARALLAX_UI_FONT =
  'Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
const LEGACY_SYSTEM_UI_FONT =
  'ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
const PARALLAX_CODE_FONT =
  '"SFMono-Medium", "JetBrains Mono", Menlo, Monaco, Consolas, monospace';
const PRE_PARALLAX_CODE_FONT =
  '"SFMono-Medium", "JetBrains Mono", Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace';
const DARK_START = { accent: "#2563eb", background: "#000000", foreground: "#ffffff", contrast: 60 };

export const DEFAULT_APPEARANCE: AppearanceSettings = {
  themeMode: "dark",
  accent: DARK_START.accent,
  background: DARK_START.background,
  foreground: DARK_START.foreground,
  uiFont: BUNDLED_UI_FONT,
  codeFont: PARALLAX_CODE_FONT,
  translucentSidebar: false,
  surface: "glass",
  density: "comfortable",
  contrast: DARK_START.contrast,
  uiFontSize: 17,
  codeFontSize: 13,
  chatWidth: 56,
  chatDetail: "sleek",
  chatSenders: true,
  openingAnimation: true,
  movingBackgrounds: true,
};

// THE light default = the "Paper" look users have always gotten from the
// mode chooser (the old #f7f7f5/#0b66c3 set was a second, never-shipped
// light default — collapsed here, theme-unification P4). Foundations
// tokens.css `:root[data-theme="light"]` is computed from exactly these
// inputs; keep them in lockstep.
export const LIGHT_APPEARANCE: AppearanceSettings = {
  ...DEFAULT_APPEARANCE,
  themeMode: "light",
  accent: "#2463eb",
  background: "#f6f3ec",
  foreground: "#1a1916",
  contrast: 48,
};

const PRESET_STRING_KNOBS = [
  "accent",
  "background",
  "foreground",
  "uiFont",
  "codeFont",
] as const;

const PRESET_NUMBER_KNOBS = [
  "contrast",
  "uiFontSize",
  "codeFontSize",
  "chatWidth",
] as const;

/**
 * Validate the `settings` object of a JSON theme/preset entry into a typed
 * knob delta. Unknown keys and mistyped values drop silently — community
 * presets.json must never be able to poison the appearance record.
 */
export function normalizePresetKnobs(
  input: Record<string, unknown> | null | undefined,
): AppearanceKnobs {
  if (!input) return {};
  const knobs: AppearanceKnobs = {};
  for (const key of PRESET_STRING_KNOBS) {
    const value = input[key];
    if (typeof value === "string" && value) knobs[key] = value;
  }
  for (const key of PRESET_NUMBER_KNOBS) {
    const value = input[key];
    if (typeof value === "number" && Number.isFinite(value)) knobs[key] = value;
  }
  if (typeof input.translucentSidebar === "boolean") {
    knobs.translucentSidebar = input.translucentSidebar;
  }
  if (input.surface === "glass" || input.surface === "matte") {
    knobs.surface = input.surface;
  }
  if (input.density === "comfortable" || input.density === "compact") {
    knobs.density = input.density;
  }
  const mode = input.themeMode;
  if (mode === "light" || mode === "dark" || mode === "system") {
    knobs.themeMode = mode;
  }
  return knobs;
}

// Persistence lives in the unified theming record (themingStore.ts) — this
// module is pure compile/apply.

const APPEARANCE_STYLE_ID = "lens-appearance-css";

/**
 * A knob is "touched" iff it differs from the STORAGE baseline
 * (DEFAULT_APPEARANCE — normalizeAppearanceSettings falls back to it, so an
 * untouched knob literally equals it). Untouched knobs are NOT emitted: they
 * fall through the cascade to the foundations defaults (per mode), which a
 * config-dir theme may override. This is the whole point of the spine —
 * the simple themer only ever speaks for what the user explicitly set.
 */
function touched<K extends keyof AppearanceSettings>(
  settings: AppearanceSettings,
  knob: K,
): boolean {
  return settings[knob] !== DEFAULT_APPEARANCE[knob];
}

/**
 * The colours and the contrast that the person changed, for the one function that works out the look
 * (theme/resolveLook.ts). What stands at the start of either side counts as not changed, so the theme decides.
 */
export function ownLook(settings: AppearanceSettings): OwnLook {
  const start = resolveThemeSettings(settings).themeMode === "light" ? LIGHT_APPEARANCE : DEFAULT_APPEARANCE;
  const mine = (knob: "accent" | "background" | "foreground") =>
    settings[knob] === DEFAULT_APPEARANCE[knob] || settings[knob] === start[knob] ? null : settings[knob];
  const contrast = touched(settings, "contrast") ? settings.contrast - start.contrast : 0;
  return {
    accent: mine("accent"), ground: mine("background"), ink: mine("foreground"),
    contrast: Math.round((contrast * 100) / (contrast > 0 ? 100 - start.contrast : start.contrast)),
  };
}

/** The sizes and fonts that the person changed, for the `lens-appearance` layer. Empty when there are none. */
export function compileAppearanceCss(settings: AppearanceSettings): string {
  const vars: Array<[string, string]> = [];
  if (touched(settings, "uiFont")) vars.push(["--lens-font-ui", settings.uiFont]);
  if (touched(settings, "codeFont")) vars.push(["--lens-font-code", settings.codeFont]);
  // The ONE zoom source: foundations scale the document root from this var and the rem ramp follows.
  if (touched(settings, "uiFontSize")) vars.push(["--lens-font-ui-size", `${settings.uiFontSize}px`]);
  if (touched(settings, "codeFontSize")) vars.push(["--lens-font-code-size", `${settings.codeFontSize}px`]);
  if (touched(settings, "chatWidth")) vars.push(["--lens-chat-max-width", `${settings.chatWidth}rem`]);
  return vars.length ? `:root {\n${vars.map(([name, value]) => `  ${name}: ${value};`).join("\n")}\n}` : "";
}

/**
 * The color knobs as the CURRENT MODE resolves them — what the settings form
 * should display. Untouched knobs show the mode default (paper values in
 * light, curated dark otherwise), never the raw storage baseline: a black
 * background chip in light mode is a lie.
 */
export function resolvedColorKnobs(
  settings: AppearanceSettings,
): Pick<AppearanceSettings, "accent" | "background" | "foreground" | "contrast"> {
  const resolved = resolveThemeSettings(settings);
  const modeBaseline =
    resolved.themeMode === "light" ? LIGHT_APPEARANCE : DEFAULT_APPEARANCE;
  return {
    accent:
      settings.accent === DEFAULT_APPEARANCE.accent
        ? modeBaseline.accent
        : settings.accent,
    background: resolved.background,
    foreground: resolved.foreground,
    contrast:
      settings.contrast === DEFAULT_APPEARANCE.contrast
        ? modeBaseline.contrast
        : settings.contrast,
  };
}

export function applyAppearanceSettings(settings: AppearanceSettings): void {
  if (typeof document === "undefined") return;
  const resolved = resolveThemeSettings(settings);
  const root = document.documentElement;

  // Mode + chrome flags stay dataset attributes — they are signals the
  // foundations CSS keys off (`:root[data-theme="light"]`), not tokens.
  root.dataset.theme = resolved.themeMode;
  root.dataset.translucentSidebar = settings.translucentSidebar ? "true" : "false";
  root.dataset.surface = settings.surface;
  root.dataset.density = settings.density;
  root.dataset.chatDetail = settings.chatDetail;
  root.dataset.chatSenders = String(settings.chatSenders);
  root.dataset.movingBackgrounds = String(settings.movingBackgrounds);

  const css = compileAppearanceCss(settings);
  uiDebug(
    "appearance",
    `apply mode=${settings.themeMode} resolved=${resolved.themeMode} ` +
      `deltas=${css ? css.split("\n").length - 2 : 0}`,
  );
  // Inline setProperty theming is banned: it beats every cascade layer and silently defeats themes.
  injectCascadeLayerCss(APPEARANCE_STYLE_ID, "lens-appearance", css || null);
  wearOwn(ownLook(settings));
  const side = resolved.themeMode === "light" ? "light" : "dark", ground = wornValue("bg-primary", side, settings.surface);
  syncShellAppearance(side, ground && /^#[0-9a-f]{6}$/i.test(ground) ? ground : resolved.background);

  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent("lens:appearance-changed", { detail: settings }),
    );
  }
}

/**
 * synchronize shell/host surfaces (PWA theme-color, Electron window
 * background, Android WebView system bars) when Appearance resolves.
 */
function syncShellAppearance(theme: "light" | "dark", background: string): void {
  if (typeof document !== "undefined" && document.head) {
    for (const fallback of document.head.querySelectorAll('meta[name="theme-color"][data-lens-system-fallback]')) {
      fallback.remove();
    }
    let meta = document.head.querySelector('meta[name="theme-color"][data-lens-runtime="true"]');
    if (!meta) {
      meta = document.createElement("meta");
      meta.setAttribute("name", "theme-color");
      meta.setAttribute("data-lens-runtime", "true");
      document.head.appendChild(meta);
    }
    meta.setAttribute("content", background);
  }
  if (typeof window !== "undefined") {
    try {
      void window.lensElectron?.setWindowAppearance?.({
        theme,
        backgroundColor: background,
      })?.catch(() => undefined);
    } catch {
      // Ignore host bridge errors; web styling still applies.
    }
    try {
      window.lensAppearance?.postMessage(JSON.stringify({ theme, background }));
    } catch {
      // Ignore Android bridge errors outside the native shell.
    }
  }
}

export function normalizeAppearanceSettings(input: unknown): AppearanceSettings {
  const candidate = isRecord(input) ? input : {};
  return {
    themeMode: readThemeMode(candidate.themeMode),
    accent: readColor(candidate.accent, DEFAULT_APPEARANCE.accent),
    background: readColor(candidate.background, DEFAULT_APPEARANCE.background),
    foreground: readColor(candidate.foreground, DEFAULT_APPEARANCE.foreground),
    uiFont: readUiFont(candidate.uiFont),
    codeFont: readCodeFont(candidate.codeFont),
    translucentSidebar: readBool(
      candidate.translucentSidebar,
      DEFAULT_APPEARANCE.translucentSidebar,
    ),
    surface: readSurface(candidate.surface),
    density: readDensity(candidate.density),
    contrast: readNumber(candidate.contrast, DEFAULT_APPEARANCE.contrast, 0, 100),
    uiFontSize: readNumber(candidate.uiFontSize, DEFAULT_APPEARANCE.uiFontSize, 14, 24),
    codeFontSize: readNumber(candidate.codeFontSize, DEFAULT_APPEARANCE.codeFontSize, 6, 96),
    chatWidth: readNumber(
      candidate.chatWidth,
      typeof candidate.wideChat === "boolean"
        ? candidate.wideChat
          ? 56
          : 48
        : DEFAULT_APPEARANCE.chatWidth,
      40,
      72,
    ),
    chatDetail: candidate.chatDetail === "detailed" ? "detailed" : DEFAULT_APPEARANCE.chatDetail,
    chatSenders: readBool(candidate.chatSenders, DEFAULT_APPEARANCE.chatSenders),
    openingAnimation: readBool(candidate.openingAnimation, DEFAULT_APPEARANCE.openingAnimation),
    movingBackgrounds: readBool(candidate.movingBackgrounds, DEFAULT_APPEARANCE.movingBackgrounds),
  };
}

export function exportAppearanceSettings(settings: AppearanceSettings): string {
  return JSON.stringify(settings, null, 2);
}

function resolveThemeSettings(settings: AppearanceSettings): AppearanceSettings {
  const prefersLight =
    typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-color-scheme: light)").matches;
  if (settings.themeMode === "light" || (settings.themeMode === "system" && prefersLight)) {
    return {
      ...settings,
      themeMode: "light",
      background:
        settings.background === DEFAULT_APPEARANCE.background
          ? LIGHT_APPEARANCE.background
          : settings.background,
      foreground:
        settings.foreground === DEFAULT_APPEARANCE.foreground
          ? LIGHT_APPEARANCE.foreground
          : settings.foreground,
    };
  }
  return { ...settings, themeMode: "dark" };
}

function readThemeMode(value: unknown): ThemeMode {
  return value === "light" || value === "dark" || value === "system"
    ? value
    : DEFAULT_APPEARANCE.themeMode;
}

function readColor(value: unknown, fallback: string): string {
  return typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value)
    ? value.toLowerCase()
    : fallback;
}

function readString(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function readUiFont(value: unknown): string {
  const next = readString(value, DEFAULT_APPEARANCE.uiFont);
  return next === LEGACY_SYSTEM_UI_FONT || next === PRE_PARALLAX_UI_FONT
    ? BUNDLED_UI_FONT
    : next;
}

function readCodeFont(value: unknown): string {
  const next = readString(value, DEFAULT_APPEARANCE.codeFont);
  return next === PRE_PARALLAX_CODE_FONT ? PARALLAX_CODE_FONT : next;
}

function readSurface(value: unknown): SurfaceFinish {
  return value === "matte" ? "matte" : "glass";
}

function readDensity(value: unknown): DensityMode {
  return value === "compact" ? "compact" : "comfortable";
}

function readBool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function readNumber(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  return typeof value === "number" && Number.isFinite(value)
    ? clamp(value, min, max)
    : fallback;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
