// Schema, typed defaults, and validation for core settings and profiles.
// Persisted exclusively through the Lens bridge transport (never direct DB access).

export type ThemeMode = "light" | "dark" | "system";
export type SurfaceFinish = "glass" | "matte";
export type DensityMode = "comfortable" | "compact";
export type ChatDetail = "sleek" | "detailed";

export interface CoreThemeSettings {
  themeId: string | null;
  themeMode: ThemeMode;
  accent: string;
  surface: SurfaceFinish;
  density: DensityMode;
  contrast: number;
}

export interface CorePreferences {
  uiFont: string;
  codeFont: string;
  uiFontSize: number;
  codeFontSize: number;
  translucentSidebar: boolean;
  chatWidth: number;
  chatDetail: ChatDetail;
  /** Small faces beside a chat, where messages of others came in. */
  chatSenders: boolean;
  openingAnimation: boolean;
  movingBackgrounds: boolean;
  telemetryEnabled: boolean;
  compactTabs: boolean;
}

export type GlobalSettings = CoreThemeSettings & CorePreferences & {
  custom: Record<string, SettingPrimitive>;
};

export type SettingPrimitive = string | number | boolean | null;

export type GlobalSettingKey = keyof GlobalSettings;

export type GlobalSettingsPatch = Partial<Omit<GlobalSettings, "custom">> & {
  custom?: Record<string, SettingPrimitive | undefined>;
};

export interface ProfileSettingsOverride {
  theme?: Partial<CoreThemeSettings>;
  preferences?: Partial<CorePreferences>;
  custom?: Record<string, SettingPrimitive>;
}

export interface ProfileSettingsPatch {
  theme?: Partial<CoreThemeSettings>;
  preferences?: Partial<CorePreferences>;
  custom?: Record<string, SettingPrimitive | undefined>;
}

