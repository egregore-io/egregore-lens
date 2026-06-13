import type {
  OverseerProfileMeta,
  ProfileBundle,
  ProfileMeta,
  ScaffoldProfileMeta,
  StoredCallMode,
} from "@/ports";
import { DEFAULT_SCAFFOLD_PROFILE_ID } from "./constants";

export function profileUiTrace(
  event: string,
  fields: Record<string, unknown> = {},
) {
  console.info("[profiles:trace]", event, fields);
}

export function effortRequiresReasoningModel(value: unknown) {
  return value !== "auto" && value !== "none" && value != null && value !== "";
}

export function formatScaffoldProfileName(profile: ScaffoldProfileMeta): string {
  const name = profile.name.trim();
  if (
    profile.id === DEFAULT_SCAFFOLD_PROFILE_ID ||
    name.toLowerCase() === "default"
  ) {
    return "Default scaffolds";
  }
  return name || profile.id;
}

export function getDraftOverseerProfileId(
  profile: ProfileBundle,
): string | null {
  const value = getDraftAuxiliaries(profile).overseer;
  return typeof value === "string" && value ? value : null;
}

export function getDraftAuxiliaries(
  profile: ProfileBundle,
): Record<string, string> {
  const topLevel = (profile as unknown as { auxiliaries?: unknown }).auxiliaries;
  const value =
    profile.agent_settings.auxiliaries ??
    (topLevel && typeof topLevel === "object" ? topLevel : null);
  if (Array.isArray(value)) {
    return Object.fromEntries(
      value
        .filter((item): item is string => typeof item === "string" && item.length > 0)
        .map((item) => [item, item]),
    );
  }
  if (!value || typeof value !== "object") return {};
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).filter(
      ([, item]) => typeof item === "string" && item,
    ),
  ) as Record<string, string>;
}

export function updateDraftAuxiliary(
  auxiliaries: Record<string, string>,
  kind: string,
  profileId: string | null,
): Record<string, string> {
  const next = { ...auxiliaries };
  if (profileId) {
    next[kind] = profileId;
  } else {
    delete next[kind];
  }
  return next;
}

export function formatOverseerProfileName(profile: OverseerProfileMeta): string {
  return profile.name.trim() || profile.id;
}

export function formatOverseerProfileSummary(
  profile: OverseerProfileMeta,
): string {
  const model = profile.provider || "inherits chat model";
  const awake = profile.first_wake || profile.overseer_awake || 2;
  const cadence = profile.cadence || profile.overseer_cadence || 5;
  const contextMode = profile.context_mode || "summary";
  const overseerMode = profile.overseer_mode || "wake";
  return `${model} · ${profile.reasoning_effort || "auto"} · ${contextMode}/${overseerMode} · first ${awake}, cadence ${cadence}`;
}

export function normalizeScaffoldProfileId(profileId?: string | null): string {
  if (!profileId) {
    return DEFAULT_SCAFFOLD_PROFILE_ID;
  }
  return profileId;
}

export function splitProviderId(value: string): [string, string] {
  const index = value.indexOf(":");
  if (index < 0) return [value, ""];
  return [value.slice(0, index), value.slice(index + 1)];
}

export function normalizeStoredCallMode(value: StoredCallMode): StoredCallMode {
  return value === "stream" || value === "astream" ? "stream" : "call";
}

export function exportProfileConfiguration(profile: ProfileBundle) {
  return {
    name: profile.name,
    provider: profile.provider,
    scaffold_profile_id: normalizeScaffoldProfileId(profile.scaffold_profile_id),
    instructions: profile.instructions,
    scaffolds: profile.scaffolds,
    scaffold_configs: profile.scaffold_configs,
    call_mode: normalizeStoredCallMode(profile.call_mode),
    agent_settings: profile.agent_settings,
  };
}

export function profileBundleFromSavedMeta(
  draft: ProfileBundle,
  saved: ProfileMeta,
): ProfileBundle {
  return {
    ...draft,
    id: saved.id,
    name: saved.name,
    provider: saved.provider,
    scaffold_profile_id: saved.scaffold_profile_id,
    scaffolds: saved.scaffolds,
    builtin: draft.builtin && draft.id === saved.id,
    created_at: saved.created_at,
    updated_at: saved.updated_at,
  };
}

export function upsertProfileMeta(
  profiles: ProfileMeta[],
  saved: ProfileMeta,
): ProfileMeta[] {
  const withoutSaved = profiles.filter((profile) => profile.id !== saved.id);
  return [saved, ...withoutSaved].sort((a, b) => b.updated_at - a.updated_at);
}

export function normalizeImportedProfile(
  raw: unknown,
  current: ProfileBundle,
  activeProfileId: string,
): ProfileBundle {
  if (!raw || typeof raw !== "object") {
    throw new Error("expected an object");
  }
  const input = raw as Record<string, unknown>;
  return {
    ...current,
    id: current.id || activeProfileId,
    name: typeof input.name === "string" ? input.name : current.name,
    provider: typeof input.provider === "string" ? input.provider : current.provider,
    scaffold_profile_id:
      typeof input.scaffold_profile_id === "string"
        ? normalizeScaffoldProfileId(input.scaffold_profile_id)
        : current.scaffold_profile_id,
    instructions:
      typeof input.instructions === "string"
        ? input.instructions
        : current.instructions,
    scaffolds: Array.isArray(input.scaffolds)
      ? input.scaffolds.filter((item): item is string => typeof item === "string")
      : current.scaffolds,
    scaffold_configs: isRecord(input.scaffold_configs)
      ? normalizeScaffoldConfigs(input.scaffold_configs)
      : current.scaffold_configs,
    call_mode:
      input.call_mode === "stream" || input.call_mode === "astream"
        ? "stream"
        : "call",
    agent_settings: isRecord(input.agent_settings)
      ? { ...input.agent_settings }
      : current.agent_settings,
  };
}

function normalizeScaffoldConfigs(
  raw: Record<string, unknown>,
): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (isRecord(value)) out[key] = { ...value };
  }
  return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
