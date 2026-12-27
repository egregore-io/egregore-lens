import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  CORE_SETTINGS_SUBJECT,
  DEFAULT_PROFILE_ID,
  type CorePreferences,
  type CoreProfile,
  type CoreThemeSettings,
  type GlobalSettingKey,
  type GlobalSettingsPatch,
  type SettingPrimitive,
} from "@/settings/core/schema";
import {
  upsertActiveProfileOp,
  upsertGlobalKeyOp,
  upsertProfileOp,
} from "@/settings/core/store";
import type { LensStoreTransport, LensWriteOp } from "@/threads/storage/transport";
import {
  fingerprintParts,
  runCoreTakeover,
  type CoreTakeoverReport,
  type LegacyTakeoverKind,
  type UnreadableLegacyItem,
} from "./coreTakeover";

/**
 * Field-name matcher for sensitive credentials that must NEVER enter the core
 * settings store or cross the bridge.
 */
const SECRET_FIELD_PATTERN =
  /(^|[_.-])(api[_-]?key|secret|password|passwd|pwd|credential|credentials|auth|oauth|bearer|jwt|cookie|cookies|login|logins|account[_-]?email|user[_-]?email|access[_-]?key|refresh[_-]?key|private[_-]?key|client[_-]?secret|signing[_-]?key|session[_-]?key|token|tokens)($|[_.-])/i;

export function isSecretSettingField(fieldName: string): boolean {
  const normalized = fieldName.trim().replace(/([a-z0-9])([A-Z])/g, "$1_$2");
  return SECRET_FIELD_PATTERN.test(normalized);
}

export interface LegacyProfileEntry {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly theme: Partial<CoreThemeSettings>;
  readonly preferences: Partial<CorePreferences>;
  readonly custom: Record<string, SettingPrimitive>;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface LegacySettingsBundle {
  readonly stateFound: boolean;
  readonly globalPatch: GlobalSettingsPatch;
  readonly profiles: readonly LegacyProfileEntry[];
  readonly activeProfileId: string | null;
  readonly skippedSecretFields: readonly string[];
}

export interface LegacySettingsTakeoverReport {
  readonly status: CoreTakeoverReport["status"];
  readonly stateFound: boolean;
  readonly profilesScanned: number;
  readonly profilesImported: number;
  readonly unreadable: readonly UnreadableLegacyItem[];
  readonly notice: string | null;
  readonly activeProfileRestored: string | null;
  readonly fingerprint: string;
  /** Names only — values are never read into the store or included in reports. */
  readonly skippedSecretFields: readonly string[];
}

function readJsonStrict(
  filePath: string,
): { exists: false } | { exists: true; ok: true; value: Record<string, unknown>; raw: string } | { exists: true; ok: false; reason: string } {
  if (!existsSync(filePath)) return { exists: false };
  try {
    const raw = readFileSync(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return { exists: true, ok: true, value: parsed as Record<string, unknown>, raw };
    }
    return { exists: true, ok: false, reason: "not_an_object" };
  } catch {
    return { exists: true, ok: false, reason: "invalid_json" };
  }
}

function collectSecretFields(obj: unknown, prefix: string, out: Set<string>): void {
  if (!obj || typeof obj !== "object") return;
  if (Array.isArray(obj)) {
    for (const item of obj) collectSecretFields(item, prefix, out);
    return;
  }
  for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
    const fullName = prefix ? `${prefix}.${key}` : key;
    if (isSecretSettingField(key)) {
      out.add(fullName);
      continue;
    }
    if (value && typeof value === "object") {
      collectSecretFields(value, fullName, out);
    }
  }
}

function extractSafeCustomPrimitives(
  obj: Record<string, unknown> | null,
  prefix: string,
  skippedSecrets: Set<string>,
): Record<string, SettingPrimitive> {
  const custom: Record<string, SettingPrimitive> = {};
  if (!obj) return custom;
  for (const [key, value] of Object.entries(obj)) {
    const fullName = prefix ? `${prefix}.${key}` : key;
    if (isSecretSettingField(key)) {
      skippedSecrets.add(fullName);
      continue;
    }
    if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean" ||
      value === null
    ) {
      if (typeof value === "number" && !Number.isFinite(value)) continue;
      if (typeof value === "string" && value.length > 512) continue;
      custom[key] = value;
    } else if (value && typeof value === "object") {
      collectSecretFields(value, fullName, skippedSecrets);
    }
  }
  return custom;
}

