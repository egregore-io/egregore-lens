import type {
  ActiveProfileResult,
  ActiveScaffoldProfileResult,
  AgentMeta,
  OverseerProfileBundle,
  OverseerProfileBundleInput,
  OverseerProfileMeta,
  OverseerTemplateVariable,
  OverseerTemplateVariablesResult,
  ProfileBundle,
  ProfileBundleInput,
  ProfileListResult,
  ProfileManagerSnapshotResult,
  ProfileMeta,
  ScaffoldProfileBundle,
  ScaffoldProfileBundleInput,
  ScaffoldProfileMeta,
  ScaffoldField,
  ScaffoldSchema,
  StoredCallMode,
  ProviderListResult,
} from "@/transport/bridge/profileBridge";

export type {
  ActiveProfileResult,
  ActiveScaffoldProfileResult,
  AgentMeta,
  OverseerProfileBundle,
  OverseerProfileBundleInput,
  OverseerProfileMeta,
  OverseerTemplateVariable,
  OverseerTemplateVariablesResult,
  ProfileBundle,
  ProfileBundleInput,
  ProfileListResult,
  ProfileManagerSnapshotResult,
  ProfileMeta,
  ProviderListResult,
  ScaffoldField,
  ScaffoldProfileBundle,
  ScaffoldProfileBundleInput,
  ScaffoldProfileMeta,
  ScaffoldSchema,
  StoredCallMode,
};

export type ProfileManagerPort = {
  applyOverseerProfile(
    profileId: string,
    targetProfileId?: string | null,
  ): Promise<ActiveProfileResult>;
  deleteOverseerProfile(profileId: string): Promise<boolean>;
  deleteProfile(profileId: string): Promise<boolean>;
  deleteScaffoldProfile(profileId: string): Promise<boolean>;
  getActiveProfile(): Promise<ActiveProfileResult>;
  getOverseerProfile(profileId: string): Promise<OverseerProfileBundle>;
  getOverseerTemplateVariables(): Promise<OverseerTemplateVariablesResult>;
  getProfile(profileId: string): Promise<ProfileBundle>;
  getProfileManagerSnapshot(): Promise<ProfileManagerSnapshotResult>;
  getScaffoldProfile(profileId: string): Promise<ScaffoldProfileBundle>;
  listProfiles(): Promise<ProfileListResult>;
  listProviders(): Promise<ProviderListResult>;
  saveCurrentOverseerProfileBundle(
    bundle: OverseerProfileBundleInput,
  ): Promise<ActiveProfileResult>;
  saveCurrentProfileBundle(
    bundle: ProfileBundleInput,
  ): Promise<ActiveProfileResult>;
  saveCurrentScaffoldProfileBundle(
    bundle: ScaffoldProfileBundleInput,
  ): Promise<ActiveScaffoldProfileResult>;
  saveOverseerProfileBundle(
    bundle: OverseerProfileBundleInput,
  ): Promise<OverseerProfileMeta>;
  saveProfileBundle(bundle: ProfileBundleInput): Promise<ProfileMeta>;
  saveScaffoldProfileBundle(
    bundle: ScaffoldProfileBundleInput,
  ): Promise<ScaffoldProfileMeta>;
};
