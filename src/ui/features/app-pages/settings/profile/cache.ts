import type {
  ProfileBundle,
  ProfileMeta,
  ScaffoldProfileMeta,
} from "@/ports";
import type { ProviderGroup } from "@/lib/types";
import { EMPTY_PROFILE_BUNDLE } from "./constants";

type AgentProfileSnapshot = {
  active: {
    bundle: ProfileBundle;
    profile_id: string;
  };
  profiles: ProfileMeta[];
  provider_groups: ProviderGroup[];
  scaffold_profiles: ScaffoldProfileMeta[];
};

let cachedAgentProfileBundle: ProfileBundle | null = null;
let cachedAgentProfileId = "";
let cachedProfilePresets: ProfileMeta[] = [];
let cachedProviderGroups: ProviderGroup[] = [];
let cachedScaffoldProfiles: ScaffoldProfileMeta[] = [];

export function readAgentProfileCache() {
  return {
    activeBundle: cachedAgentProfileBundle,
    activeProfileId: cachedAgentProfileId,
    initialBundle: cachedAgentProfileBundle ?? EMPTY_PROFILE_BUNDLE,
    profilePresets: cachedProfilePresets,
    providerGroups: cachedProviderGroups,
    scaffoldProfiles: cachedScaffoldProfiles,
  };
}

export function writeAgentProfileSnapshotCache(snapshot: AgentProfileSnapshot) {
  cachedAgentProfileBundle = snapshot.active.bundle;
  cachedAgentProfileId = snapshot.active.profile_id;
  cachedProfilePresets = snapshot.profiles;
  cachedProviderGroups = snapshot.provider_groups;
  cachedScaffoldProfiles = snapshot.scaffold_profiles;
}

export function writeCachedProfilePresets(profiles: ProfileMeta[]) {
  cachedProfilePresets = profiles;
}
