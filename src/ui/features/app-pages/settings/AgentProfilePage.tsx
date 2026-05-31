import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, Copy, Eye, Loader2, RotateCcw, Trash2, Upload } from "lucide-react";
import { Button } from "@/ui/design/primitives";
import type { AgentMeta, OverseerProfileMeta, ProfileBundle, ProfileMeta, ScaffoldProfileMeta, StoredCallMode } from "@/ports";
import type { ProviderGroup } from "@/lib/types";
import { useSubscribe } from "@/lib/useSubscribe";
import { useSettings, useAppPage } from "@/stores/workbench/appChrome";
import { useSessionChromePort } from "@/stores/session/sessionChrome";
import { useProfileManagerPort } from "@/stores/ai/profileManager";
import { IconAction, NumberRow, SelectRow, SettingRow, TextInputRow, ToggleRow } from "./controls";

const EMPTY_PROFILE_BUNDLE: ProfileBundle = {
  id: "",
  name: "",
  provider: "",
  scaffold_profile_id: null,
  instructions: "",
  scaffolds: [],
  scaffold_configs: {},
  call_mode: "call",
  agent_settings: {},
  builtin: false,
  created_at: 0,
  updated_at: 0,
};

const REASONING_EFFORT_OPTIONS = [
  ["auto", "Auto"],
  ["low", "Low"],
  ["medium", "Medium"],
  ["high", "High"],
  ["xhigh", "Extra High"],
  ["minimal", "Minimal"],
  ["none", "None"],
] as const;

let cachedAgentProfileBundle: ProfileBundle | null = null;
let cachedAgentProfileId = "";
let cachedProfilePresets: ProfileMeta[] = [];
let cachedProviderGroups: ProviderGroup[] = [];
let cachedScaffoldProfiles: ScaffoldProfileMeta[] = [];
let cachedOverseerProfiles: OverseerProfileMeta[] = [];

function profileUiTrace(event: string, fields: Record<string, unknown> = {}) {
  console.info("[profiles:trace]", event, fields);
}

