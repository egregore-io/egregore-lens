import {
  useCallback,
  type Dispatch,
  type SetStateAction,
} from "react";
import type {
  ActiveProfileResult,
  ProfileManagerPort,
  ProfileMeta,
} from "@/ports";
import { uniqueProfileName } from "../../MarketplaceScaffoldViews";
import type { MarketplaceView } from "./types";
import {
  isDefaultAgentProfile,
  profileUiTrace,
} from "./profileHelpers";

type AgentActionParams = {
  activeProfile: ActiveProfileResult | null;
  activeScaffoldProfileId: string;
  agentProfiles: ProfileMeta[];
  profileManager: ProfileManagerPort;
  refresh: (preferredScaffoldProfileId?: unknown) => Promise<void>;
  refreshProfiles: () => Promise<void>;
  setActiveProfile: Dispatch<SetStateAction<ActiveProfileResult | null>>;
  setError: Dispatch<SetStateAction<string | null>>;
  setSavingId: Dispatch<SetStateAction<string | null>>;
  setSwitchingProfileId: Dispatch<SetStateAction<string | null>>;
  setView: Dispatch<SetStateAction<MarketplaceView>>;
  switchProfile: (profileId: string) => Promise<void>;
  switchingProfileId: string | null;
};

export function useMarketplaceAgentActions({
  activeProfile,
  activeScaffoldProfileId,
  agentProfiles,
  profileManager,
  refresh,
  refreshProfiles,
  setActiveProfile,
  setError,
  setSavingId,
  setSwitchingProfileId,
  setView,
  switchProfile,
  switchingProfileId,
}: AgentActionParams) {
  const createAgentProfile = useCallback(() => {
    setError(null);
    const source = activeProfile?.bundle;
    const now = Date.now();
    profileUiTrace("ui.catalog.agent_profile.create.begin", {
      activeProfileId: activeProfile?.profile_id,
      sourceProfileId: activeProfile?.source_profile_id,
      sourceProvider: source?.provider,
      sourceScaffoldProfileId: source?.scaffold_profile_id,
      existingProfileCount: agentProfiles.length,
    });
    setView({
      kind: "agent-draft",
      draftKey: `agent-draft:${now}`,
      draft: {
        id: "",
        name: uniqueProfileName(
          "New Egregore profile",
          agentProfiles.map((profile) => profile.name),
        ),
        provider: source?.provider ?? "",
        scaffold_profile_id:
          source?.scaffold_profile_id ?? activeScaffoldProfileId,
        instructions: source?.instructions ?? "",
        scaffolds: source?.scaffolds ?? [],
        scaffold_configs: source?.scaffold_configs ?? {},
        call_mode: source?.call_mode ?? "call",
        agent_settings: source?.agent_settings ?? {},
        builtin: false,
        created_at: now,
        updated_at: now,
      },
    });
    profileUiTrace("ui.catalog.agent_profile.create.draft_opened", {
      provider: source?.provider ?? "",
      scaffoldProfileId: source?.scaffold_profile_id ?? activeScaffoldProfileId,
    });
  }, [activeProfile, activeScaffoldProfileId, agentProfiles, setError, setView]);

  const switchAgentProfile = useCallback(
    async (profileId: string) => {
      if (!profileId || switchingProfileId) return;
      profileUiTrace("ui.catalog.agent_profile.switch.begin", {
        profileId,
        currentActiveProfileId: activeProfile?.profile_id,
        currentSourceProfileId: activeProfile?.source_profile_id,
      });
      setSwitchingProfileId(profileId);
      setError(null);
      try {
        await switchProfile(profileId);
        const active = await profileManager.getActiveProfile();
        setActiveProfile(active);
        await refreshProfiles();
        profileUiTrace("ui.catalog.agent_profile.switch.done", {
          profileId,
          activeProfileId: active.profile_id,
          sourceProfileId: active.source_profile_id,
          matchedProfileId: active.matched_profile_id,
          provider: active.bundle.provider,
        });
      } catch (e) {
        profileUiTrace("ui.catalog.agent_profile.switch.error", {
          profileId,
          error: String(e),
        });
        setError(String(e));
      } finally {
        setSwitchingProfileId(null);
      }
    },
    [
      activeProfile?.profile_id,
      activeProfile?.source_profile_id,
      profileManager,
      refreshProfiles,
      setActiveProfile,
      setError,
      setSwitchingProfileId,
      switchProfile,
      switchingProfileId,
    ],
  );

  const removeAgentProfile = useCallback(
    async (profile: ProfileMeta) => {
      if (isDefaultAgentProfile(profile)) return;
      profileUiTrace("ui.catalog.agent_profile.delete.begin", {
        profileId: profile.id,
        name: profile.name,
        provider: profile.provider,
      });
      setSavingId(profile.id);
      setError(null);
      try {
        await profileManager.deleteProfile(profile.id);
        const active = await profileManager.getActiveProfile().catch(() => null);
        if (active) setActiveProfile(active);
        await refreshProfiles();
        await refresh();
        profileUiTrace("ui.catalog.agent_profile.delete.done", {
          profileId: profile.id,
          activeProfileId: active?.profile_id,
        });
      } catch (e) {
        profileUiTrace("ui.catalog.agent_profile.delete.error", {
          profileId: profile.id,
          error: String(e),
        });
        setError(String(e));
      } finally {
        setSavingId(null);
      }
    },
    [
      profileManager,
      refresh,
      refreshProfiles,
      setActiveProfile,
      setError,
      setSavingId,
    ],
  );

  return {
    createAgentProfile,
    removeAgentProfile,
    switchAgentProfile,
  };
}
