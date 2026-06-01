import {
  Eye,
  Network,
  Wrench,
} from "lucide-react";
import { ProviderLogo } from "@/ui/components/ProviderLogo";
import type {
  ActiveProfileResult,
  ProfileMeta,
  ScaffoldProfileMeta,
} from "@/ports";
import { CatalogRow } from "../MarketplaceScaffoldViews";
import {
  CatalogSection,
  CurrentProfileSection,
  EgregoreLogo,
  ProfileCatalogRow,
  SectionPlusButton,
} from "./CatalogWidgets";
import {
  isDefaultAgentProfile,
  isDefaultScaffoldProfile,
} from "./model/profileHelpers";

export function ProfilesCatalog({
  activeProfile,
  activeScaffoldProfileId,
  creatingAgent,
  creatingScaffold,
  deletingProfileId,
  loading,
  onCreateAgent,
  onCreateScaffoldProfile,
  onDeleteAgent,
  onDeleteScaffoldProfile,
  onOpenCurrentAgent,
  onOpenAgent,
  onOpenAuxiliaries,
  onOpenScaffoldProfile,
  onSwitchAgent,
  overseerEnabled,
  profileByScaffoldProfileId,
  profiles,
  scaffoldProfiles,
  switchingProfileId,
}: {
  activeProfile: ActiveProfileResult | null;
  activeScaffoldProfileId: string;
  creatingAgent: boolean;
  creatingScaffold: boolean;
  deletingProfileId: string | null;
  loading: boolean;
  onCreateAgent: () => void;
  onCreateScaffoldProfile: () => void;
  onDeleteAgent: (profile: ProfileMeta) => void;
  onDeleteScaffoldProfile: (profile: ScaffoldProfileMeta) => void;
  onOpenCurrentAgent: () => void;
  onOpenAgent: (profileId: string) => void;
  onOpenAuxiliaries: () => void;
  onOpenScaffoldProfile: (profileId: string) => void;
  onSwitchAgent: (profileId: string) => void;
  overseerEnabled: boolean;
  profileByScaffoldProfileId: Map<string, string[]>;
  profiles: ProfileMeta[];
  scaffoldProfiles: ScaffoldProfileMeta[];
  switchingProfileId: string | null;
}) {
  const profileIds = new Set(profiles.map((profile) => profile.id));
  const matchedProfileId =
    activeProfile?.matched_profile_id &&
    profileIds.has(activeProfile.matched_profile_id)
      ? activeProfile.matched_profile_id
      : null;
  const savedActiveProfileId =
    matchedProfileId ||
    (activeProfile && profileIds.has(activeProfile.profile_id)
      ? activeProfile.profile_id
      : null);
  const hiddenActiveProfileIds = new Set(
    [savedActiveProfileId, activeProfile?.profile_id].filter(Boolean) as string[],
  );
  const visibleProfiles = profiles.filter(
    (profile) => !hiddenActiveProfileIds.has(profile.id),
  );

  return (
    <>
      <h1 className="mb-7 text-center text-2xl font-medium">Profiles</h1>

      {activeProfile ? (
        <CurrentProfileSection
          activeProfile={activeProfile}
          isCustom={!savedActiveProfileId}
          onOpen={onOpenCurrentAgent}
        />
      ) : null}

      <CatalogSection
        title="Egregore profiles"
        icon={<EgregoreLogo small />}
        headingClassName="text-base"
        action={
          <SectionPlusButton
            ariaLabel="Add Egregore profile"
            loading={creatingAgent}
            onClick={onCreateAgent}
          />
        }
      >
        {loading && profiles.length === 0 ? (
          <div className="px-2 py-8 text-sm text-muted-foreground">
            Loading profiles...
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-x-12 md:grid-cols-2">
            {visibleProfiles.map((profile) => (
              <ProfileCatalogRow
                key={profile.id}
                title={profile.name || "Default"}
                description={profile.provider || "Agent profile"}
                current={false}
                icon={
                  isDefaultAgentProfile(profile) ? (
                    <EgregoreLogo />
                  ) : profile.provider ? (
                    <ProviderLogo providerKey={profile.provider} size={24} />
                  ) : (
                    <EgregoreLogo />
                  )
                }
                onOpen={() => onOpenAgent(profile.id)}
                onDelete={
                  isDefaultAgentProfile(profile)
                    ? undefined
                    : () => onDeleteAgent(profile)
                }
                deleting={deletingProfileId === profile.id}
                onSelect={() => onSwitchAgent(profile.id)}
                selecting={switchingProfileId === profile.id}
              />
            ))}
          </div>
        )}
      </CatalogSection>

      <CatalogSection
        title="Auxiliary profiles"
        icon={<Network className="size-4" />}
        headingClassName="text-base"
      >
        {loading && profiles.length === 0 ? (
          <div className="px-2 py-8 text-sm text-muted-foreground">
            Loading auxiliaries...
          </div>
        ) : activeProfile ? (
          <div className="grid grid-cols-1 gap-x-12 md:grid-cols-2">
            <CatalogRow
              title="Overseer"
              description={
                overseerEnabled
                  ? "Enabled on the current profile"
                  : "Configure an Egregore auxiliary"
              }
              enabled={overseerEnabled}
              enabledLabel="Enabled"
              icon={<Eye className="size-6" />}
              onOpen={onOpenAuxiliaries}
            />
          </div>
        ) : (
          <div className="px-2 py-8 text-sm text-muted-foreground">
            No agent profile available.
          </div>
        )}
      </CatalogSection>

      <CatalogSection
        title="Scaffold profiles"
        icon={<Wrench className="size-4" />}
        headingClassName="text-base"
        action={
          <SectionPlusButton
            ariaLabel="Add scaffold profile"
            loading={creatingScaffold}
            onClick={onCreateScaffoldProfile}
          />
        }
      >
        {loading && scaffoldProfiles.length === 0 ? (
          <div className="px-2 py-8 text-sm text-muted-foreground">
            Loading scaffold profiles...
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-x-12 md:grid-cols-2">
            {scaffoldProfiles.map((profile) => {
              const attachedProfiles =
                profileByScaffoldProfileId.get(profile.id) ?? [];
              const summary =
                attachedProfiles.length > 0
                  ? `Used by ${attachedProfiles.join(", ")}`
                  : `${profile.scaffolds.length} scaffold${
                      profile.scaffolds.length === 1 ? "" : "s"
                    }`;
              return (
                <ProfileCatalogRow
                  key={profile.id}
                  title={profile.name || "default"}
                  description={summary}
                  current={profile.id === activeScaffoldProfileId}
                  icon={
                    isDefaultScaffoldProfile(profile) ? (
                      <EgregoreLogo />
                    ) : (
                      <Wrench className="size-6" />
                    )
                  }
                  onOpen={() => onOpenScaffoldProfile(profile.id)}
                  onDelete={
                    isDefaultScaffoldProfile(profile)
                      ? undefined
                      : () => onDeleteScaffoldProfile(profile)
                  }
                  deleting={deletingProfileId === profile.id}
                  selecting={false}
                />
              );
            })}
          </div>
        )}
      </CatalogSection>
    </>
  );
}
