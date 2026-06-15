import {
  useCallback,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";
import type {
  ActiveProfileResult,
  ProfileManagerPort,
  ProfileMeta,
  ScaffoldProfileBundle,
  ScaffoldProfileMeta,
} from "@/ports";
import { useMarketplaceAgentActions } from "./agentActions";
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
  deleteRequest: ProfileDeleteRequest | null;
  profileManager: ProfileManagerPort;
  refresh: (preferredScaffoldProfileId?: unknown) => Promise<void>;
  refreshProfiles: () => Promise<void>;
  savingId: string | null;
  scaffoldProfiles: ScaffoldProfileMeta[];
  selectedScaffoldProfile: ScaffoldProfileBundle | null;
  selectedScaffoldProfileIdRef: MutableRefObject<string | null>;
  setActiveProfile: Dispatch<SetStateAction<ActiveProfileResult | null>>;
  setDeleteRequest: Dispatch<SetStateAction<ProfileDeleteRequest | null>>;
  setError: Dispatch<SetStateAction<string | null>>;
  setLoading: Dispatch<SetStateAction<boolean>>;
  setSavingId: Dispatch<SetStateAction<string | null>>;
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
  deleteRequest,
  profileManager,
  refresh,
  refreshProfiles,
  savingId,
  scaffoldProfiles,
  selectedScaffoldProfile,
  selectedScaffoldProfileIdRef,
  setActiveProfile,
  setDeleteRequest,
  setError,
  setLoading,
  setSavingId,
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
    void removeScaffoldProfile(request.profile);
  }, [
    deleteRequest,
    removeAgentProfile,
    removeScaffoldProfile,
    savingId,
    setDeleteRequest,
  ]);

  return {
    addScaffold,
    confirmProfileDelete,
    createAgentProfile,
    createScaffoldProfile,
    openScaffoldProfile,
    persistScaffoldProfile,
    removeScaffold,
    switchAgentProfile,
    updateScaffoldConfig,
  };
}
