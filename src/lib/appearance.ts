import { uiDebug } from "./uiLog";
import { injectCascadeLayerCss } from "./cascadeCss";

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

type AppearancePalette = {
  bgPrimary: string;
  bgSecondary: string;
  bgTertiary: string;
  bgHover: string;
  bgActive: string;
  surfaceRaised: string;
  surfaceInset: string;
  surfacePanel: string;
  surfacePanelAlt: string;
  surfaceControl: string;
  surfaceControlHover: string;
  surfaceSubtle: string;
  surfaceMuted: string;
  surfaceSelected: string;
  surfaceHoverStrong: string;
  textPrimary: string;
  textSecondary: string;
  textMuted: string;
  textFaint: string;
  borderSubtle: string;
  borderDefault: string;
  borderStrong: string;
  borderFocus: string;
};

type AppearanceTheme = {
  id: string;
  name: string;
  accent: string;
  background: string;
  foreground: string;
  contrast: number;
  palette: AppearancePalette;
};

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
const DEFAULT_DARK_THEME: AppearanceTheme = {
  id: "default",
  name: "Default",
  accent: "#2563eb",
  background: "#000000",
  foreground: "#ffffff",
  contrast: 60,
  palette: {
    bgPrimary: "#000000",
    bgSecondary: "#0a0a0a",
    bgTertiary: "#121212",
    bgHover: "#1c1c1c",
    bgActive: "rgba(255, 255, 255, 0.06)",
    surfaceRaised: "#161616",
    surfaceInset: "#040404",
    surfacePanel: "#0a0a0a",
    surfacePanelAlt: "#121212",
    surfaceControl: "#0a0a0a",
    surfaceControlHover: "#1c1c1c",
    // Ladder values (Operator 4c2ed49d) — kept in sync with foundations
    // tokens.css, which is what actually renders at default settings.
    // The drifted looks these used to carry live in their own variables
    // now (--lens-row-selected / --lens-control-hover / --lens-panel-quiet).
    surfaceSubtle: "#0a0a0a",
    surfaceMuted: "#1c1c1c",
    surfaceSelected: "#2c2c2c",
    surfaceHoverStrong: "#2c2c2c",
    textPrimary: "#ffffff",
    textSecondary: "#eaeaea",
    textMuted: "#8f8f8f",
    textFaint: "rgba(255, 255, 255, 0.45)",
    borderSubtle: "rgba(255, 255, 255, 0.04)",
    borderDefault: "rgba(255, 255, 255, 0.08)",
    borderStrong: "#2c2c2c",
    borderFocus: "rgba(255, 255, 255, 0.16)",
  },
};

