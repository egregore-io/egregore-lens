import type {
  ActiveProfileResult,
  OverseerProfileBundle,
  OverseerProfileMeta,
  ProfileMeta,
  ScaffoldProfileMeta,
} from "@/ports";
import {
  DEFAULT_OVERSEER_FIRST_WAKE_INGRESS_TEMPLATE,
  DEFAULT_OVERSEER_INTROSPECTION_REQUEST_TEMPLATE,
  DEFAULT_OVERSEER_PROFILE_ID,
  DEFAULT_OVERSEER_RECURRING_WAKE_INGRESS_TEMPLATE,
  DEFAULT_OVERSEER_WAKE_INGRESS_TEMPLATE,
  DEFAULT_SCAFFOLD_PROFILE_ID,
} from "./constants";
import type { ProfileDeleteRequest } from "./types";

export function profileUiTrace(
  event: string,
  fields: Record<string, unknown> = {},
) {
  console.info("[profiles:trace]", event, fields);
}

export function deleteRequestLabel(request: ProfileDeleteRequest): string {
  const name = request.profile.name || "profile";
  if (request.kind === "agent") return `Egregore profile "${name}"`;
  if (request.kind === "overseer") return `Overseer profile "${name}"`;
  return `scaffold profile "${name}"`;
}

export function isDefaultAgentProfile(profile: ProfileMeta): boolean {
  return (
    profile.id === "default" ||
    profile.name.trim().toLowerCase() === "default"
  );
}

export function isDefaultScaffoldProfile(profile: ScaffoldProfileMeta): boolean {
  return (
    profile.id === DEFAULT_SCAFFOLD_PROFILE_ID ||
    profile.name.trim().toLowerCase() === "default"
  );
}

export function isDefaultOverseerProfile(
  profile: OverseerProfileBundle | OverseerProfileMeta,
): boolean {
  return (
    profile.builtin ||
    profile.id === DEFAULT_OVERSEER_PROFILE_ID ||
    profile.name.trim().toLowerCase() === "default"
  );
}

export function isOverseerEnabled(activeProfile: ActiveProfileResult | null): boolean {
  const settings = activeProfile?.bundle.agent_settings;
  if (!settings) return false;
  return Boolean(getAuxiliaryRefs(settings).overseer);
}

export function getActiveOverseerProfileId(
  activeProfile: ActiveProfileResult | null,
): string | null {
  const value = getAuxiliaryRefs(activeProfile?.bundle.agent_settings).overseer;
  return typeof value === "string" && value ? value : null;
}

export function getAuxiliaryRefs(
  settings: Record<string, unknown> | undefined,
): Record<string, string> {
  const value = settings?.auxiliaries;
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

export function currentOverseerProfileFromActive(
  activeProfile: ActiveProfileResult | null,
  fallback: OverseerProfileBundle,
): OverseerProfileBundle {
  return {
    ...fallback,
    id: getActiveOverseerProfileId(activeProfile) ?? fallback.id,
    name: fallback.name,
    provider: fallback.provider,
    reasoning_effort: fallback.reasoning_effort ?? "auto",
    context_mode: fallback.context_mode ?? "summary",
    overseer_mode: fallback.overseer_mode ?? "wake",
    concurrency: fallback.concurrency ?? "concurrent",
    first_wake: fallback.first_wake ?? fallback.overseer_awake ?? 2,
    cadence: fallback.cadence ?? fallback.overseer_cadence ?? 5,
    max_tool_failures: fallback.max_tool_failures ?? null,
    consecutive_tool_failures: fallback.consecutive_tool_failures ?? null,
    overseer_awake: fallback.first_wake ?? fallback.overseer_awake ?? 2,
    overseer_cadence: fallback.cadence ?? fallback.overseer_cadence ?? 5,
    overseer_token_threshold: fallback.overseer_token_threshold ?? null,
    system_message: fallback.system_message ?? "",
    wake_ingress_template:
      fallback.wake_ingress_template ?? DEFAULT_OVERSEER_WAKE_INGRESS_TEMPLATE,
    first_wake_ingress_template:
      fallback.first_wake_ingress_template ??
      fallback.wake_ingress_template ??
      DEFAULT_OVERSEER_FIRST_WAKE_INGRESS_TEMPLATE,
    recurring_wake_ingress_template:
      fallback.recurring_wake_ingress_template ??
      fallback.wake_ingress_template ??
      DEFAULT_OVERSEER_RECURRING_WAKE_INGRESS_TEMPLATE,
    introspection_request_template:
      fallback.introspection_request_template ??
      DEFAULT_OVERSEER_INTROSPECTION_REQUEST_TEMPLATE,
    prompt_path: fallback.prompt_path,
    private_scaffold_profile_id: fallback.private_scaffold_profile_id,
    builtin: false,
  };
}
