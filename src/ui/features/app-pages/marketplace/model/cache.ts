import type {
  ActiveProfileResult,
  ProfileMeta,
  ScaffoldProfileBundle,
  ScaffoldProfileMeta,
  ScaffoldSchema,
} from "@/ports";
import type { ScaffoldInfo } from "@/lib/types";

// Module-level cache of the marketplace snapshot. Profiles and Scaffolds are the SAME
// MarketplacePage opened as two separate page surfaces, so switching between them remounts the
// page — and without this cache each remount re-runs the heavy get_profile_manager_snapshot()
// from a blank loading state. The model seeds its initial state from here so the switch paints
// instantly, then refreshes silently in the background. (Mirrors settings/profile/cache.ts.)
export interface MarketplaceSnapshotCache {
  activeProfile: ActiveProfileResult | null;
  agentProfiles: ProfileMeta[];
  scaffoldProfiles: ScaffoldProfileMeta[];
  scaffolds: ScaffoldInfo[];
  schemas: ScaffoldSchema[];
}

let snapshotCache: MarketplaceSnapshotCache | null = null;
const selectedScaffoldProfileById = new Map<string, ScaffoldProfileBundle>();

export function readMarketplaceCache(): MarketplaceSnapshotCache | null {
  return snapshotCache;
}

export function writeMarketplaceCache(next: MarketplaceSnapshotCache): void {
  snapshotCache = next;
}

export function readCachedScaffoldProfile(
  id: string,
): ScaffoldProfileBundle | null {
  return selectedScaffoldProfileById.get(id) ?? null;
}

export function writeCachedScaffoldProfile(
  id: string,
  bundle: ScaffoldProfileBundle,
): void {
  selectedScaffoldProfileById.set(id, bundle);
}