export function extractSafeThemePatch(
  raw: Record<string, unknown> | null,
  skippedSecrets: Set<string>,
): Partial<CoreThemeSettings> {
  if (!raw) return {};
  const patch: Partial<CoreThemeSettings> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (isSecretSettingField(key)) {
      skippedSecrets.add(`theme.${key}`);
      continue;
    }
    if (key === "themeId" && (typeof value === "string" || value === null)) {
      patch.themeId = value;
    } else if (key === "themeMode" && (value === "light" || value === "dark" || value === "system")) {
      patch.themeMode = value;
    } else if (key === "accent" && typeof value === "string" && value.trim()) {
      patch.accent = value.trim();
    } else if (key === "surface" && (value === "glass" || value === "matte")) {
      patch.surface = value;
    } else if (key === "density" && (value === "comfortable" || value === "compact")) {
      patch.density = value;
    } else if (key === "contrast" && typeof value === "number" && Number.isFinite(value)) {
      patch.contrast = Math.max(0, Math.min(100, Math.round(value)));
    }
  }
  return patch;
}

export function extractSafePreferencesPatch(
  raw: Record<string, unknown> | null,
  skippedSecrets: Set<string>,
): Partial<CorePreferences> {
  if (!raw) return {};
  const patch: Partial<CorePreferences> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (isSecretSettingField(key)) {
      skippedSecrets.add(`preferences.${key}`);
      continue;
    }
    if (key === "uiFont" && typeof value === "string" && value.trim()) patch.uiFont = value.trim();
    else if (key === "codeFont" && typeof value === "string" && value.trim()) patch.codeFont = value.trim();
    else if (key === "uiFontSize" && typeof value === "number" && Number.isFinite(value) && value >= 10 && value <= 28) patch.uiFontSize = value;
    else if (key === "codeFontSize" && typeof value === "number" && Number.isFinite(value) && value >= 10 && value <= 28) patch.codeFontSize = value;
    else if (key === "translucentSidebar" && typeof value === "boolean") patch.translucentSidebar = value;
    else if (key === "chatWidth" && typeof value === "number" && Number.isFinite(value) && value >= 480 && value <= 1600) patch.chatWidth = Math.round(value);
    else if (key === "chatDetail" && (value === "sleek" || value === "detailed")) patch.chatDetail = value;
    else if (key === "openingAnimation" && typeof value === "boolean") patch.openingAnimation = value;
    else if (key === "movingBackgrounds" && typeof value === "boolean") patch.movingBackgrounds = value;
    else if (key === "telemetryEnabled" && typeof value === "boolean") patch.telemetryEnabled = value;
    else if (key === "compactTabs" && typeof value === "boolean") patch.compactTabs = value;
  }
  return patch;
}

