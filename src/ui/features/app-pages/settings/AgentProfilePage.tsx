import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Loader2, Trash2 } from "lucide-react";
import { Button } from "@/ui/design/primitives";
import type { AgentMeta, OverseerProfileMeta, ProfileBundle, ProfileMeta, ScaffoldProfileMeta } from "@/ports";
import type { ProviderGroup } from "@/lib/types";
import { useSubscribe } from "@/lib/useSubscribe";
import { useSettings, useAppPage } from "@/stores/workbench/appChrome";
import { useSessionChromePort } from "@/stores/session/sessionChrome";
import { useProfileManagerPort } from "@/stores/ai/profileManager";
import { AgentProfileDeleteDialog } from "./profile/AgentProfileDeleteDialog";
import { AgentRuntimeSection } from "./profile/AgentRuntimeSection";
import { AuxiliariesSection } from "./profile/AuxiliariesSection";
import { EMPTY_PROFILE_BUNDLE, DEFAULT_OVERSEER_PROFILE_ID } from "./profile/constants";
import { ProfileBasicsSection } from "./profile/ProfileBasicsSection";
import { UsedByAgentsSection } from "./profile/UsedByAgentsSection";
import {
  effortRequiresReasoningModel,
  exportProfileConfiguration,
  getDraftAuxiliaries,
  getDraftOverseerProfileId,
  normalizeImportedProfile,
  normalizeScaffoldProfileId,
  normalizeStoredCallMode,
  profileBundleFromSavedMeta,
  profileUiTrace,
  updateDraftAuxiliary,
  upsertProfileMeta,
} from "./profile/utils";

let cachedAgentProfileBundle: ProfileBundle | null = null;
let cachedAgentProfileId = "";
let cachedProfilePresets: ProfileMeta[] = [];
let cachedProviderGroups: ProviderGroup[] = [];
let cachedScaffoldProfiles: ScaffoldProfileMeta[] = [];
let cachedOverseerProfiles: OverseerProfileMeta[] = [];