export interface CoreProfile {
  id: string;
  name: string;
  description: string;
  theme: Partial<CoreThemeSettings>;
  preferences: Partial<CorePreferences>;
  custom: Record<string, SettingPrimitive>;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface ProfileCreateInput {
  id?: string;
  name: string;
  description?: string;
  theme?: Partial<CoreThemeSettings>;
  preferences?: Partial<CorePreferences>;
  custom?: Record<string, SettingPrimitive>;
}

export interface SettingsSnapshot {
  version: number;
  global: GlobalSettings;
  activeProfileId: string;
  profiles: CoreProfile[];
}

export interface EffectiveSettings {
  version: number;
  profileId: string;
  profileName: string;
  settings: GlobalSettings;
}

export const CORE_SETTINGS_SUBJECT = "core.settings";
export const CORE_SETTINGS_SCHEMA_SUBJECT = "core.settings.schema";
export const CORE_SETTINGS_SCHEMA_MUTATION_ID = "core.settings.schema.v1";
export const DEFAULT_PROFILE_ID = "default";
export const DEFAULT_PROFILE_NAME = "Default";

export const DEFAULT_THEME_SETTINGS: Readonly<CoreThemeSettings> = Object.freeze({
  themeId: "obsidian-deco",
  themeMode: "dark",
  accent: "#2563eb",
  surface: "glass",
  density: "comfortable",
  contrast: 60,
});

export const DEFAULT_PREFERENCES: Readonly<CorePreferences> = Object.freeze({
  uiFont: '"Google Sans Flex", "Google Sans Text", "Google Sans", Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif',
  codeFont: '"SFMono-Medium", "JetBrains Mono", Menlo, Monaco, Consolas, monospace',
  uiFontSize: 13,
  codeFontSize: 13,
  translucentSidebar: true,
  chatWidth: 760,
  chatDetail: "sleek",
  chatSenders: true,
  openingAnimation: true,
  movingBackgrounds: true,
  telemetryEnabled: false,
  compactTabs: false,
});

export function defaultGlobalSettings(): GlobalSettings {
  return {
    ...DEFAULT_THEME_SETTINGS,
    ...DEFAULT_PREFERENCES,
    custom: {},
  };
}

/** Bridge table declarations for core settings and profiles. */
export const coreSettingsTables = [
  {
    name: "core_settings",
    columns: [
      { name: "scope", type: "TEXT", notNull: true },
      { name: "key", type: "TEXT", notNull: true },
      { name: "value_json", type: "TEXT", notNull: true },
      { name: "updated_at_ms", type: "INTEGER", notNull: true },
    ],
    unique: [["scope", "key"]],
  },
  {
    name: "core_profiles",
    columns: [
      { name: "id", type: "TEXT", notNull: true },
      { name: "name", type: "TEXT", notNull: true },
      { name: "description", type: "TEXT", notNull: true, default: "" },
      { name: "theme_json", type: "TEXT", notNull: true, default: "{}" },
      { name: "preferences_json", type: "TEXT", notNull: true, default: "{}" },
      { name: "custom_json", type: "TEXT", notNull: true, default: "{}" },
      { name: "created_at_ms", type: "INTEGER", notNull: true },
      { name: "updated_at_ms", type: "INTEGER", notNull: true },
    ],
    unique: [["id"], ["name"]],
  },
  {
    name: "core_profile_state",
    columns: [
      { name: "singleton", type: "INTEGER", notNull: true },
      { name: "active_profile_id", type: "TEXT", notNull: true },
      { name: "updated_at_ms", type: "INTEGER", notNull: true },
    ],
    unique: [["singleton"]],
  },
] as const;

export type SettingsErrorKind =
  | "invalid_input"
  | "not_found"
  | "conflict"
  | "stale_revision"
  | "active_profile_delete"
  | "duplicate_name"
  | "duplicate_id"
  | "unavailable";

export class SettingsError extends Error {
  constructor(
    readonly kind: SettingsErrorKind,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "SettingsError";
  }
}

const THEME_MODES = new Set<ThemeMode>(["light", "dark", "system"]);
const SURFACE_FINISHES = new Set<SurfaceFinish>(["glass", "matte"]);
const DENSITY_MODES = new Set<DensityMode>(["comfortable", "compact"]);
const CHAT_DETAILS = new Set<ChatDetail>(["sleek", "detailed"]);
const CONTROL_CHARS = /[\p{Cc}\p{Cs}]/u;
const PROFILE_ID_PATTERN = /^[^\s\p{Cc}\p{Cs}][^\p{Cc}\p{Cs}]{0,126}[^\s\p{Cc}\p{Cs}]$|^[^\s\p{Cc}\p{Cs}]$/u;
const CUSTOM_KEY_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;

const THEME_KEYS = new Set<keyof CoreThemeSettings>([
  "themeId",
  "themeMode",
  "accent",
  "surface",
  "density",
  "contrast",
]);

const PREFERENCE_KEYS = new Set<keyof CorePreferences>([
  "uiFont",
  "codeFont",
  "uiFontSize",
  "codeFontSize",
  "translucentSidebar",
  "chatWidth",
  "chatDetail",
  "chatSenders",
  "openingAnimation",
  "movingBackgrounds",
  "telemetryEnabled",
  "compactTabs",
]);

export const ALL_GLOBAL_SETTING_KEYS: readonly GlobalSettingKey[] = [
  "themeId",
  "themeMode",
  "accent",
  "surface",
  "density",
  "contrast",
  "uiFont",
  "codeFont",
  "uiFontSize",
  "codeFontSize",
  "translucentSidebar",
  "chatWidth",
  "chatDetail",
  "chatSenders",
  "openingAnimation",
  "movingBackgrounds",
  "telemetryEnabled",
  "compactTabs",
  "custom",
];

function assertFiniteRange(name: string, value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw new SettingsError("invalid_input", `Setting '${name}' must be a number between ${min} and ${max}`);
  }
  return value;
}

function assertBoolean(name: string, value: unknown): boolean {
  if (typeof value !== "boolean") {
    throw new SettingsError("invalid_input", `Setting '${name}' must be a boolean`);
  }
  return value;
}

function assertNonEmptyLine(name: string, value: unknown, maxLen: number): string {
  if (typeof value !== "string") {
    throw new SettingsError("invalid_input", `Setting '${name}' must be a string`);
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen || CONTROL_CHARS.test(trimmed)) {
    throw new SettingsError("invalid_input", `Setting '${name}' is empty or contains invalid characters`);
  }
  return trimmed;
}

export function validateProfileId(id: unknown): string {
  if (typeof id !== "string" || !PROFILE_ID_PATTERN.test(id)) {
    throw new SettingsError(
      "invalid_input",
      "Profile id must be 1-128 valid non-control characters",
    );
  }
  return id;
}