function readLegacySettingsBundle(dataHome: string): {
  found: boolean;
  fingerprint: string;
  data: LegacySettingsBundle;
  unreadable: UnreadableLegacyItem[];
} {
  const skippedSecrets = new Set<string>();
  const unreadable: UnreadableLegacyItem[] = [];
  const fpParts: string[] = [];

  const statePath = path.join(dataHome, "state.json");
  const stateRes = readJsonStrict(statePath);
  let state: Record<string, unknown> | null = null;
  let stateFound = false;

  if (stateRes.exists) {
    stateFound = true;
    if (stateRes.ok) {
      state = stateRes.value;
      collectSecretFields(state, "state", skippedSecrets);
    } else {
      unreadable.push({ id: "state.json", reason: stateRes.reason });
    }
  }

  const globalPatch: GlobalSettingsPatch = state
    ? {
        ...extractSafeThemePatch(
          (state.theme && typeof state.theme === "object" ? state.theme : state) as Record<string, unknown>,
          skippedSecrets,
        ),
        ...extractSafePreferencesPatch(
          (state.preferences && typeof state.preferences === "object"
            ? state.preferences
            : state) as Record<string, unknown>,
          skippedSecrets,
        ),
      }
    : {};

  const activeProfileId =
    state && typeof state.active_profile_id === "string" && state.active_profile_id.trim()
      ? state.active_profile_id.trim()
      : state && typeof state.activeProfileId === "string" && state.activeProfileId.trim()
        ? state.activeProfileId.trim()
        : null;

  if (stateFound) {
    fpParts.push(`state:${JSON.stringify({ globalPatch, activeProfileId })}`);
  }

  const profiles: LegacyProfileEntry[] = [];
  const profilesDir = path.join(dataHome, "profiles");
  if (existsSync(profilesDir)) {
    let entries: string[] = [];
    try {
      entries = readdirSync(profilesDir).sort();
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      const profileJsonPath = path.join(profilesDir, entry, "profile.json");
      const res = readJsonStrict(profileJsonPath);
      if (!res.exists) continue;
      if (!res.ok) {
        unreadable.push({ id: entry, reason: res.reason });
        fpParts.push(`profile-bad:${entry}:${res.reason}`);
        continue;
      }
      const raw = res.value;
      collectSecretFields(raw, `profiles.${entry}`, skippedSecrets);
      const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : entry;
      const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : id;
      const description = typeof raw.description === "string" ? raw.description.slice(0, 400) : "";
      const theme = extractSafeThemePatch(
        raw.theme && typeof raw.theme === "object" ? (raw.theme as Record<string, unknown>) : null,
        skippedSecrets,
      );
      const preferences = extractSafePreferencesPatch(
        raw.preferences && typeof raw.preferences === "object"
          ? (raw.preferences as Record<string, unknown>)
          : null,
        skippedSecrets,
      );
      const custom = extractSafeCustomPrimitives(
        raw.agent_settings && typeof raw.agent_settings === "object" && !Array.isArray(raw.agent_settings)
          ? (raw.agent_settings as Record<string, unknown>)
          : null,
        `profiles.${id}.agent_settings`,
        skippedSecrets,
      );
      if (typeof raw.provider === "string" && raw.provider.trim() && !isSecretSettingField("provider")) {
        custom.provider = raw.provider.trim();
      }
      if (typeof raw.model === "string" && raw.model.trim() && !isSecretSettingField("model")) {
        custom.model = raw.model.trim();
      }
      const createdAtMs =
        typeof raw.created_at === "number" && Number.isFinite(raw.created_at) ? raw.created_at : 0;
      const updatedAtMs =
        typeof raw.updated_at === "number" && Number.isFinite(raw.updated_at) ? raw.updated_at : createdAtMs;

      const entryObj: LegacyProfileEntry = {
        id,
        name,
        description,
        theme,
        preferences,
        custom,
        createdAtMs,
        updatedAtMs,
      };
      profiles.push(entryObj);
      fpParts.push(`profile:${JSON.stringify(entryObj)}`);
    }
  }

  const found = stateFound || profiles.length > 0 || unreadable.length > 0;
  return {
    found,
    fingerprint: found ? fingerprintParts(fpParts) : "",
    data: {
      stateFound,
      globalPatch,
      profiles,
      activeProfileId,
      skippedSecretFields: Array.from(skippedSecrets).sort(),
    },
    unreadable,
  };
}

export const legacySettingsTakeoverKind: LegacyTakeoverKind<LegacySettingsBundle> = {
  kind: "settings",
  subject: CORE_SETTINGS_SUBJECT,
  readLegacy(dataHome: string) {
    return readLegacySettingsBundle(dataHome);
  },
  toOps(bundle, { nowMs }) {
    const ops: LensWriteOp[] = [];
    for (const [key, value] of Object.entries(bundle.globalPatch)) {
      if (value === undefined) continue;
      ops.push(upsertGlobalKeyOp(key as GlobalSettingKey, value, nowMs));
    }

    const importedIds = new Set<string>();
    for (const p of bundle.profiles) {
      const profile: CoreProfile = {
        id: p.id,
        name: p.name,
        description: p.description,
        theme: p.theme,
        preferences: p.preferences,
        custom: p.custom,
        createdAtMs: p.createdAtMs > 0 ? p.createdAtMs : nowMs,
        updatedAtMs: p.updatedAtMs > 0 ? p.updatedAtMs : nowMs,
      };
      ops.push(upsertProfileOp(profile));
      importedIds.add(p.id);
    }

    if (bundle.activeProfileId && importedIds.has(bundle.activeProfileId)) {
      ops.push(upsertActiveProfileOp(bundle.activeProfileId, nowMs));
    } else if (bundle.profiles.length > 0 && !importedIds.has(DEFAULT_PROFILE_ID)) {
      // Keep the first Default-named profile active if no explicit activeProfileId matched.
      const defaultNamed = bundle.profiles.find((p) => p.name.toLowerCase() === "default");
      if (defaultNamed) {
        ops.push(upsertActiveProfileOp(defaultNamed.id, nowMs));
      }
    }

    return { ops, importedCount: bundle.profiles.length };
  },
};