export function AgentProfilePage({
  initialDraftProfile,
  initialProfileId,
  onDeleted,
  onSaved,
}: {
  initialDraftProfile?: ProfileBundle;
  initialProfileId?: string;
  onDeleted?: () => void;
  onSaved?: () => void | Promise<void>;
} = {}) {
  const { sessionId } = useSessionChromePort();
  const profileManager = useProfileManagerPort();
  const initialEditingProfileId = initialDraftProfile ? null : initialProfileId ?? null;
  const [draft, setDraft] = useState<ProfileBundle>(
    initialDraftProfile ?? cachedAgentProfileBundle ?? EMPTY_PROFILE_BUNDLE,
  );
  const [activeProfileId, setActiveProfileId] = useState(cachedAgentProfileId);
  const [selectedConfigId, setSelectedConfigId] = useState(
    initialEditingProfileId ?? "",
  );
  const [profiles, setProfiles] = useState<ProfileMeta[]>(cachedProfilePresets);
  const [providerGroups, setProviderGroups] =
    useState<ProviderGroup[]>(cachedProviderGroups);
  const [scaffoldProfiles, setScaffoldProfiles] = useState<
    ScaffoldProfileMeta[]
  >(cachedScaffoldProfiles);
  const [overseerProfiles, setOverseerProfiles] = useState<
    OverseerProfileMeta[]
  >(cachedOverseerProfiles);
  const [agents, setAgents] = useState<AgentMeta[]>([]);
  const [loading, setLoading] = useState(
    initialDraftProfile ? false : Boolean(initialProfileId) || !cachedAgentProfileBundle,
  );
  const [saving, setSaving] = useState(false);
  const usingProfile = false;
  const [loadingConfig, setLoadingConfig] = useState(false);
  const [editingPresetId, setEditingPresetId] = useState<string | null>(
    initialEditingProfileId,
  );
  const [creatingPreset, setCreatingPreset] = useState(Boolean(initialDraftProfile));
  const [copiedProfile, setCopiedProfile] = useState(false);
  const [loadedInitialProfileId, setLoadedInitialProfileId] = useState("");
  const [draftDirty, setDraftDirty] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const refreshTimerRef = useRef<number | null>(null);
  const viewingPreset = creatingPreset || editingPresetId !== null;
  const draftAuxiliaries = getDraftAuxiliaries(draft);
  const peerAuxiliariesEnabled = Object.keys(draftAuxiliaries).length > 0;
  const overseerEnabled = Boolean(draftAuxiliaries.overseer);
  const activeOverseerProfileId = getDraftOverseerProfileId(draft);
  const selectedOverseerProfile = overseerProfiles.find(
    (profile) => profile.id === activeOverseerProfileId,
  );
  const formDisabled = saving;
  const referencedProfileId =
    editingPresetId || draft.source_profile_id || draft.id || activeProfileId;
  const agentsUsingProfile = useMemo(
    () => agents.filter((agent) => agent.profile_id === referencedProfileId),
    [agents, referencedProfileId],
  );
  const canDeletePreset =
    viewingPreset &&
    !creatingPreset &&
    Boolean(editingPresetId) &&
    !draft.builtin &&
    agentsUsingProfile.length === 0;

  useEffect(() => {
    if (!status) return;
    const id = window.setTimeout(() => setStatus(null), 2200);
    return () => window.clearTimeout(id);
  }, [status]);

  const refresh = useCallback(async () => {
    setLoading(!cachedAgentProfileBundle);
    setError(null);
    try {
      const snapshot = await profileManager.getProfileManagerSnapshot();
      cachedAgentProfileBundle = snapshot.active.bundle;
      cachedAgentProfileId = snapshot.active.profile_id;
      cachedProfilePresets = snapshot.profiles;
      cachedProviderGroups = snapshot.provider_groups;
      cachedScaffoldProfiles = snapshot.scaffold_profiles;
      cachedOverseerProfiles = snapshot.overseer_profiles;
      setActiveProfileId(snapshot.active.profile_id);
      setProfiles(snapshot.profiles);
      setProviderGroups(snapshot.provider_groups);
      setScaffoldProfiles(snapshot.scaffold_profiles);
      setOverseerProfiles(snapshot.overseer_profiles);
      setAgents(snapshot.agents);
      if (!viewingPreset && !initialDraftProfile && !draftDirty && !saving) {
        setDraft(snapshot.active.bundle);
        setSelectedConfigId("");
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }, [draftDirty, initialDraftProfile, saving, viewingPreset]);

  const scheduleRefresh = useCallback(() => {
    if (refreshTimerRef.current !== null) {
      window.clearTimeout(refreshTimerRef.current);
    }
    refreshTimerRef.current = window.setTimeout(() => {
      refreshTimerRef.current = null;
      void refresh();
    }, 75);
  }, [refresh]);

  useEffect(() => {
    void refresh();
  }, [refresh]);
  useEffect(
    () => () => {
      if (refreshTimerRef.current !== null) {
        window.clearTimeout(refreshTimerRef.current);
      }
    },
    [],
  );
  useSubscribe("profiles_changed", scheduleRefresh);
  useSubscribe("scaffold_configs_changed", scheduleRefresh);
  useSubscribe("instructions_changed", scheduleRefresh);
  useSubscribe("agent_settings_changed", scheduleRefresh);
  useSubscribe("overseer_profiles_changed", scheduleRefresh);
  useSubscribe("agents_changed", scheduleRefresh);

  useEffect(() => {
    if (!initialProfileId || loadedInitialProfileId === initialProfileId) return;
    let cancelled = false;
    setLoadedInitialProfileId(initialProfileId);
    setEditingPresetId(initialProfileId);
    setCreatingPreset(false);
    setSelectedConfigId(initialProfileId);
    setLoading(true);
    setLoadingConfig(true);
    setError(null);
    setStatus(null);
    void Promise.all([profileManager.getProfile(initialProfileId), profileManager.getProfileManagerSnapshot()])
      .then(([profile, snapshot]) => {
        if (cancelled) return;
        cachedAgentProfileBundle = snapshot.active.bundle;
        cachedAgentProfileId = snapshot.active.profile_id;
        cachedProfilePresets = snapshot.profiles;
        cachedProviderGroups = snapshot.provider_groups;
        cachedScaffoldProfiles = snapshot.scaffold_profiles;
        cachedOverseerProfiles = snapshot.overseer_profiles;
        const requestedProfile = {
          ...profile,
          id: initialProfileId,
          source_profile_id: initialProfileId,
        };
        setEditingPresetId(initialProfileId);
        setCreatingPreset(false);
        setSelectedConfigId(initialProfileId);
        setActiveProfileId(snapshot.active.profile_id);
        setProfiles(snapshot.profiles);
        setProviderGroups(snapshot.provider_groups);
        setScaffoldProfiles(snapshot.scaffold_profiles);
        setOverseerProfiles(snapshot.overseer_profiles);
        setAgents(snapshot.agents);
        setDraft(requestedProfile);
        setDraftDirty(false);
      })
      .catch((e) => {
        if (!cancelled) setError(String(e));
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
          setLoadingConfig(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [initialProfileId, loadedInitialProfileId]);

  useEffect(() => {
    if (!initialDraftProfile) return;
    setCreatingPreset(true);
    setEditingPresetId(null);
    setSelectedConfigId("");
    setDraft(initialDraftProfile);
    setDraftDirty(false);
    setStatus(null);
    setError(null);
    setLoading(false);
    setLoadingConfig(false);
  }, [initialDraftProfile]);

  const patchDraft = useCallback((patch: Partial<ProfileBundle>) => {
    profileUiTrace("ui.agent_profile.draft.patch", {
      keys: Object.keys(patch),
      editingPresetId,
      creatingPreset,
      selectedConfigId,
      name: patch.name,
      provider: patch.provider,
      scaffoldProfileId: patch.scaffold_profile_id,
      callMode: patch.call_mode,
    });
    setDraft((prev) => ({ ...prev, ...patch }));
    setDraftDirty(true);
    setStatus(null);
  }, [creatingPreset, editingPresetId, selectedConfigId]);

  const setAgentSetting = useCallback((name: string, value: unknown) => {
    profileUiTrace("ui.agent_profile.agent_setting.change", {
      name,
      value,
      editingPresetId,
      creatingPreset,
    });
    setDraft((prev) => ({
      ...prev,
      agent_settings: {
        ...prev.agent_settings,
        [name]: value,
        ...(name === "reasoning_effort" && effortRequiresReasoningModel(value)
          ? { reasoning: true }
          : {}),
      },
    }));
    setDraftDirty(true);
    setStatus(null);
  }, [creatingPreset, editingPresetId]);

  const setPeerAuxiliariesEnabled = useCallback((enabled: boolean) => {
    profileUiTrace("ui.agent_profile.peer_auxiliaries.toggle", {
      enabled,
      editingPresetId,
      creatingPreset,
    });
    setDraft((prev) => ({
      ...prev,
      agent_settings: {
        ...prev.agent_settings,
        auxiliaries: enabled
          ? updateDraftAuxiliary(
              getDraftAuxiliaries(prev),
              "overseer",
              getDraftOverseerProfileId(prev) ?? DEFAULT_OVERSEER_PROFILE_ID,
            )
          : {},
      },
    }));
    setDraftDirty(true);
    setStatus(null);
  }, [creatingPreset, editingPresetId]);

  const setOverseerEnabled = useCallback((enabled: boolean) => {
    profileUiTrace("ui.agent_profile.overseer.toggle", {
      enabled,
      editingPresetId,
      creatingPreset,
    });
    setDraft((prev) => ({
      ...prev,
      agent_settings: {
        ...prev.agent_settings,
        auxiliaries: updateDraftAuxiliary(
          getDraftAuxiliaries(prev),
          "overseer",
          enabled ? getDraftOverseerProfileId(prev) ?? DEFAULT_OVERSEER_PROFILE_ID : null,
        ),
      },
    }));
    setDraftDirty(true);
    setStatus(null);
  }, [creatingPreset, editingPresetId]);

  const loadOverseerProfileIntoDraft = useCallback(
    async (profileId: string) => {
      profileUiTrace("ui.agent_profile.overseer.load.begin", {
        profileId,
        editingPresetId,
        creatingPreset,
      });
      if (!profileId) {
        setDraft((prev) => ({
          ...prev,
          agent_settings: {
            ...prev.agent_settings,
            auxiliaries: updateDraftAuxiliary(
              getDraftAuxiliaries(prev),
              "overseer",
              DEFAULT_OVERSEER_PROFILE_ID,
            ),
          },
        }));
        setDraftDirty(true);
        setStatus(null);
        profileUiTrace("ui.agent_profile.overseer.load.default", {
          editingPresetId,
          creatingPreset,
        });
        return;
      }

      setLoadingConfig(true);
      setError(null);
      setStatus(null);
      try {
        await profileManager.getOverseerProfile(profileId);
        setDraft((prev) => ({
          ...prev,
          agent_settings: {
            ...prev.agent_settings,
            auxiliaries: updateDraftAuxiliary(
              getDraftAuxiliaries(prev),
              "overseer",
              profileId,
            ),
          },
        }));
        setDraftDirty(true);
        setStatus("Auxiliary profile loaded into draft");
        profileUiTrace("ui.agent_profile.overseer.load.done", {
          profileId,
          editingPresetId,
          creatingPreset,
        });
      } catch (e) {
        profileUiTrace("ui.agent_profile.overseer.load.error", {
          profileId,
          error: String(e),
        });
        setError(String(e));
      } finally {
        setLoadingConfig(false);
      }
    },
    [creatingPreset, editingPresetId],
  );

  const { closeSettings } = useSettings();
  const { openPage } = useAppPage();
  const openAuxiliaryProfiles = useCallback(() => {
    openPage("profiles", { kind: "auxiliaries" });
    closeSettings();
  }, [closeSettings, openPage]);

  const changeScaffoldProfile = useCallback(async (profileId: string) => {
    profileUiTrace("ui.agent_profile.scaffold_profile.change.begin", {
      profileId,
      editingPresetId,
      creatingPreset,
    });
    setStatus(null);
    setLoadingConfig(true);
    setError(null);
    try {
      const bundle = await profileManager.getScaffoldProfile(profileId);
      setDraft((prev) => ({
        ...prev,
        scaffold_profile_id: bundle.id,
        scaffolds: bundle.scaffolds,
        scaffold_configs: bundle.scaffold_configs,
      }));
      setDraftDirty(true);
      profileUiTrace("ui.agent_profile.scaffold_profile.change.done", {
        profileId,
        scaffoldCount: bundle.scaffolds.length,
        configKeys: Object.keys(bundle.scaffold_configs ?? {}),
      });
    } catch (e) {
      profileUiTrace("ui.agent_profile.scaffold_profile.change.error", {
        profileId,
        error: String(e),
      });
      setError(String(e));
    } finally {
      setLoadingConfig(false);
    }
  }, [creatingPreset, editingPresetId]);

  const save = useCallback(async () => {
    setSaving(true);
    setError(null);
    setStatus(null);
    try {
      if (viewingPreset) {
        console.info("[profiles] saving agent profile", {
          id: editingPresetId,
          name: draft.name || "Profile",
          creating: creatingPreset,
        });
        profileUiTrace("ui.agent_profile.save_preset.begin", {
          editingPresetId,
          creatingPreset,
          name: draft.name,
          provider: draft.provider,
          scaffoldProfileId: draft.scaffold_profile_id,
          scaffoldCount: draft.scaffolds.length,
          configKeys: Object.keys(draft.scaffold_configs ?? {}),
          callMode: draft.call_mode,
        });
        const saved = await profileManager.saveProfileBundle({
          name: draft.name || "Profile",
          provider: draft.provider,
          scaffold_profile_id: normalizeScaffoldProfileId(draft.scaffold_profile_id),
          instructions: draft.instructions,
          scaffolds: draft.scaffolds,
          scaffold_configs: draft.scaffold_configs,
          call_mode: normalizeStoredCallMode(draft.call_mode),
          agent_settings: draft.agent_settings,
          profile_id: editingPresetId,
        });
        let preset = profileBundleFromSavedMeta(draft, saved);
        try {
          preset = await profileManager.getProfile(saved.id);
        } catch (e) {
          console.warn("Saved profile but could not immediately reload it", e);
        }
        let nextProfiles = upsertProfileMeta(profiles, saved);
        try {
          const profileList = await profileManager.listProfiles();
          nextProfiles = profileList.profiles;
        } catch (e) {
          console.warn("Saved profile but could not immediately refresh profile list", e);
        }
        cachedProfilePresets = nextProfiles;
        setProfiles(nextProfiles);
        setDraft(preset);
        setDraftDirty(false);
        setEditingPresetId(saved.id);
        setCreatingPreset(false);
        setSelectedConfigId(saved.id);
        setStatus(creatingPreset ? "Profile created" : "Profile saved");
        await onSaved?.();
        console.info("[profiles] saved agent profile", {
          id: saved.id,
          name: saved.name,
        });
        profileUiTrace("ui.agent_profile.save_preset.done", {
          savedId: saved.id,
          creatingPreset,
          profileCount: nextProfiles.length,
          selectedConfigId: saved.id,
        });
        return;
      }

      console.info("[profiles] saving current profile", {
        name: draft.name || "Default",
        sessionId,
      });
      profileUiTrace("ui.agent_profile.save_current.begin", {
        sessionId,
        activeProfileId,
        name: draft.name,
        provider: draft.provider,
        scaffoldProfileId: draft.scaffold_profile_id,
        scaffoldCount: draft.scaffolds.length,
        configKeys: Object.keys(draft.scaffold_configs ?? {}),
        callMode: draft.call_mode,
      });
      const active = await profileManager.saveCurrentProfileBundle({
        name: draft.name || "Default",
        provider: draft.provider,
        scaffold_profile_id: normalizeScaffoldProfileId(draft.scaffold_profile_id),
        instructions: draft.instructions,
        scaffolds: draft.scaffolds,
        scaffold_configs: draft.scaffold_configs,
        call_mode: normalizeStoredCallMode(draft.call_mode),
        agent_settings: draft.agent_settings,
        profile_id: null,
        session_id: sessionId,
      });
      cachedAgentProfileBundle = active.bundle;
      cachedAgentProfileId = active.profile_id;
      setDraft(active.bundle);
      setDraftDirty(false);
      setActiveProfileId(active.profile_id);
      setSelectedConfigId("");
      if (active.is_saved_match && active.matched_profile_id) {
        setProfiles((prev) =>
          prev.map((profile) =>
            profile.id === active.matched_profile_id
              ? {
                  ...profile,
                  name: active.bundle.name,
                  provider: active.bundle.provider,
                  scaffold_profile_id: active.bundle.scaffold_profile_id,
                  scaffolds: active.bundle.scaffolds,
                  updated_at: active.bundle.updated_at,
                }
              : profile,
          ),
        );
      }
      setStatus("Saved");
      await onSaved?.();
      profileUiTrace("ui.agent_profile.save_current.done", {
        activeProfileId: active.profile_id,
        sourceProfileId: active.source_profile_id,
        matchedProfileId: active.matched_profile_id,
        isSavedMatch: active.is_saved_match,
        provider: active.bundle.provider,
        scaffoldProfileId: active.bundle.scaffold_profile_id,
      });
      console.info("[profiles] saved current profile", {
        id: active.profile_id,
        savedMatch: active.matched_profile_id,
      });
    } catch (e) {
      console.error("[profiles] failed to save profile", e);
      profileUiTrace("ui.agent_profile.save.error", { error: String(e) });
      setError(String(e));
    } finally {
      setSaving(false);
    }
  }, [creatingPreset, draft, editingPresetId, onSaved, sessionId, viewingPreset]);

  const loadProfileConfiguration = useCallback(
    async (profileId: string) => {
      profileUiTrace("ui.agent_profile.load_config.begin", {
        profileId,
        editingPresetId,
        creatingPreset,
      });
      setLoadingConfig(true);
      setError(null);
      setStatus(null);
      try {
        if (!profileId) {
          const snapshot = await profileManager.getProfileManagerSnapshot();
          cachedAgentProfileBundle = snapshot.active.bundle;
          cachedAgentProfileId = snapshot.active.profile_id;
          cachedProfilePresets = snapshot.profiles;
          cachedProviderGroups = snapshot.provider_groups;
          cachedScaffoldProfiles = snapshot.scaffold_profiles;
          cachedOverseerProfiles = snapshot.overseer_profiles;
          setEditingPresetId(null);
          setCreatingPreset(false);
          setDraft(snapshot.active.bundle);
          setDraftDirty(false);
          setActiveProfileId(snapshot.active.profile_id);
          setSelectedConfigId("");
          setProfiles(snapshot.profiles);
          setProviderGroups(snapshot.provider_groups);
          setScaffoldProfiles(snapshot.scaffold_profiles);
          setOverseerProfiles(snapshot.overseer_profiles);
          setAgents(snapshot.agents);
          profileUiTrace("ui.agent_profile.load_config.current.done", {
            activeProfileId: snapshot.active.profile_id,
            matchedProfileId: snapshot.active.matched_profile_id,
            provider: snapshot.active.bundle.provider,
            profileCount: snapshot.profiles.length,
          });
          return;
        }
        const [profile, snapshot] = await Promise.all([
          profileManager.getProfile(profileId),
          profileManager.getProfileManagerSnapshot(),
        ]);
        const requestedProfile = {
          ...profile,
          id: profileId,
          source_profile_id: profileId,
        };
        cachedAgentProfileBundle = snapshot.active.bundle;
        cachedAgentProfileId = snapshot.active.profile_id;
        cachedProfilePresets = snapshot.profiles;
        cachedProviderGroups = snapshot.provider_groups;
        cachedScaffoldProfiles = snapshot.scaffold_profiles;
        cachedOverseerProfiles = snapshot.overseer_profiles;
        setSelectedConfigId(profileId);
        setActiveProfileId(snapshot.active.profile_id);
        setProfiles(snapshot.profiles);
        setProviderGroups(snapshot.provider_groups);
        setScaffoldProfiles(snapshot.scaffold_profiles);
        setOverseerProfiles(snapshot.overseer_profiles);
        setAgents(snapshot.agents);
        setEditingPresetId(profileId);
        setCreatingPreset(false);
        setDraft(requestedProfile);
        setDraftDirty(false);
        profileUiTrace("ui.agent_profile.load_config.profile.done", {
          profileId,
          activeProfileId: snapshot.active.profile_id,
          provider: requestedProfile.provider,
          scaffoldProfileId: requestedProfile.scaffold_profile_id,
        });
      } catch (e) {
        profileUiTrace("ui.agent_profile.load_config.error", {
          profileId,
          error: String(e),
        });
        setError(String(e));
      } finally {
        setLoadingConfig(false);
      }
    },
    [creatingPreset, editingPresetId],
  );

  const returnToCurrentProfile = useCallback(async () => {
    profileUiTrace("ui.agent_profile.return_current.begin", {
      editingPresetId,
      creatingPreset,
    });
    setLoadingConfig(true);
    setError(null);
    setStatus(null);
    try {
      const snapshot = await profileManager.getProfileManagerSnapshot();
      cachedAgentProfileBundle = snapshot.active.bundle;
      cachedAgentProfileId = snapshot.active.profile_id;
      cachedProfilePresets = snapshot.profiles;
      cachedProviderGroups = snapshot.provider_groups;
      cachedScaffoldProfiles = snapshot.scaffold_profiles;
      cachedOverseerProfiles = snapshot.overseer_profiles;
      setEditingPresetId(null);
      setCreatingPreset(false);
      setDraft(snapshot.active.bundle);
      setDraftDirty(false);
      setActiveProfileId(snapshot.active.profile_id);
      setSelectedConfigId("");
      setProfiles(snapshot.profiles);
      setProviderGroups(snapshot.provider_groups);
      setScaffoldProfiles(snapshot.scaffold_profiles);
      setOverseerProfiles(snapshot.overseer_profiles);
      setAgents(snapshot.agents);
      profileUiTrace("ui.agent_profile.return_current.done", {
        activeProfileId: snapshot.active.profile_id,
        matchedProfileId: snapshot.active.matched_profile_id,
        provider: snapshot.active.bundle.provider,
      });
    } catch (e) {
      profileUiTrace("ui.agent_profile.return_current.error", {
        error: String(e),
      });
      setError(String(e));
    } finally {
      setLoadingConfig(false);
    }
  }, [creatingPreset, editingPresetId]);

  const deletePreset = useCallback(async () => {
    if (!editingPresetId || draft.builtin) return;
    profileUiTrace("ui.agent_profile.delete.begin", {
      editingPresetId,
      name: draft.name,
      provider: draft.provider,
    });
    setSaving(true);
    setError(null);
    setStatus(null);
    try {
      await profileManager.deleteProfile(editingPresetId);
      const snapshot = await profileManager.getProfileManagerSnapshot();
      cachedAgentProfileBundle = snapshot.active.bundle;
      cachedAgentProfileId = snapshot.active.profile_id;
      cachedProfilePresets = snapshot.profiles;
      cachedProviderGroups = snapshot.provider_groups;
      cachedScaffoldProfiles = snapshot.scaffold_profiles;
      cachedOverseerProfiles = snapshot.overseer_profiles;
      setEditingPresetId(null);
      setCreatingPreset(false);
      setDraft(snapshot.active.bundle);
      setDraftDirty(false);
      setActiveProfileId(snapshot.active.profile_id);
      setSelectedConfigId("");
      setProfiles(snapshot.profiles);
      setProviderGroups(snapshot.provider_groups);
      setScaffoldProfiles(snapshot.scaffold_profiles);
      setOverseerProfiles(snapshot.overseer_profiles);
      setAgents(snapshot.agents);
      setStatus("Profile deleted");
      profileUiTrace("ui.agent_profile.delete.done", {
        deletedId: editingPresetId,
        activeProfileId: snapshot.active.profile_id,
        profileCount: snapshot.profiles.length,
      });
      onDeleted?.();
    } catch (e) {
      profileUiTrace("ui.agent_profile.delete.error", {
        editingPresetId,
        error: String(e),
      });
      setError(String(e));
    } finally {
      setSaving(false);
    }
  }, [draft.builtin, editingPresetId, onDeleted]);

  const copyProfile = useCallback(() => {
    const payload = exportProfileConfiguration(draft);
    void navigator.clipboard?.writeText(JSON.stringify(payload, null, 2)).then(() => {
      setCopiedProfile(true);
      window.setTimeout(() => setCopiedProfile(false), 1200);
    });
  }, [draft]);

  const importProfile = useCallback(() => {
    const raw = window.prompt("Paste a Lens agent profile JSON object:");
    if (!raw) return;
    try {
      const imported = normalizeImportedProfile(JSON.parse(raw), draft, activeProfileId);
      profileUiTrace("ui.agent_profile.import.done", {
        editingPresetId,
        activeProfileId,
        name: imported.name,
        provider: imported.provider,
        scaffoldProfileId: imported.scaffold_profile_id,
      });
      setDraft(imported);
      setDraftDirty(true);
      setSelectedConfigId(editingPresetId ?? "");
      setStatus("Configuration imported");
      setError(null);
    } catch (e) {
      profileUiTrace("ui.agent_profile.import.error", {
        error: String(e),
      });
      setError(`Invalid profile JSON: ${String(e)}`);
    }
  }, [activeProfileId, draft, editingPresetId]);

  return (
    <div>
      <header className="mb-10 flex items-start justify-between gap-4">
        <div>
          <h1 className="text-xl font-medium">Agent profile</h1>
          <p className="mt-2 text-sm text-muted-foreground">
            {creatingPreset
              ? "Creating a saved profile preset."
              : viewingPreset
                ? "Editing a saved profile preset."
              : "Editing the hot current profile."}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {canDeletePreset ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={loading || saving || usingProfile}
              onClick={() => setDeleteConfirmOpen(true)}
              title="Delete this saved profile"
            >
              {saving ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : (
                <Trash2 className="size-3.5" />
              )}
              Delete
            </Button>
          ) : null}
          <Button
            type="button"
            size="sm"
            disabled={loading || saving || usingProfile}
            onClick={save}
          >
            {saving ? <Loader2 className="size-3.5 animate-spin" /> : null}
            {creatingPreset ? "Create profile" : viewingPreset ? "Save profile" : "Save"}
          </Button>
        </div>
      </header>

      {error && (
        <div className="mb-3 rounded-lg border border-destructive/30 bg-destructive/10 px-4 py-3 text-sm text-destructive">
          {error}
        </div>
      )}
      {status && (
        <div
          role="status"
          aria-live="polite"
          className="fixed right-6 top-14 z-[100] rounded-md border border-border bg-popover px-3 py-2 text-sm text-popover-foreground shadow-2xl"
        >
          {status}
        </div>
      )}
      <AgentProfileDeleteDialog
        open={deleteConfirmOpen}
        name={draft.name || "Profile"}
        busy={saving}
        onCancel={() => setDeleteConfirmOpen(false)}
        onConfirm={() => {
          setDeleteConfirmOpen(false);
          void deletePreset();
        }}
      />

      {loading ? (
        <section className="flex min-h-24 items-center gap-2 rounded-lg border bg-card px-4 py-4 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          Loading profile
        </section>
      ) : (
        <div className="flex flex-col gap-3">
          <ProfileBasicsSection
            copiedProfile={copiedProfile}
            creatingPreset={creatingPreset}
            disabled={formDisabled}
            draft={draft}
            loading={loading}
            loadingConfig={loadingConfig}
            profiles={profiles}
            providerGroups={providerGroups}
            saving={saving}
            scaffoldProfiles={scaffoldProfiles}
            selectedConfigId={selectedConfigId}
            viewingPreset={viewingPreset}
            onChangeScaffoldProfile={(profileId) =>
              void changeScaffoldProfile(profileId)
            }
            onCopyProfile={copyProfile}
            onImportProfile={importProfile}
            onLoadProfileConfiguration={loadProfileConfiguration}
            onPatchDraft={patchDraft}
            onReturnToCurrentProfile={returnToCurrentProfile}
          />

          <UsedByAgentsSection agents={agentsUsingProfile} />

          <AgentRuntimeSection
            agentSettings={draft.agent_settings}
            disabled={formDisabled}
            onChange={setAgentSetting}
          />

          <AuxiliariesSection
            activeOverseerProfileId={activeOverseerProfileId}
            disabled={formDisabled}
            overseerEnabled={overseerEnabled}
            overseerProfiles={overseerProfiles}
            peerAuxiliariesEnabled={peerAuxiliariesEnabled}
            selectedOverseerProfile={selectedOverseerProfile}
            onLoadOverseerProfile={(value) =>
              void loadOverseerProfileIntoDraft(value)
            }
            onOpenAuxiliaryProfiles={openAuxiliaryProfiles}
            onOverseerChange={setOverseerEnabled}
            onPeerAuxiliariesChange={setPeerAuxiliariesEnabled}
          />

          <section className="overflow-hidden rounded-lg border bg-card">
            <div className="border-b px-4 py-3">
              <h2 className="text-sm font-medium">Instructions</h2>
            </div>
            <textarea
              value={draft.instructions}
              onChange={(event) => patchDraft({ instructions: event.target.value })}
              readOnly={formDisabled}
              spellCheck={false}
              className="min-h-72 w-full resize-y border-0 bg-transparent px-4 py-4 font-mono text-sm leading-6 outline-none read-only:cursor-default read-only:opacity-75"
            />
          </section>
        </div>
      )}
    </div>
  );
}