export function validateProfileName(name: unknown): string {
  if (typeof name !== "string") {
    throw new SettingsError("invalid_input", "Profile name must be a string");
  }
  const trimmed = name.trim();
  if (!trimmed || Array.from(trimmed).length > 80 || CONTROL_CHARS.test(trimmed)) {
    throw new SettingsError("invalid_input", "Profile name must be 1-80 valid characters");
  }
  return trimmed;
}

export function validateProfileDescription(description: unknown): string {
  if (description === undefined || description === null) return "";
  if (typeof description !== "string" || Array.from(description).length > 400) {
    throw new SettingsError("invalid_input", "Profile description must be a string up to 400 characters");
  }
  const cleaned = description.replace(/[\n\t]/g, " ");
  if (CONTROL_CHARS.test(cleaned)) {
    throw new SettingsError("invalid_input", "Profile description contains invalid characters");
  }
  return description.trim();
}

export function validateSettingPrimitive(key: string, value: unknown): SettingPrimitive {
  if (
    value !== null &&
    typeof value !== "string" &&
    typeof value !== "boolean" &&
    !(typeof value === "number" && Number.isFinite(value))
  ) {
    throw new SettingsError("invalid_input", `Custom setting '${key}' must be a string, finite number, boolean, or null`);
  }
  return value;
}

export function validateCustomRecord(
  input: Record<string, SettingPrimitive | undefined>,
  allowUndefined = false,
): Record<string, SettingPrimitive | undefined> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new SettingsError("invalid_input", "Custom settings must be a plain object");
  }
  const out: Record<string, SettingPrimitive | undefined> = {};
  for (const [key, value] of Object.entries(input)) {
    if (!CUSTOM_KEY_PATTERN.test(key)) {
      throw new SettingsError("invalid_input", `Invalid custom setting key '${key}'`);
    }
    if (value === undefined) {
      if (allowUndefined) {
        out[key] = undefined;
      } else {
        throw new SettingsError("invalid_input", `Custom setting '${key}' cannot be undefined`);
      }
      continue;
    }
    out[key] = validateSettingPrimitive(key, value);
  }
  return out;
}

export function validateThemeField<K extends keyof CoreThemeSettings>(
  key: K,
  value: unknown,
): CoreThemeSettings[K] {
  switch (key) {
    case "themeId": {
      if (value === null) return null as CoreThemeSettings[K];
      return assertNonEmptyLine("themeId", value, 128) as CoreThemeSettings[K];
    }
    case "themeMode": {
      if (typeof value !== "string" || !THEME_MODES.has(value as ThemeMode)) {
        throw new SettingsError("invalid_input", "themeMode must be 'light', 'dark', or 'system'");
      }
      return value as CoreThemeSettings[K];
    }
    case "accent":
      return assertNonEmptyLine("accent", value, 64) as CoreThemeSettings[K];
    case "surface": {
      if (typeof value !== "string" || !SURFACE_FINISHES.has(value as SurfaceFinish)) {
        throw new SettingsError("invalid_input", "surface must be 'glass' or 'matte'");
      }
      return value as CoreThemeSettings[K];
    }
    case "density": {
      if (typeof value !== "string" || !DENSITY_MODES.has(value as DensityMode)) {
        throw new SettingsError("invalid_input", "density must be 'comfortable' or 'compact'");
      }
      return value as CoreThemeSettings[K];
    }
    case "contrast":
      return Math.round(assertFiniteRange("contrast", value, 0, 100)) as CoreThemeSettings[K];
    default:
      throw new SettingsError("invalid_input", `Unknown theme setting '${String(key)}'`);
  }
}