/**
 * Atomic single-batch takeover of legacy settings & profiles into `lens.db` via `runCoreTakeover`.
 * Never writes marker files or touches legacy files; secrets are strictly skipped.
 */
export async function takeoverLegacySettings(
  dataHome: string,
  transport: LensStoreTransport,
): Promise<LegacySettingsTakeoverReport> {
  let capturedBundle: LegacySettingsBundle | null = null;
  const wrappedSpec: LegacyTakeoverKind<LegacySettingsBundle> = {
    kind: legacySettingsTakeoverKind.kind,
    subject: legacySettingsTakeoverKind.subject,
    readLegacy(home) {
      const res = readLegacySettingsBundle(home);
      capturedBundle = res.data;
      return res;
    },
    toOps: legacySettingsTakeoverKind.toOps,
  };

  const report = await runCoreTakeover(transport, dataHome, wrappedSpec);
  const bundle = capturedBundle as LegacySettingsBundle | null;
  const activeRestored =
    report.status === "imported" || report.status === "resynced"
      ? bundle?.activeProfileId && bundle.profiles.some((p) => p.id === bundle.activeProfileId)
        ? bundle.activeProfileId
        : null
      : null;

  return {
    status: report.status,
    stateFound: bundle?.stateFound ?? false,
    profilesScanned: bundle?.profiles.length ?? 0,
    profilesImported: report.importedCount,
    unreadable: report.unreadable,
    notice: report.notice,
    activeProfileRestored: activeRestored,
    fingerprint: report.fingerprint,
    skippedSecretFields: bundle?.skippedSecretFields ?? [],
  };
}

export interface WindowLookSnapshot {
  readonly themeId?: string | null;
  readonly appearance?: Record<string, unknown> | null;
}

/**
 * Atomic single-batch takeover of the window's `localStorage` look (`themeId` + appearance knobs)
 * via the exact same `runCoreTakeover` + `core_takeover_marks(kind="look")` mechanism.
 * Fingerprint-gated: if the person rolled back to today's Lens, changed their look there, and came
 * forward again, the fingerprint differs and the new look wins.
 */
export async function takeoverWindowLook(
  transport: LensStoreTransport,
  look: WindowLookSnapshot,
): Promise<CoreTakeoverReport> {
  const skippedSecrets = new Set<string>();
  const raw: Record<string, unknown> = {
    ...(look.appearance && typeof look.appearance === "object" ? look.appearance : {}),
    ...(look.themeId !== undefined ? { themeId: look.themeId } : {}),
  };
  const patch: GlobalSettingsPatch = {
    ...extractSafeThemePatch(raw, skippedSecrets),
    ...extractSafePreferencesPatch(raw, skippedSecrets),
  };
  const entries = Object.entries(patch).filter(([, v]) => v !== undefined);
  const spec: LegacyTakeoverKind<GlobalSettingsPatch> = {
    kind: "look",
    subject: CORE_SETTINGS_SUBJECT,
    readLegacy() {
      if (entries.length === 0) {
        return { found: false, fingerprint: "", data: {}, unreadable: [] };
      }
      const canonical = Object.fromEntries(entries.sort(([a], [b]) => a.localeCompare(b)));
      return {
        found: true,
        fingerprint: fingerprintParts([JSON.stringify(canonical)]),
        data: canonical as GlobalSettingsPatch,
        unreadable: [],
      };
    },
    toOps(data, { nowMs }) {
      const ops: LensWriteOp[] = [];
      for (const [key, value] of Object.entries(data)) {
        if (value === undefined) continue;
        ops.push(upsertGlobalKeyOp(key as GlobalSettingKey, value, nowMs));
      }
      return { ops, importedCount: ops.length };
    },
  };
  return runCoreTakeover(transport, "", spec);
}
