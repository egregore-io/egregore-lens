import type { ActiveProfileResult, ProfileMeta } from "@/transport/bridge/profileBridge";

export type { ActiveProfileResult, ProfileMeta };

export type ProfilePort = {
  readonly activeProfile: ActiveProfileResult | null;
  readonly profiles: ProfileMeta[];
  refreshProfiles(): Promise<void>;
  switchProfile(profileId: string): Promise<void>;
};