function effortRequiresReasoningModel(value: unknown) {
  return value !== "auto" && value !== "none" && value != null && value !== "";
}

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
          <section className="overflow-hidden rounded-lg border bg-card">
            <div className="grid gap-3 border-b px-4 py-3 lg:grid-cols-[minmax(0,1fr)_minmax(220px,260px)] lg:items-center">
              <div className="min-w-0">
                <h2 className="text-sm font-medium">Profile</h2>
                <p className="mt-1 text-sm text-muted-foreground">
                  {creatingPreset
                    ? "Create a reusable preset from this draft."
                    : viewingPreset
                      ? "Edit this saved preset without applying it to the current chat."
                    : "Selecting a saved profile loads its configuration into the current profile."}
                </p>
              </div>
              <div className="lg:col-start-2 lg:row-start-1">
                <ProfilePresetSelect
                  profiles={profiles}
                  value={selectedConfigId}
                  currentLabel={draft.name || "Current profile"}
                  disabled={saving || loadingConfig}
                  onChange={loadProfileConfiguration}
                />
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 border-b px-4 py-2">
              <IconAction
                icon={<Upload className="size-3.5" />}
                disabled={loading || saving}
                onClick={importProfile}
              >
                Import
              </IconAction>
              <IconAction icon={<Copy className="size-3.5" />} onClick={copyProfile}>
                {copiedProfile ? "Copied" : "Copy profile"}
              </IconAction>
              {viewingPreset ? (
                <IconAction
                  icon={<RotateCcw className="size-3.5" />}
                  onClick={returnToCurrentProfile}
                >
                  Current
                </IconAction>
              ) : null}
            </div>
            <div className="divide-y">
              <TextInputRow
                label="Profile name"
                value={draft.name}
                disabled={formDisabled}
                onChange={(name) => patchDraft({ name })}
              />
              <ProviderModelRows
                value={draft.provider}
                providerGroups={providerGroups}
                disabled={formDisabled}
                onChange={(provider) => patchDraft({ provider })}
              />
              <SelectRow
                label="API mode"
                hint="Default mode for new sends from this profile."
                value={normalizeStoredCallMode(draft.call_mode)}
                options={[
                  { value: "call", label: "call" },
                  { value: "stream", label: "stream" },
                ]}
                disabled={formDisabled}
                onChange={(call_mode) =>
                  patchDraft({ call_mode: call_mode as StoredCallMode })
                }
              />
              <SelectRow
                label="Scaffold profile"
                hint="Saved scaffold bundle used by this agent profile."
                value={normalizeScaffoldProfileId(draft.scaffold_profile_id)}
                disabled={
                  formDisabled || scaffoldProfiles.length === 0
                }
                options={
                  scaffoldProfiles.length === 0
                    ? [{ value: "default", label: "Default scaffolds" }]
                    : scaffoldProfiles.map((profile) => ({
                        value: profile.id,
                        label: formatScaffoldProfileName(profile),
                      }))
                }
                onChange={(profileId) => void changeScaffoldProfile(profileId)}
              />
            </div>
          </section>

          <section className="overflow-hidden rounded-lg border bg-card">
            <div className="grid gap-3 px-4 py-3 lg:grid-cols-[minmax(0,1fr)_minmax(220px,320px)] lg:items-start">
              <div className="min-w-0">
                <h2 className="text-sm font-medium">Used by agents</h2>
                <p className="mt-1 text-sm text-muted-foreground">
                  Agents reference this profile and inherit changes without copying profile settings.
                </p>
              </div>
              <div className="min-w-0">
                {agentsUsingProfile.length === 0 ? (
                  <div className="rounded-md border bg-background/40 px-3 py-2 text-sm text-muted-foreground">
                    No agents reference this profile.
                  </div>
                ) : (
                  <div className="space-y-2">
                    {agentsUsingProfile.map((agent) => (
                      <div
                        key={agent.id}
                        className="flex items-center justify-between gap-3 rounded-md border bg-background/40 px-3 py-2"
                      >
                        <div className="min-w-0">
                          <div className="truncate text-sm font-medium">
                            {agent.name}
                          </div>
                          <div className="truncate text-xs text-muted-foreground">
                            {agent.description || agent.id}
                          </div>
                        </div>
                        <span className="shrink-0 text-xs text-muted-foreground">
                          {agent.status}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </section>

          <section className="overflow-hidden rounded-lg border bg-card">
            <div className="border-b px-4 py-3">
              <h2 className="text-sm font-medium">Agent runtime</h2>
            </div>
            <div className="divide-y">
              <SelectRow
                label="Thinking budget"
                hint="Maps to Egregore reasoning_effort."
                value={String(draft.agent_settings.reasoning_effort ?? "auto")}
                options={REASONING_EFFORT_OPTIONS.map(([value, label]) => ({
                  value,
                  label,
                }))}
                disabled={formDisabled}
                onChange={(value) => setAgentSetting("reasoning_effort", value)}
              />
              <NumberRow
                label="Max tool hops"
                hint="Provider to tool to provider hops in one user turn."
                value={draft.agent_settings.max_tool_hops}
                disabled={formDisabled}
                onChange={(value) => setAgentSetting("max_tool_hops", value)}
              />
              <NumberRow
                label="Tool retention"
                hint="Past tool calls/results kept in context."
                value={draft.agent_settings.tool_retention}
                disabled={formDisabled}
                onChange={(value) => setAgentSetting("tool_retention", value)}
              />
              <NumberRow
                label="Token budget"
                hint="Internal context pressure budget. Blank uses provider/model metadata."
                value={draft.agent_settings.token_budget}
                disabled={formDisabled}
                onChange={(value) => setAgentSetting("token_budget", value)}
              />
            </div>
          </section>

          <section className="overflow-hidden rounded-lg border bg-card">
            <div className="border-b px-4 py-3">
              <h2 className="text-sm font-medium">Auxiliaries</h2>
              <p className="mt-1 text-sm text-muted-foreground">
                Egregore-native auxiliary runtimes with their own model surface,
                wake policy, and private scaffolds.
              </p>
            </div>
            <div className="divide-y">
              <ToggleRow
                label="Enable auxiliaries"
                hint="Allow this profile to mount auxiliary runtimes."
                checked={peerAuxiliariesEnabled}
                disabled={formDisabled}
                onChange={setPeerAuxiliariesEnabled}
              />
            </div>
            {peerAuxiliariesEnabled && (
              <div className="border-t px-4 py-4">
                <div className="overflow-hidden rounded-lg border bg-background/40">
                  <div className="flex items-start gap-3 border-b px-4 py-3">
                    <div className="flex size-11 shrink-0 items-center justify-center rounded-lg bg-secondary text-foreground">
                      <Eye className="size-6" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <h3 className="text-sm font-medium">Overseer</h3>
                        <span
                          className={`rounded-full px-1.5 py-0.5 text-[10px] ${
                            overseerEnabled
                              ? "bg-[var(--lens-accent)]/15 text-[var(--lens-accent)]"
                              : "bg-secondary text-muted-foreground"
                          }`}
                        >
                          {overseerEnabled ? "enabled" : "disabled"}
                        </span>
                      </div>
                      <p className="mt-1 max-w-[36rem] text-sm text-muted-foreground">
                        Forethought runtime for active work. It wakes on tool
                        cadence, reviews the current branch, and can inject notes,
                        goals, replies, notifications, blocks, or scaffold mutations.
                      </p>
                    </div>
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      className="shrink-0"
                      onClick={openAuxiliaryProfiles}
                    >
                      Manage
                    </Button>
                  </div>
                  <div className="divide-y">
                    <ToggleRow
                      label="Enable Overseer"
                      hint="Mount one root overseer that can watch active branches."
                      checked={overseerEnabled}
                      disabled={formDisabled}
                      onChange={setOverseerEnabled}
                    />
                    {overseerEnabled && (
                      <>
                        <SelectRow
                          label="Overseer profile"
                          hint={
                            selectedOverseerProfile
                              ? formatOverseerProfileSummary(selectedOverseerProfile)
                              : "Choose a saved auxiliary profile to copy into this chat."
                          }
                          value={activeOverseerProfileId ?? ""}
                          options={[
                            { value: "", label: "Current custom" },
                            ...overseerProfiles.map((profile) => ({
                              value: profile.id,
                              label: formatOverseerProfileName(profile),
                            })),
                          ]}
                          disabled={
                            formDisabled ||
                            overseerProfiles.length === 0
                          }
                          onChange={(value) => void loadOverseerProfileIntoDraft(value)}
                        />
                        <SettingRow
                          label="Auxiliary profile editor"
                          hint="Edit model surface, wake cadence, system message, and private scaffolds in the auxiliary profile page."
                        >
                          <Button
                            type="button"
                            variant="secondary"
                            size="sm"
                            onClick={openAuxiliaryProfiles}
                          >
                            Open profiles
                          </Button>
                        </SettingRow>
                      </>
                    )}
                  </div>
                </div>
              </div>
            )}
          </section>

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

function AgentProfileDeleteDialog({
  busy,
  name,
  onCancel,
  onConfirm,
  open,
}: {
  busy: boolean;
  name: string;
  onCancel: () => void;
  onConfirm: () => void;
  open: boolean;
}) {
  if (!open) return null;
  return (
    <div className="lens-modal-overlay fixed inset-0 z-[120] flex items-center justify-center px-6 py-8">
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="agent-profile-delete-title"
        className="lens-modal-panel w-full max-w-[420px] border bg-card p-4"
      >
        <h2 id="agent-profile-delete-title" className="text-sm font-semibold">
          Delete Egregore profile "{name}"?
        </h2>
        <p className="mt-2 text-sm leading-6 text-muted-foreground">
          This removes the saved profile JSON. Existing sessions are left alone.
        </p>
        <div className="mt-5 flex justify-end gap-2">
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={busy}
            onClick={onCancel}
          >
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={busy}
            onClick={onConfirm}
            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
          >
            {busy ? <Loader2 className="size-3.5 animate-spin" /> : null}
            Delete
          </Button>
        </div>
      </section>
    </div>
  );
}

function ProfilePresetSelect({
  profiles,
  value,
  currentLabel,
  disabled,
  onChange,
}: {
  profiles: ProfileMeta[];
  value: string;
  currentLabel?: string;
  disabled?: boolean;
  onChange: (profileId: string) => void;
}) {
  const selected = profiles.find((profile) => profile.id === value);
  const fallbackLabel = currentLabel || "Current profile";
  const currentOptionLabel = `Current: ${fallbackLabel}`;
  return (
    <label className="relative flex h-9 w-full min-w-0 items-center">
      <span className="pointer-events-none absolute left-3 flex size-5 items-center justify-center rounded-md bg-background text-[10px] font-semibold text-[var(--lens-accent)]">
        Ag
      </span>
      <select
        value={value}
        disabled={disabled || profiles.length === 0}
        onChange={(event) => onChange(event.target.value)}
        title={
          selected
            ? `Load profile: ${selected.name}`
            : `Current config: ${fallbackLabel}`
        }
        className="h-9 w-full appearance-none rounded-lg border bg-secondary px-10 pr-9 text-sm outline-none focus:border-ring disabled:opacity-60"
      >
        {profiles.length === 0 ? (
          <option value="">{currentOptionLabel}</option>
        ) : (
          <>
            <option value="">{currentOptionLabel}</option>
            {profiles.map((profile) => (
              <option key={profile.id} value={profile.id}>
                {profile.name}
              </option>
            ))}
          </>
        )}
      </select>
      <ChevronDown className="pointer-events-none absolute right-3 size-4 text-muted-foreground" />
    </label>
  );
}

function formatScaffoldProfileName(profile: ScaffoldProfileMeta): string {
  const name = profile.name.trim();
  if (
    profile.id === DEFAULT_SCAFFOLD_PROFILE_ID ||
    name.toLowerCase() === "default"
  ) {
    return "Default scaffolds";
  }
  return name || profile.id;
}

function getDraftOverseerProfileId(profile: ProfileBundle): string | null {
  const value = getDraftAuxiliaries(profile).overseer;
  return typeof value === "string" && value ? value : null;
}

function getDraftAuxiliaries(profile: ProfileBundle): Record<string, string> {
  const topLevel = (profile as unknown as { auxiliaries?: unknown }).auxiliaries;
  const value =
    profile.agent_settings.auxiliaries ??
    (topLevel && typeof topLevel === "object" && !Array.isArray(topLevel)
      ? topLevel
      : null);
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).filter(
      ([, item]) => typeof item === "string" && item,
    ),
  ) as Record<string, string>;
}

function updateDraftAuxiliary(
  auxiliaries: Record<string, string>,
  kind: string,
  profileId: string | null,
): Record<string, string> {
  const next = { ...auxiliaries };
  if (profileId) {
    next[kind] = profileId;
  } else {
    delete next[kind];
  }
  return next;
}

function formatOverseerProfileName(profile: OverseerProfileMeta): string {
  return profile.name.trim() || profile.id;
}

function formatOverseerProfileSummary(profile: OverseerProfileMeta): string {
  const model = profile.provider || "inherits chat model";
  const awake = profile.first_wake || profile.overseer_awake || 2;
  const cadence = profile.cadence || profile.overseer_cadence || 5;
  const contextMode = profile.context_mode || "summary";
  const overseerMode = profile.overseer_mode || "wake";
  return `${model} · ${profile.reasoning_effort || "auto"} · ${contextMode}/${overseerMode} · first ${awake}, cadence ${cadence}`;
}

const DEFAULT_SCAFFOLD_PROFILE_ID = "default";
const DEFAULT_OVERSEER_PROFILE_ID = "overseer-default";

function normalizeScaffoldProfileId(profileId?: string | null): string {
  if (!profileId) {
    return DEFAULT_SCAFFOLD_PROFILE_ID;
  }
  return profileId;
}

function ProviderModelRows({
  disabled,
  value,
  providerGroups,
  onChange,
}: {
  disabled?: boolean;
  value: string;
  providerGroups: ProviderGroup[];
  onChange: (value: string) => void;
}) {
  const [providerName, modelId] = splitProviderId(value);
  const selectedGroup = providerGroups.find((group) => group.provider === providerName);

  return (
    <>
      <SelectRow
        label="Provider"
        value={providerName}
        options={[
          { value: "", label: "Unset" },
          ...providerGroups.map((group) => ({
            value: group.provider,
            label: group.available ? group.provider : `${group.provider} (no key)`,
            disabled: !group.available,
          })),
        ]}
        disabled={disabled}
        onChange={(nextProvider) => {
          const group = providerGroups.find((item) => item.provider === nextProvider);
          onChange(group?.models[0]?.id ?? (nextProvider ? `${nextProvider}:` : ""));
        }}
      />
      <SelectRow
        label="Model"
        hint={selectedGroup ? `Models from ${selectedGroup.provider}` : "Pick a provider first."}
        value={selectedGroup && modelId ? `${providerName}:${modelId}` : ""}
        disabled={disabled || !selectedGroup}
        options={[
          { value: "", label: "None" },
          ...(selectedGroup?.models.map((model) => ({
            value: model.id,
            label: model.label,
          })) ?? []),
        ]}
        onChange={onChange}
      />
    </>
  );
}


function splitProviderId(value: string): [string, string] {
  const index = value.indexOf(":");
  if (index < 0) return [value, ""];
  return [value.slice(0, index), value.slice(index + 1)];
}

function normalizeStoredCallMode(value: StoredCallMode): StoredCallMode {
  return value === "stream" || value === "astream" ? "stream" : "call";
}

function exportProfileConfiguration(profile: ProfileBundle) {
  return {
    name: profile.name,
    provider: profile.provider,
    scaffold_profile_id: normalizeScaffoldProfileId(profile.scaffold_profile_id),
    instructions: profile.instructions,
    scaffolds: profile.scaffolds,
    scaffold_configs: profile.scaffold_configs,
    call_mode: normalizeStoredCallMode(profile.call_mode),
    agent_settings: profile.agent_settings,
  };
}

function profileBundleFromSavedMeta(
  draft: ProfileBundle,
  saved: ProfileMeta,
): ProfileBundle {
  return {
    ...draft,
    id: saved.id,
    name: saved.name,
    provider: saved.provider,
    scaffold_profile_id: saved.scaffold_profile_id,
    scaffolds: saved.scaffolds,
    builtin: draft.builtin && draft.id === saved.id,
    created_at: saved.created_at,
    updated_at: saved.updated_at,
  };
}

function upsertProfileMeta(
  profiles: ProfileMeta[],
  saved: ProfileMeta,
): ProfileMeta[] {
  const withoutSaved = profiles.filter((profile) => profile.id !== saved.id);
  return [saved, ...withoutSaved].sort((a, b) => b.updated_at - a.updated_at);
}

function normalizeImportedProfile(
  raw: unknown,
  current: ProfileBundle,
  activeProfileId: string,
): ProfileBundle {
  if (!raw || typeof raw !== "object") {
    throw new Error("expected an object");
  }
  const input = raw as Record<string, unknown>;
  return {
    ...current,
    id: current.id || activeProfileId,
    name: typeof input.name === "string" ? input.name : current.name,
    provider: typeof input.provider === "string" ? input.provider : current.provider,
    scaffold_profile_id:
      typeof input.scaffold_profile_id === "string"
        ? normalizeScaffoldProfileId(input.scaffold_profile_id)
        : current.scaffold_profile_id,
    instructions:
      typeof input.instructions === "string"
        ? input.instructions
        : current.instructions,
    scaffolds: Array.isArray(input.scaffolds)
      ? input.scaffolds.filter((item): item is string => typeof item === "string")
      : current.scaffolds,
    scaffold_configs: isRecord(input.scaffold_configs)
      ? normalizeScaffoldConfigs(input.scaffold_configs)
      : current.scaffold_configs,
    call_mode:
      input.call_mode === "stream" || input.call_mode === "astream"
        ? "stream"
        : "call",
    agent_settings: isRecord(input.agent_settings)
      ? { ...input.agent_settings }
      : current.agent_settings,
  };
}

function normalizeScaffoldConfigs(
  raw: Record<string, unknown>,
): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (isRecord(value)) out[key] = { ...value };
  }
  return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
