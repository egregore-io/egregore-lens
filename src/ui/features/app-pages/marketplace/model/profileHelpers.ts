import type { ProfileMeta, ScaffoldProfileMeta } from "@/ports";
import { DEFAULT_SCAFFOLD_PROFILE_ID } from "./constants";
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
