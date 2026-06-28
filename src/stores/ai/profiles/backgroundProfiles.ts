import type { ProfileOrigin } from "@/runtime/types/profiles";

/**
 * Background / system profiles are owned by extensions or the runtime, not the
 * user, and must never appear in the user-facing profile picker:
 *
 *   - `lens-`-prefixed built-ins   (e.g. the Action Board assistant)
 *   - `:`-namespaced ids           (`project-concierge:<id>`, `current:<session>`)
 *
 * The source of truth is the typed `origin` provenance carried on each profile
 * (mirrors the backend `resolve_profile_origin`). This id heuristic is only the
 * fallback for legacy profiles written before provenance existed.
 */
export function isBackgroundProfileId(profileId: string): boolean {
  return profileId.startsWith("lens-") || profileId.includes(":");
}

/** True when a profile is machine-owned, so not user-selectable. */
export function isBackgroundProfile(profile: {
  id: string;
  origin?: ProfileOrigin | null;
}): boolean {
  if (profile.origin) return profile.origin !== "user";
  return isBackgroundProfileId(profile.id);
}

/** Drop background/system profiles, keeping only user-selectable ones. */
export function selectableProfiles<
  T extends { id: string; origin?: ProfileOrigin | null },
>(profiles: readonly T[]): T[] {
  return profiles.filter((profile) => !isBackgroundProfile(profile));
}