export const DEFAULT_APPEARANCE: AppearanceSettings = {
  themeMode: "dark",
  accent: DEFAULT_DARK_THEME.accent,
  background: DEFAULT_DARK_THEME.background,
  foreground: DEFAULT_DARK_THEME.foreground,
  uiFont: BUNDLED_UI_FONT,
  codeFont: PARALLAX_CODE_FONT,
  translucentSidebar: false,
  surface: "glass",
  density: "comfortable",
  contrast: DEFAULT_DARK_THEME.contrast,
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
 * Compile the user's appearance DELTAS to CSS for the `lens-appearance`
 * cascade layer. Returns "" when nothing is touched (default look = pure
 * foundations + theme). Palette knobs (background/foreground/contrast) are
 * a unit: touching any of them emits the full derived palette, because
 * every surface/border/text channel is a function of the three.
 */
export function compileAppearanceCss(settings: AppearanceSettings): string {
  const resolved = resolveThemeSettings(settings);
  const isLight = resolved.themeMode === "light";
  const vars: Array<[string, string]> = [];

  // Color knobs are judged against the RESOLVED MODE's defaults: knobs left
  // at the storage baseline map to the mode defaults first (resolveTheme-
  // Settings does bg/fg; contrast/accent mapped here), then anything equal
  // to the mode default is untouched. This makes the paper preset compile
  // to ZERO deltas in light mode and the default preset to zero in dark —
  // presets are starter delta-sets, not a third mechanism.
  const modeBaseline = isLight ? LIGHT_APPEARANCE : DEFAULT_APPEARANCE;
  const paletteInputs: AppearanceSettings = {
    ...resolved,
    contrast: touched(settings, "contrast")
      ? settings.contrast
      : modeBaseline.contrast,
  };
  const paletteTouched =
    paletteInputs.background !== modeBaseline.background ||
    paletteInputs.foreground !== modeBaseline.foreground ||
    paletteInputs.contrast !== modeBaseline.contrast;

  if (paletteTouched) {
    const palette = resolveAppearancePalette(paletteInputs);
    vars.push(
      ["--lens-bg-primary", palette.bgPrimary],
      ["--lens-bg-secondary", palette.bgSecondary],
      ["--lens-bg-tertiary", palette.bgTertiary],
      ["--lens-bg-hover", palette.bgHover],
      ["--lens-bg-active", palette.bgActive],
      ["--lens-surface-raised", palette.surfaceRaised],
      ["--lens-surface-inset", palette.surfaceInset],
      ["--lens-surface-panel", palette.surfacePanel],
      ["--lens-surface-panel-alt", palette.surfacePanelAlt],
      ["--lens-surface-control", palette.surfaceControl],
      ["--lens-surface-control-hover", palette.surfaceControlHover],
      ["--lens-surface-subtle", palette.surfaceSubtle],
      ["--lens-surface-muted", palette.surfaceMuted],
      ["--lens-surface-selected", palette.surfaceSelected],
      ["--lens-surface-hover-strong", palette.surfaceHoverStrong],
      ["--lens-text-primary", palette.textPrimary],
      ["--lens-text-secondary", palette.textSecondary],
      ["--lens-text-muted", palette.textMuted],
      ["--lens-text-faint", palette.textFaint],
      ["--lens-text-on-accent", palette.textPrimary],
      ["--lens-border-subtle", palette.borderSubtle],
      ["--lens-border-default", palette.borderDefault],
      ["--lens-border-strong", palette.borderStrong],
      ["--lens-border-focus", palette.borderFocus],
    );
  }

  const accent = touched(settings, "accent") ? settings.accent : modeBaseline.accent;
  if (accent !== modeBaseline.accent) {
    vars.push(
      ["--lens-accent", accent],
      ["--lens-accent-hover", mix(accent, paletteInputs.foreground, 18)],
      ["--lens-accent-faint", fade(accent, 13)],
    );
  }

  if (touched(settings, "uiFont")) vars.push(["--lens-font-ui", settings.uiFont]);
  if (touched(settings, "codeFont")) vars.push(["--lens-font-code", settings.codeFont]);
  if (touched(settings, "uiFontSize")) {
    // The ONE zoom source: foundations scale the document root from this
    // var and the rem ramp follows — no derived px scale to emit
    // (type-scaling-root-fix.md).
    vars.push(["--lens-font-ui-size", `${settings.uiFontSize}px`]);
  }
  if (touched(settings, "codeFontSize")) {
    vars.push(["--lens-font-code-size", `${settings.codeFontSize}px`]);
  }
  if (touched(settings, "chatWidth")) {
    vars.push(["--lens-chat-max-width", `${settings.chatWidth}rem`]);
  }

  if (vars.length === 0) return "";
  return `:root {\n${vars.map(([name, value]) => `  ${name}: ${value};`).join("\n")}\n}`;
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
  // The ONLY writer for appearance styling; inline setProperty theming is
  // banned (it beats every cascade layer and silently defeats themes).
  injectCascadeLayerCss(APPEARANCE_STYLE_ID, "lens-appearance", css || null);
  syncShellAppearance(resolved.themeMode === "light" ? "light" : "dark", resolved.background);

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

/**
 * The hand-tuned dark palette is used verbatim when the COLOR inputs the
 * derivation consumes are unchanged (see usesCuratedDarkPalette). Otherwise the
 * palette is derived from background/foreground/contrast — calibrated so that
 * the default dark inputs reproduce the curated hexes, making the boundary
 * continuous instead of a visible grey cliff: nudging one setting shifts the
 * surfaces slightly, it does not jump to a different-looking grey set.
 */
export function resolveAppearancePalette(
  settings: AppearanceSettings,
): AppearancePalette {
  if (usesCuratedDarkPalette(settings)) return DEFAULT_DARK_THEME.palette;

  const contrast = clamp(settings.contrast, 0, 100);
  const bg = settings.background;
  const fg = settings.foreground;
  // Mix knobs anchored so that at the default dark contrast (60) each channel
  // equals its curated hex: base #0a0a0a, soft #121212, raised #161616,
  // lift #1c1c1c, and border #2c2c2c / 0.04 / 0.08 / 0.16.
  const baseMix = Math.round(1 + contrast * 0.05); // 60 -> 4
  const softMix = Math.round(2 + contrast * 0.085); // 60 -> 7
  const raisedMix = Math.round(3 + contrast * 0.095); // 60 -> 9
  const liftMix = Math.round(3 + contrast * 0.13); // 60 -> 11
  const borderMix = Math.round(3 + contrast * 0.1); // 60 -> 9

  return {
    bgPrimary: bg,
    bgSecondary: mix(bg, fg, baseMix),
    bgTertiary: mix(bg, fg, softMix),
    bgHover: mix(bg, fg, liftMix),
    bgActive: fade(fg, Math.max(6, liftMix - 5)),
    surfaceRaised: mix(bg, fg, raisedMix),
    surfaceInset: mix(bg, fg, Math.max(1, baseMix - 2)),
    surfacePanel: mix(bg, fg, baseMix),
    surfacePanelAlt: mix(bg, fg, softMix),
    surfaceControl: mix(bg, fg, baseMix),
    surfaceControlHover: mix(bg, fg, liftMix),
    surfaceSubtle: mix(bg, fg, softMix),
    surfaceMuted: mix(bg, fg, liftMix),
    surfaceSelected: fade(fg, Math.max(6, liftMix - 5)),
    surfaceHoverStrong: mix(bg, fg, liftMix),
    textPrimary: fg,
    textSecondary: mix(bg, fg, 92),
    textMuted: mix(bg, fg, 56),
    textFaint: fade(fg, 45),
    borderSubtle: fade(fg, Math.max(4, borderMix - 5)),
    borderDefault: fade(fg, Math.max(8, borderMix - 1)),
    borderStrong: mix(bg, fg, borderMix + 8),
    borderFocus: fade(fg, Math.max(16, borderMix + 7)),
  };
}

/**
 * True when the palette derivation's COLOR inputs match the default dark theme.
 * Gates on dark mode + background/foreground/contrast ONLY — the exact set the
 * derivation reads. Accent, fonts, sidebar translucency, and chat width are
 * excluded on purpose: none feed a surface/border/text channel, so customizing
 * them (a custom accent is the most common case) keeps the curated palette
 * instead of flipping the whole UI into the derived greys.
 */
export function usesCuratedDarkPalette(settings: AppearanceSettings): boolean {
  return (
    settings.themeMode === "dark" &&
    settings.background === DEFAULT_DARK_THEME.background &&
    settings.foreground === DEFAULT_DARK_THEME.foreground &&
    settings.contrast === DEFAULT_DARK_THEME.contrast
  );
}

function mix(base: string, foreground: string, amount: number): string {
  return `color-mix(in srgb, ${base} ${100 - clamp(amount, 0, 100)}%, ${foreground})`;
}

function fade(color: string, amount: number): string {
  return `color-mix(in srgb, ${color} ${clamp(amount, 0, 100)}%, transparent)`;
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
