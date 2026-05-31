import {
  useCallback,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import type {
  ActiveProfileResult,
  OverseerProfileBundle,
  OverseerProfileMeta,
  ProfileManagerPort,
  ProfileMeta,
  ScaffoldProfileBundle,
  ScaffoldProfileMeta,
} from "@/ports";
import { useMarketplaceAgentActions } from "./agentActions";
import { useMarketplaceOverseerActions } from "./overseerActions";
import { useMarketplaceScaffoldActions } from "./scaffoldActions";
import type {
  CatalogTab,
  MarketplaceView,
  ProfileDeleteRequest,
} from "./types";

type MarketplaceActionParams = {
  activeProfile: ActiveProfileResult | null;
  activeScaffoldProfileId: string;
  agentProfiles: ProfileMeta[];
  currentOverseerDraftProfileId: string | null;
  deleteRequest: ProfileDeleteRequest | null;
  overseerProfiles: OverseerProfileMeta[];
  profileManager: ProfileManagerPort;
  refresh: (preferredScaffoldProfileId?: unknown) => Promise<void>;
  refreshProfiles: () => Promise<void>;
  savingId: string | null;
  scaffoldProfiles: ScaffoldProfileMeta[];
  selectedScaffoldProfile: ScaffoldProfileBundle | null;
  selectedScaffoldProfileIdRef: MutableRefObject<string | null>;
  selectedOverseerProfile: OverseerProfileBundle | null;
  setActiveProfile: Dispatch<SetStateAction<ActiveProfileResult | null>>;
  setCurrentOverseerDraftProfileId: Dispatch<SetStateAction<string | null>>;
  setDeleteRequest: Dispatch<SetStateAction<ProfileDeleteRequest | null>>;
  setError: Dispatch<SetStateAction<string | null>>;
  setLoading: Dispatch<SetStateAction<boolean>>;
  setSavingId: Dispatch<SetStateAction<string | null>>;
  setSelectedOverseerProfile: Dispatch<
    SetStateAction<OverseerProfileBundle | null>
  >;
  setSelectedScaffoldProfile: Dispatch<
    SetStateAction<ScaffoldProfileBundle | null>
  >;
  setSwitchingProfileId: Dispatch<SetStateAction<string | null>>;
  setView: Dispatch<SetStateAction<MarketplaceView>>;
  switchProfile: (profileId: string) => Promise<void>;
  switchingProfileId: string | null;
  tab: CatalogTab;
};

export function useMarketplaceActions({
  activeProfile,
  activeScaffoldProfileId,
  agentProfiles,
  currentOverseerDraftProfileId,
  deleteRequest,
  overseerProfiles,
  profileManager,
  refresh,
  refreshProfiles,
  savingId,
  scaffoldProfiles,
  selectedScaffoldProfile,
  selectedScaffoldProfileIdRef,
  selectedOverseerProfile,
  setActiveProfile,
  setCurrentOverseerDraftProfileId,
  setDeleteRequest,
  setError,
  setLoading,
  setSavingId,
  setSelectedOverseerProfile,
  setSelectedScaffoldProfile,
  setSwitchingProfileId,
  setView,
  switchProfile,
  switchingProfileId,
  tab,
}: MarketplaceActionParams) {
  const {
    createAgentProfile,
    removeAgentProfile,
    switchAgentProfile,
  } = useMarketplaceAgentActions({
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
  });

  const {
    createOverseerProfile,
    loadOverseerProfileIntoCurrent,
    openOverseerProfile,
    removeOverseerProfile,
    saveCurrentOverseerProfile,
    saveOverseerProfile,
  } = useMarketplaceOverseerActions({
    currentOverseerDraftProfileId,
    overseerProfiles,
    profileManager,
    refresh,
    refreshProfiles,
    selectedOverseerProfile,
    setActiveProfile,
    setCurrentOverseerDraftProfileId,
    setError,
    setLoading,
    setSavingId,
    setSelectedOverseerProfile,
    setView,
  });

  const {
    addScaffold,
    createScaffoldProfile,
    openScaffoldProfile,
    persistScaffoldProfile,
    removeScaffold,
    removeScaffoldProfile,
    updateScaffoldConfig,
  } = useMarketplaceScaffoldActions({
    activeScaffoldProfileId,
    profileManager,
    refresh,
    refreshProfiles,
    savingId,
    scaffoldProfiles,
    selectedScaffoldProfile,
    selectedScaffoldProfileIdRef,
    setError,
    setLoading,
    setSavingId,
    setSelectedScaffoldProfile,
    setView,
    tab,
  });

  const confirmProfileDelete = useCallback(() => {
    const request = deleteRequest;
    if (!request || savingId) return;
    setDeleteRequest(null);
    if (request.kind === "agent") {
      void removeAgentProfile(request.profile);
      return;
    }
    if (request.kind === "overseer") {
      void removeOverseerProfile(request.profile);
      return;
    }
    void removeScaffoldProfile(request.profile);
  }, [
    deleteRequest,
    removeAgentProfile,
    removeOverseerProfile,
    removeScaffoldProfile,
    savingId,
    setDeleteRequest,
  ]);

  return {
    addScaffold,
    confirmProfileDelete,
    createAgentProfile,
    createOverseerProfile,
    createScaffoldProfile,
    loadOverseerProfileIntoCurrent,
    openOverseerProfile,
    openScaffoldProfile,
    persistScaffoldProfile,
    removeScaffold,
    saveCurrentOverseerProfile,
    saveOverseerProfile,
    switchAgentProfile,
    updateScaffoldConfig,
  };
}