export function validatePreferenceField<K extends keyof CorePreferences>(
  key: K,
  value: unknown,
): CorePreferences[K] {
  switch (key) {
    case "uiFont":
      return assertNonEmptyLine("uiFont", value, 256) as CorePreferences[K];
    case "codeFont":
      return assertNonEmptyLine("codeFont", value, 256) as CorePreferences[K];
    case "uiFontSize":
      return assertFiniteRange("uiFontSize", value, 10, 28) as CorePreferences[K];
    case "codeFontSize":
      return assertFiniteRange("codeFontSize", value, 10, 28) as CorePreferences[K];
    case "translucentSidebar":
      return assertBoolean("translucentSidebar", value) as CorePreferences[K];
    case "chatWidth":
      return Math.round(assertFiniteRange("chatWidth", value, 480, 1600)) as CorePreferences[K];
    case "chatDetail": {
      if (typeof value !== "string" || !CHAT_DETAILS.has(value as ChatDetail)) {
        throw new SettingsError("invalid_input", "chatDetail must be 'sleek' or 'detailed'");
      }
      return value as CorePreferences[K];
    }
    case "chatSenders":
      return assertBoolean("chatSenders", value) as CorePreferences[K];
    case "openingAnimation":
      return assertBoolean("openingAnimation", value) as CorePreferences[K];
    case "movingBackgrounds":
      return assertBoolean("movingBackgrounds", value) as CorePreferences[K];
    case "telemetryEnabled":
      return assertBoolean("telemetryEnabled", value) as CorePreferences[K];
    case "compactTabs":
      return assertBoolean("compactTabs", value) as CorePreferences[K];
    default:
      throw new SettingsError("invalid_input", `Unknown preference setting '${String(key)}'`);
  }
}

export function validateThemePatch(patch: Partial<CoreThemeSettings>): Partial<CoreThemeSettings> {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw new SettingsError("invalid_input", "Theme patch must be a plain object");
  }
  const out: Partial<CoreThemeSettings> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (!THEME_KEYS.has(key as keyof CoreThemeSettings)) {
      throw new SettingsError("invalid_input", `Unknown theme setting '${key}'`);
    }
    const typedKey = key as keyof CoreThemeSettings;
    (out as Record<string, unknown>)[typedKey] = validateThemeField(typedKey, value);
  }
  return out;
}

export function validatePreferencesPatch(patch: Partial<CorePreferences>): Partial<CorePreferences> {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw new SettingsError("invalid_input", "Preferences patch must be a plain object");
  }
  const out: Partial<CorePreferences> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (!PREFERENCE_KEYS.has(key as keyof CorePreferences)) {
      throw new SettingsError("invalid_input", `Unknown preference setting '${key}'`);
    }
    const typedKey = key as keyof CorePreferences;
    (out as Record<string, unknown>)[typedKey] = validatePreferenceField(typedKey, value);
  }
  return out;
}

export function validateGlobalSettingValue<K extends GlobalSettingKey>(
  key: K,
  value: unknown,
): GlobalSettings[K] {
  if (key === "custom") {
    return validateCustomRecord(value as Record<string, SettingPrimitive>, false) as GlobalSettings[K];
  }
  if (THEME_KEYS.has(key as keyof CoreThemeSettings)) {
    return validateThemeField(key as keyof CoreThemeSettings, value) as GlobalSettings[K];
  }
  if (PREFERENCE_KEYS.has(key as keyof CorePreferences)) {
    return validatePreferenceField(key as keyof CorePreferences, value) as GlobalSettings[K];
  }
  throw new SettingsError("invalid_input", `Unknown global setting '${String(key)}'`);
}

export function validateGlobalPatch(patch: GlobalSettingsPatch): GlobalSettingsPatch {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw new SettingsError("invalid_input", "Settings patch must be a plain object");
  }
  const out: GlobalSettingsPatch = {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (key === "custom") {
      out.custom = validateCustomRecord(value as Record<string, SettingPrimitive | undefined>, true);
      continue;
    }
    if (THEME_KEYS.has(key as keyof CoreThemeSettings)) {
      const k = key as keyof CoreThemeSettings;
      (out as Record<string, unknown>)[k] = validateThemeField(k, value);
      continue;
    }
    if (PREFERENCE_KEYS.has(key as keyof CorePreferences)) {
      const k = key as keyof CorePreferences;
      (out as Record<string, unknown>)[k] = validatePreferenceField(k, value);
      continue;
    }
    throw new SettingsError("invalid_input", `Unknown global setting '${key}'`);
  }
  return out;
}

export function mergeEffectiveSettings(global: GlobalSettings, profile: CoreProfile): GlobalSettings {
  return {
    ...global,
    ...profile.theme,
    ...profile.preferences,
    custom: {
      ...global.custom,
      ...profile.custom,
    },
  };
}
