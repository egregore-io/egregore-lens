import type { ProfileMeta, ScaffoldProfileMeta } from "@/ports";
import { DEFAULT_SCAFFOLD_PROFILE_ID } from "./constants";
import type { ProfileDeleteRequest } from "./types";

function isProfileUiTraceEnabled(): boolean {
  try {
    if ((globalThis as { __LENS_PROFILE_TRACE__?: unknown }).__LENS_PROFILE_TRACE__ === true) {
      return true;
    }
    return typeof localStorage !== "undefined" && localStorage.getItem("lens:profile-trace") === "1";
  } catch {
    return false;
  }
}

export function profileUiTrace(
  event: string,
  fields: Record<string, unknown> = {},
) {
  if (!isProfileUiTraceEnabled()) return;
  console.debug("[profiles:trace]", event, fields);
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
