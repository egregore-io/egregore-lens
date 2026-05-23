export type ThemeMode = "light" | "dark" | "system";

export interface AppearanceSettings {
  themeMode: ThemeMode;
  accent: string;
  background: string;
  foreground: string;
  uiFont: string;
  codeFont: string;
  translucentSidebar: boolean;
  contrast: number;
  uiFontSize: number;
  chatFontSize: number;
  codeFontSize: number;
  chatWidth: number;
}

export interface AppearancePreset {
  id: string;
  name: string;
  settings: Pick<
    AppearanceSettings,
    | "accent"
    | "background"
    | "foreground"
    | "uiFont"
    | "codeFont"
    | "translucentSidebar"
    | "contrast"
    | "uiFontSize"
    | "chatFontSize"
    | "codeFontSize"
    | "chatWidth"
  >;
}

const STORAGE_KEY = "lens.appearance.v1";
const BUNDLED_UI_FONT =
  'Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
const LEGACY_SYSTEM_UI_FONT =
  'ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';

export const DEFAULT_APPEARANCE: AppearanceSettings = {
  themeMode: "dark",
  accent: "#2563eb",
  background: "#000000",
  foreground: "#ffffff",
  uiFont: BUNDLED_UI_FONT,
  codeFont:
    '"SFMono-Medium", "JetBrains Mono", Menlo, Monaco, Consolas, monospace',
  translucentSidebar: false,
  contrast: 60,
  uiFontSize: 15,
  chatFontSize: 15,
  codeFontSize: 13,
  chatWidth: 56,
};

export const LIGHT_APPEARANCE: AppearanceSettings = {
  ...DEFAULT_APPEARANCE,
  themeMode: "light",
  accent: "#0b66c3",
  background: "#f7f7f5",
  foreground: "#171717",
  contrast: 52,
};

export const APPEARANCE_PRESETS: AppearancePreset[] = [
  {
    id: "codex",
    name: "Codex",
    settings: pickPreset(DEFAULT_APPEARANCE),
  },
  {
    id: "ember",
    name: "Ember",
    settings: {
      ...pickPreset(DEFAULT_APPEARANCE),
      accent: "#d97706",
      background: "#15140f",
      foreground: "#faf9f6",
      contrast: 56,
    },
  },
  {
    id: "paper",
    name: "Paper",
    settings: {
      ...pickPreset(LIGHT_APPEARANCE),
      accent: "#2463eb",
      background: "#f6f3ec",
      foreground: "#1a1916",
      contrast: 48,
    },
  },
];

export function readAppearanceSettings(): AppearanceSettings {
  if (typeof window === "undefined") return DEFAULT_APPEARANCE;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_APPEARANCE;
    return normalizeAppearanceSettings(JSON.parse(raw));
  } catch {
    return DEFAULT_APPEARANCE;
  }
}

export function writeAppearanceSettings(settings: AppearanceSettings): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Storage can be disabled or full; keep the in-memory theme applied.
  }
}

export function applyAppearanceSettings(settings: AppearanceSettings): void {
  if (typeof document === "undefined") return;
  const resolved = resolveThemeSettings(settings);
  const root = document.documentElement;
  const contrast = clamp(settings.contrast, 0, 100);
  const surfaceMix = Math.round(3 + contrast * 0.055);
  const softMix = Math.round(6 + contrast * 0.085);
  const liftMix = Math.round(9 + contrast * 0.12);
  const borderMix = Math.round(12 + contrast * 0.12);

  root.dataset.theme = resolved.themeMode;
  root.dataset.translucentSidebar = settings.translucentSidebar ? "true" : "false";

  setVars({
    "--background": resolved.background,
    "--foreground": resolved.foreground,
    "--card": mix(resolved.background, resolved.foreground, surfaceMix),
    "--card-foreground": resolved.foreground,
    "--popover": mix(resolved.background, resolved.foreground, softMix),
    "--popover-foreground": resolved.foreground,
    "--primary": resolved.foreground,
    "--primary-foreground": resolved.background,
    "--secondary": mix(resolved.background, resolved.foreground, softMix),
    "--secondary-foreground": resolved.foreground,
    "--muted": mix(resolved.background, resolved.foreground, softMix),
    "--muted-foreground": mix(resolved.background, resolved.foreground, 55),
    "--accent": mix(resolved.background, resolved.foreground, liftMix),
    "--accent-foreground": resolved.foreground,
    "--border": mix(resolved.background, resolved.foreground, borderMix),
    "--input": mix(resolved.background, resolved.foreground, borderMix),
    "--ring": resolved.accent,
    "--panel": resolved.background,
    "--panel-foreground": resolved.foreground,
    "--lens-accent": resolved.accent,
    "--lens-font-ui": settings.uiFont,
    "--lens-font-code": settings.codeFont,
    "--lens-font-ui-size": `${settings.uiFontSize}px`,
    "--lens-font-chat-size": `${settings.chatFontSize}px`,
    "--lens-font-code-size": `${settings.codeFontSize}px`,
    "--lens-chat-max-width": `${settings.chatWidth}rem`,
    "--app-ui-font": "var(--lens-font-ui)",
    "--app-code-font": "var(--lens-font-code)",
    "--app-ui-font-size": "var(--lens-font-ui-size)",
    "--app-code-font-size": "var(--lens-font-code-size)",
    "--font-sans": "var(--lens-font-ui)",
    "--font-mono": "var(--lens-font-code)",
    "--default-font-family": "var(--lens-font-ui)",
    "--default-mono-font-family": "var(--lens-font-code)",
  });

  if (typeof window !== "undefined") {
    window.dispatchEvent(
      new CustomEvent("lens:appearance-changed", { detail: settings }),
    );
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
    codeFont: readString(candidate.codeFont, DEFAULT_APPEARANCE.codeFont),
    translucentSidebar: readBool(
      candidate.translucentSidebar,
      DEFAULT_APPEARANCE.translucentSidebar,
    ),
    contrast: readNumber(candidate.contrast, DEFAULT_APPEARANCE.contrast, 0, 100),
    uiFontSize: readNumber(candidate.uiFontSize, DEFAULT_APPEARANCE.uiFontSize, 10, 32),
    chatFontSize: readNumber(
      candidate.chatFontSize,
      DEFAULT_APPEARANCE.chatFontSize,
      10,
      32,
    ),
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

function pickPreset(settings: AppearanceSettings): AppearancePreset["settings"] {
  return {
    accent: settings.accent,
    background: settings.background,
    foreground: settings.foreground,
    uiFont: settings.uiFont,
    codeFont: settings.codeFont,
    translucentSidebar: settings.translucentSidebar,
    contrast: settings.contrast,
    uiFontSize: settings.uiFontSize,
    chatFontSize: settings.chatFontSize,
    codeFontSize: settings.codeFontSize,
    chatWidth: settings.chatWidth,
  };
}

function setVars(vars: Record<string, string>): void {
  const style = document.documentElement.style;
  for (const [key, value] of Object.entries(vars)) {
    style.setProperty(key, value);
  }
}

function mix(base: string, foreground: string, amount: number): string {
  return `color-mix(in srgb, ${base} ${100 - clamp(amount, 0, 100)}%, ${foreground})`;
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
  return next === LEGACY_SYSTEM_UI_FONT ? BUNDLED_UI_FONT : next;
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
