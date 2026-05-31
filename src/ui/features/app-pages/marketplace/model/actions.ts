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
import {
  DEFAULT_OVERSEER_FIRST_WAKE_INGRESS_TEMPLATE,
  DEFAULT_OVERSEER_INTROSPECTION_REQUEST_TEMPLATE,
  DEFAULT_OVERSEER_RECURRING_WAKE_INGRESS_TEMPLATE,
  DEFAULT_OVERSEER_WAKE_INGRESS_TEMPLATE,
  DEFAULT_SCAFFOLD_PROFILE_ID,
} from "./constants";
import {
  getActiveOverseerProfileId,
  isDefaultAgentProfile,
  isDefaultOverseerProfile,
  isDefaultScaffoldProfile,
  profileUiTrace,
} from "./profileHelpers";
import { uniqueProfileName } from "../../MarketplaceScaffoldViews";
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

  const createScaffoldProfile = useCallback(() => {
    setError(null);
    const source = selectedScaffoldProfile;
    const now = Date.now();
    setSelectedScaffoldProfile({
      id: "",
      name: uniqueProfileName(
        "New scaffold profile",
        scaffoldProfiles.map((profile) => profile.name),
      ),
      scaffolds: source?.scaffolds ?? [],
      scaffold_configs: source?.scaffold_configs ?? {},
      instruction_profile_name:
        source?.instruction_profile_name ?? "Default scaffold instructions",
      instructions: source?.instructions ?? "",
      builtin: false,
      created_at: now,
      updated_at: now,
    });
    setView({ kind: "scaffold-profile", profileId: "" });
  }, [
    scaffoldProfiles,
    selectedScaffoldProfile,
    setError,
    setSelectedScaffoldProfile,
    setView,
  ]);

  const createOverseerProfile = useCallback(() => {
    setError(null);
    const now = Date.now();
    setSelectedOverseerProfile({
      id: "",
      name: uniqueProfileName(
        "New Overseer profile",
        overseerProfiles.map((profile) => profile.name),
      ),
      provider: null,
      reasoning_effort: "auto",
      context_mode: "summary",
      overseer_mode: "wake",
      concurrency: "concurrent",
      first_wake: 2,
      cadence: 5,
      max_tool_failures: null,
      consecutive_tool_failures: null,
      overseer_awake: 2,
      overseer_cadence: 5,
      overseer_token_threshold: null,
      system_message: null,
      wake_ingress_template: DEFAULT_OVERSEER_WAKE_INGRESS_TEMPLATE,
      first_wake_ingress_template:
        DEFAULT_OVERSEER_FIRST_WAKE_INGRESS_TEMPLATE,
      recurring_wake_ingress_template:
        DEFAULT_OVERSEER_RECURRING_WAKE_INGRESS_TEMPLATE,
      introspection_request_template:
        DEFAULT_OVERSEER_INTROSPECTION_REQUEST_TEMPLATE,
      prompt_path: null,
      private_scaffold_profile_id: null,
      builtin: false,
      created_at: now,
      updated_at: now,
    });
    setCurrentOverseerDraftProfileId(null);
    setView({ kind: "overseer-profile", profileId: "" });
  }, [
    overseerProfiles,
    setCurrentOverseerDraftProfileId,
    setError,
    setSelectedOverseerProfile,
    setView,
  ]);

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

  const openScaffoldProfile = useCallback(
    async (profileId: string) => {
      selectedScaffoldProfileIdRef.current = profileId;
      setLoading(true);
      setError(null);
      try {
        const bundle = await profileManager.getScaffoldProfile(profileId).catch(() =>
          profileManager.getScaffoldProfile(DEFAULT_SCAFFOLD_PROFILE_ID),
        );
        setSelectedScaffoldProfile(bundle);
        setView({ kind: "scaffold-profile", profileId: bundle.id });
      } catch (e) {
        setError(String(e));
      } finally {
        setLoading(false);
      }
    },
    [
      profileManager,
      selectedScaffoldProfileIdRef,
      setError,
      setLoading,
      setSelectedScaffoldProfile,
      setView,
    ],
  );

  const openOverseerProfile = useCallback(
    async (profileId: string) => {
      setLoading(true);
      setError(null);
      try {
        const bundle = await profileManager.getOverseerProfile(profileId);
        setSelectedOverseerProfile(bundle);
        setCurrentOverseerDraftProfileId(null);
        setView({ kind: "overseer-profile", profileId: bundle.id });
      } catch (e) {
        setError(String(e));
      } finally {
        setLoading(false);
      }
    },
    [
      profileManager,
      setCurrentOverseerDraftProfileId,
      setError,
      setLoading,
      setSelectedOverseerProfile,
      setView,
    ],
  );

  const loadOverseerProfileIntoCurrent = useCallback(
    async (profileId: string) => {
      setSavingId(profileId);
      setError(null);
      try {
        const active = await profileManager.applyOverseerProfile(profileId, null);
        setActiveProfile(active);
        setCurrentOverseerDraftProfileId(profileId);
        await refreshProfiles();
      } catch (e) {
        setError(String(e));
      } finally {
        setSavingId(null);
      }
    },
    [
      profileManager,
      refreshProfiles,
      setActiveProfile,
      setCurrentOverseerDraftProfileId,
      setError,
      setSavingId,
    ],
  );

  const saveCurrentOverseerProfile = useCallback(
    async (bundle: OverseerProfileBundle) => {
      setSavingId(bundle.id);
      setError(null);
      try {
        const active = await profileManager.saveCurrentOverseerProfileBundle({
          name: bundle.name || "Current Overseer",
          provider: bundle.provider,
          reasoning_effort: bundle.reasoning_effort,
          context_mode: bundle.context_mode,
          overseer_mode: bundle.overseer_mode,
          concurrency: bundle.concurrency,
          first_wake: bundle.first_wake ?? bundle.overseer_awake,
          cadence: bundle.cadence ?? bundle.overseer_cadence,
          max_tool_failures: bundle.max_tool_failures ?? null,
          consecutive_tool_failures: bundle.consecutive_tool_failures ?? null,
          overseer_awake: bundle.first_wake ?? bundle.overseer_awake,
          overseer_cadence: bundle.cadence ?? bundle.overseer_cadence,
          overseer_token_threshold: bundle.overseer_token_threshold ?? null,
          system_message: bundle.system_message,
          wake_ingress_template: bundle.wake_ingress_template,
          first_wake_ingress_template: bundle.first_wake_ingress_template,
          recurring_wake_ingress_template:
            bundle.recurring_wake_ingress_template,
          introspection_request_template: bundle.introspection_request_template,
          prompt_path: bundle.prompt_path,
          private_scaffold_profile_id: bundle.private_scaffold_profile_id,
          profile_id: null,
          target_profile_id: null,
        });
        const activeOverseerId = getActiveOverseerProfileId(active);
        const latest = activeOverseerId
          ? await profileManager.getOverseerProfile(activeOverseerId)
          : {
              ...bundle,
              id: activeOverseerId ?? bundle.id,
            };
        setActiveProfile(active);
        setSelectedOverseerProfile(latest);
        setCurrentOverseerDraftProfileId(latest.id);
        await refreshProfiles();
      } catch (e) {
        setError(String(e));
      } finally {
        setSavingId(null);
      }
    },
    [
      profileManager,
      refreshProfiles,
      setActiveProfile,
      setCurrentOverseerDraftProfileId,
      setError,
      setSavingId,
      setSelectedOverseerProfile,
    ],
  );

  const saveOverseerProfile = useCallback(
    async (bundle: OverseerProfileBundle) => {
      setSavingId(bundle.id);
      setError(null);
      try {
        console.info("[profiles] saving overseer profile", {
          id: bundle.id || null,
          name: bundle.name,
        });
        const saved = await profileManager.saveOverseerProfileBundle({
          name: bundle.name || "Overseer",
          provider: bundle.provider,
          reasoning_effort: bundle.reasoning_effort,
          context_mode: bundle.context_mode,
          overseer_mode: bundle.overseer_mode,
          concurrency: bundle.concurrency,
          first_wake: bundle.first_wake ?? bundle.overseer_awake,
          cadence: bundle.cadence ?? bundle.overseer_cadence,
          max_tool_failures: bundle.max_tool_failures ?? null,
          consecutive_tool_failures: bundle.consecutive_tool_failures ?? null,
          overseer_awake: bundle.first_wake ?? bundle.overseer_awake,
          overseer_cadence: bundle.cadence ?? bundle.overseer_cadence,
          overseer_token_threshold: bundle.overseer_token_threshold ?? null,
          system_message: bundle.system_message,
          wake_ingress_template: bundle.wake_ingress_template,
          first_wake_ingress_template: bundle.first_wake_ingress_template,
          recurring_wake_ingress_template:
            bundle.recurring_wake_ingress_template,
          introspection_request_template: bundle.introspection_request_template,
          prompt_path: bundle.prompt_path,
          private_scaffold_profile_id: bundle.private_scaffold_profile_id,
          profile_id: bundle.id || null,
        });
        const latest = await profileManager.getOverseerProfile(saved.id);
        setSelectedOverseerProfile(latest);
        setCurrentOverseerDraftProfileId(null);
        setView({ kind: "overseer-profile", profileId: saved.id });
        console.info("[profiles] saved overseer profile", {
          id: latest.id,
          name: latest.name,
        });
        await refresh();
      } catch (e) {
        console.error("[profiles] failed to save overseer profile", e);
        setError(String(e));
      } finally {
        setSavingId(null);
      }
    },
    [
      profileManager,
      refresh,
      setCurrentOverseerDraftProfileId,
      setError,
      setSavingId,
      setSelectedOverseerProfile,
      setView,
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

  const removeOverseerProfile = useCallback(
    async (profile: OverseerProfileBundle | OverseerProfileMeta) => {
      if (isDefaultOverseerProfile(profile)) return;
      setSavingId(profile.id);
      setError(null);
      try {
        await profileManager.deleteOverseerProfile(profile.id);
        if (selectedOverseerProfile?.id === profile.id) {
          setSelectedOverseerProfile(null);
          setView({ kind: "auxiliaries" });
        }
        if (currentOverseerDraftProfileId === profile.id) {
          setCurrentOverseerDraftProfileId(null);
        }
        await refresh();
        await refreshProfiles();
      } catch (e) {
        setError(String(e));
      } finally {
        setSavingId(null);
      }
    },
    [
      currentOverseerDraftProfileId,
      profileManager,
      refresh,
      refreshProfiles,
      selectedOverseerProfile?.id,
      setCurrentOverseerDraftProfileId,
      setError,
      setSavingId,
      setSelectedOverseerProfile,
      setView,
    ],
  );

  const persistScaffoldProfile = useCallback(
    async (bundle: ScaffoldProfileBundle) => {
      selectedScaffoldProfileIdRef.current = bundle.id;
      setSavingId(bundle.id);
      setError(null);
      const payload = {
        name: bundle.name || "default",
        scaffolds: bundle.scaffolds,
        scaffold_configs: bundle.scaffold_configs,
        instruction_profile_name:
          bundle.instruction_profile_name ?? "Default scaffold instructions",
        instructions: bundle.instructions ?? "",
        profile_id: bundle.id || null,
      };
      try {
        console.info("[profiles] saving scaffold profile", {
          id: bundle.id || null,
          name: payload.name,
          scaffolds: payload.scaffolds.length,
        });
        const savedMeta = await profileManager.saveScaffoldProfileBundle(payload);
        if (bundle.id === activeScaffoldProfileId) {
          await profileManager.saveCurrentScaffoldProfileBundle(payload);
        }
        const saved = await profileManager.getScaffoldProfile(savedMeta.id);
        selectedScaffoldProfileIdRef.current = saved.id;
        setSelectedScaffoldProfile(saved);
        setView({ kind: "scaffold-profile", profileId: saved.id });
        console.info("[profiles] saved scaffold profile", {
          id: saved.id,
          name: saved.name,
        });
        await refreshProfiles();
        return saved;
      } catch (e) {
        console.error("[profiles] failed to save scaffold profile", e);
        throw e;
      } finally {
        setSavingId(null);
      }
    },
    [
      activeScaffoldProfileId,
      profileManager,
      refreshProfiles,
      selectedScaffoldProfileIdRef,
      setError,
      setSavingId,
      setSelectedScaffoldProfile,
      setView,
    ],
  );

  const removeScaffoldProfile = useCallback(
    async (profile: ScaffoldProfileBundle | ScaffoldProfileMeta) => {
      if (isDefaultScaffoldProfile(profile)) return;
      setSavingId(profile.id);
      setError(null);
      try {
        await profileManager.deleteScaffoldProfile(profile.id);
        if (selectedScaffoldProfile?.id === profile.id) {
          setSelectedScaffoldProfile(null);
          setView({ kind: "catalog" });
        }
        await refresh();
        await refreshProfiles();
      } catch (e) {
        setError(String(e));
      } finally {
        setSavingId(null);
      }
    },
    [
      profileManager,
      refresh,
      refreshProfiles,
      selectedScaffoldProfile?.id,
      setError,
      setSavingId,
      setSelectedScaffoldProfile,
      setView,
    ],
  );

  const addScaffold = useCallback(
    async (scaffoldId: string) => {
      if (!selectedScaffoldProfile || savingId) {
        return;
      }
      if (selectedScaffoldProfile.scaffolds.includes(scaffoldId)) {
        setView({
          kind: "scaffold-config",
          profileId: selectedScaffoldProfile.id,
          scaffoldId,
        });
        return;
      }
      if (!selectedScaffoldProfile.id) {
        setSelectedScaffoldProfile({
          ...selectedScaffoldProfile,
          scaffolds: [...selectedScaffoldProfile.scaffolds, scaffoldId],
          updated_at: Date.now(),
        });
        setView({
          kind: "scaffold-config",
          profileId: "",
          scaffoldId,
        });
        return;
      }
      setSavingId(scaffoldId);
      setError(null);
      try {
        const saved = await persistScaffoldProfile({
          ...selectedScaffoldProfile,
          scaffolds: [...selectedScaffoldProfile.scaffolds, scaffoldId],
        });
        setView({
          kind: "scaffold-config",
          profileId: saved.id,
          scaffoldId,
        });
      } catch (e) {
        setError(String(e));
      } finally {
        setSavingId(null);
      }
    },
    [
      persistScaffoldProfile,
      savingId,
      selectedScaffoldProfile,
      setError,
      setSavingId,
      setSelectedScaffoldProfile,
      setView,
    ],
  );

  const removeScaffold = useCallback(
    async (scaffoldId: string) => {
      if (!selectedScaffoldProfile || savingId) return;
      const nextConfigs = { ...selectedScaffoldProfile.scaffold_configs };
      delete nextConfigs[scaffoldId];
      if (!selectedScaffoldProfile.id) {
        setSelectedScaffoldProfile({
          ...selectedScaffoldProfile,
          scaffolds: selectedScaffoldProfile.scaffolds.filter(
            (id) => id !== scaffoldId,
          ),
          scaffold_configs: nextConfigs,
          updated_at: Date.now(),
        });
        setView(
          tab === "scaffolds"
            ? { kind: "catalog" }
            : { kind: "scaffold-profile", profileId: "" },
        );
        return;
      }
      setSavingId(scaffoldId);
      setError(null);
      try {
        const saved = await persistScaffoldProfile({
          ...selectedScaffoldProfile,
          scaffolds: selectedScaffoldProfile.scaffolds.filter(
            (id) => id !== scaffoldId,
          ),
          scaffold_configs: nextConfigs,
        });
        setView(
          tab === "scaffolds"
            ? { kind: "catalog" }
            : { kind: "scaffold-profile", profileId: saved.id },
        );
      } catch (e) {
        setError(String(e));
      } finally {
        setSavingId(null);
      }
    },
    [
      persistScaffoldProfile,
      savingId,
      selectedScaffoldProfile,
      setError,
      setSavingId,
      setSelectedScaffoldProfile,
      setView,
      tab,
    ],
  );

  const updateScaffoldConfig = useCallback(
    async (scaffoldId: string, fieldName: string, value: unknown) => {
      if (!selectedScaffoldProfile || savingId) {
        return;
      }
      const nextConfigs = {
        ...selectedScaffoldProfile.scaffold_configs,
        [scaffoldId]: {
          ...(selectedScaffoldProfile.scaffold_configs[scaffoldId] ?? {}),
          [fieldName]: value,
        },
      };
      const nextBundle: ScaffoldProfileBundle = {
        ...selectedScaffoldProfile,
        scaffold_configs: nextConfigs,
        updated_at: Date.now(),
      };
      if (!selectedScaffoldProfile.id) {
        setSelectedScaffoldProfile(nextBundle);
        return;
      }
      setSavingId(scaffoldId);
      setError(null);
      try {
        await persistScaffoldProfile(nextBundle);
      } catch (e) {
        setError(String(e));
      } finally {
        setSavingId(null);
      }
    },
    [
      persistScaffoldProfile,
      savingId,
      selectedScaffoldProfile,
      setError,
      setSavingId,
      setSelectedScaffoldProfile,
    ],
  );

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
