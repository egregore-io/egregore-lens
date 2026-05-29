import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  ArrowLeft,
  Archive,
  ArchiveRestore,
  ChevronDown,
  Copy,
  Eye,
  FileSearch,
  FlaskConical,
  Laptop,
  Loader2,
  Moon,
  Palette,
  RotateCcw,
  Sun,
  Trash2,
  Upload,
} from "lucide-react";
import {
  APPEARANCE_PRESETS,
  DEFAULT_APPEARANCE,
  exportAppearanceSettings,
  normalizeAppearanceSettings,
  type AppearancePreset,
  type AppearanceSettings,
  type ThemeMode,
} from "@/lib/appearance";
import type { ChatRendererMode } from "@/lib/experimental";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  archiveSession,
  deleteSession,
  deleteProfile,
  getContextExplorerSnapshot,
  getOverseerProfile,
  getProfile,
  getProfileManagerSnapshot,
  getScaffoldProfile,
  listProjects,
  listProfiles,
  listSessions,
  saveCurrentProfileBundle,
  saveProfileBundle,
  type AgentMeta,
  type ProfileBundle,
  type ProfileMeta,
  type OverseerProfileMeta,
  type ScaffoldProfileMeta,
  type ProjectMeta,
  type SessionMeta,
  type StoredCallMode,
} from "@/lib/ipc";
import type { ChatMessage, ProviderGroup } from "@/lib/types";
import { useSubscribe } from "@/lib/useSubscribe";
import { useWorkspace } from "@/workspace/WorkspaceProvider";
import { useSettings } from "./SettingsContext";
import { useAppPage } from "./AppPageContext";

const THEME_OPTIONS: Array<{
  value: ThemeMode;
  label: string;
  Icon: typeof Sun;
}> = [
  { value: "light", label: "Light", Icon: Sun },
  { value: "dark", label: "Dark", Icon: Moon },
  { value: "system", label: "System", Icon: Laptop },
];

const UI_FONT_OPTIONS = [
  {
    id: "inter",
    label: "Inter",
    value:
      'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif',
  },
  {
    id: "system",
    label: "System",
    value:
      'ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
  },
  { id: "serif", label: "Serif", value: 'Georgia, "Times New Roman", serif' },
  { id: "mono", label: "Mono", value: 'ui-monospace, "JetBrains Mono", monospace' },
];

const CODE_FONT_OPTIONS = [
  {
    id: "sfmono",
    label: "SF Mono",
    value:
      '"SFMono-Medium", "SF Mono", "JetBrains Mono", Menlo, Monaco, Consolas, monospace',
  },
  { id: "jetbrains", label: "JetBrains", value: '"JetBrains Mono", monospace' },
  { id: "mono", label: "Mono", value: 'ui-monospace, Menlo, Monaco, Consolas, monospace' },
];

type SettingsSection = "appearance" | "context" | "archived" | "experimental";

export function SettingsPage() {
  const { closeSettings } = useSettings();
  const [section, setSection] = useState<SettingsSection>("appearance");

  return (
    <div className="lens-settings-page flex min-h-0 flex-1 bg-background text-foreground">
      <aside className="lens-settings-sidebar flex w-[288px] shrink-0 flex-col border-r bg-card px-2 py-10">
        <button
          type="button"
          onClick={closeSettings}
          className="lens-settings-back mb-5 flex h-9 items-center gap-2 rounded-md px-2 text-sm text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <ArrowLeft className="size-4" />
          <span>Back to app</span>
        </button>

        <nav className="flex flex-col gap-1">
          <SettingsNavItem
            active={section === "appearance"}
            icon={<Palette className="size-4" />}
            label="Appearance"
            onClick={() => setSection("appearance")}
          />
          <SettingsNavItem
            active={section === "context"}
            icon={<FileSearch className="size-4" />}
            label="Context Explorer"
            onClick={() => setSection("context")}
          />
          <SettingsNavItem
            active={section === "archived"}
            icon={<Archive className="size-4" />}
            label="Archived chats"
            onClick={() => setSection("archived")}
          />
          <SettingsNavItem
            active={section === "experimental"}
            icon={<FlaskConical className="size-4" />}
            label="Experimental"
            onClick={() => setSection("experimental")}
          />
        </nav>
      </aside>

      <main className="lens-settings-main min-w-0 flex-1 overflow-y-auto">
        <div className="lens-settings-content mx-auto w-full max-w-[648px] px-0 pb-20 pt-16">
          {section === "appearance" && <AppearancePage />}
          {section === "context" && <ContextExplorerSettingsPage />}
          {section === "archived" && <ArchivedChatsPage />}
          {section === "experimental" && <ExperimentalPage />}
        </div>
      </main>
    </div>
  );
}

function SettingsNavItem({
  active,
  icon,
  label,
  onClick,
}: {
  active: boolean;
  icon: ReactNode;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      data-active={active ? "true" : "false"}
      className={`lens-settings-nav-item flex h-8 items-center gap-3 rounded-md px-2 text-left text-sm ${
        active
          ? "bg-accent text-foreground"
          : "text-muted-foreground hover:bg-accent hover:text-foreground"
      }`}
    >
      {icon}
      <span>{label}</span>
    </button>
  );
}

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
  const { sessionId } = useWorkspace();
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
      const snapshot = await getProfileManagerSnapshot();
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
    void Promise.all([getProfile(initialProfileId), getProfileManagerSnapshot()])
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
        await getOverseerProfile(profileId);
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
      const bundle = await getScaffoldProfile(profileId);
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
        const saved = await saveProfileBundle({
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
          preset = await getProfile(saved.id);
        } catch (e) {
          console.warn("Saved profile but could not immediately reload it", e);
        }
        let nextProfiles = upsertProfileMeta(profiles, saved);
        try {
          const profileList = await listProfiles();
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
      const active = await saveCurrentProfileBundle({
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
          const snapshot = await getProfileManagerSnapshot();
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
          getProfile(profileId),
          getProfileManagerSnapshot(),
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
      const snapshot = await getProfileManagerSnapshot();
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
      await deleteProfile(editingPresetId);
      const snapshot = await getProfileManagerSnapshot();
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

function SelectRow({
  label,
  hint,
  value,
  options,
  disabled,
  onChange,
}: {
  label: string;
  hint?: string;
  value: string;
  options: Array<{ value: string; label: string; disabled?: boolean }>;
  disabled?: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <SettingRow label={label} hint={hint}>
      <label className="relative flex h-9 w-72 max-w-full items-center">
        <select
          value={value}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
          className="h-9 w-full appearance-none rounded-lg border bg-secondary px-3 pr-9 text-sm outline-none focus:border-ring disabled:opacity-60"
        >
          {options.map((option) => (
            <option key={option.value} value={option.value} disabled={option.disabled}>
              {option.label}
            </option>
          ))}
        </select>
        <ChevronDown className="pointer-events-none absolute right-3 size-4 text-muted-foreground" />
      </label>
    </SettingRow>
  );
}

function NumberRow({
  disabled,
  label,
  hint,
  value,
  onChange,
}: {
  disabled?: boolean;
  label: string;
  hint?: string;
  value: unknown;
  onChange: (value: number | null) => void;
}) {
  return (
    <SettingRow label={label} hint={hint}>
      <Input
        type="number"
        value={value == null ? "" : String(value)}
        disabled={disabled}
        placeholder="default"
        onChange={(event) => {
          const raw = event.target.value;
          if (raw === "") {
            onChange(null);
            return;
          }
          const parsed = Number.parseInt(raw, 10);
          if (!Number.isNaN(parsed)) onChange(parsed);
        }}
        className="h-9 w-72 rounded-lg text-sm"
      />
    </SettingRow>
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

function ArchivedChatsPage() {
  const [sessions, setSessions] = useState<SessionMeta[]>([]);
  const [projects, setProjects] = useState<ProjectMeta[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deletingAll, setDeletingAll] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState<
    { kind: "single"; session: SessionMeta } | { kind: "all" } | null
  >(null);
  const [busyIds, setBusyIds] = useState<Set<string>>(() => new Set());
  const [openSessionId, setOpenSessionId] = useState<string | null>(null);
  const [messageCache, setMessageCache] = useState<Record<string, ChatMessage[]>>({});
  const [previewLoadingIds, setPreviewLoadingIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [previewErrors, setPreviewErrors] = useState<Record<string, string | undefined>>(
    {},
  );

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    const [sessionResult, projectResult] = await Promise.allSettled([
      listSessions(),
      listProjects(),
    ]);
    if (sessionResult.status === "fulfilled") {
      setSessions(sessionResult.value.sessions);
    } else {
      setError(String(sessionResult.reason));
    }
    if (projectResult.status === "fulfilled") {
      setProjects(projectResult.value.projects);
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);
  useSubscribe("sessions_changed", refresh);
  useSubscribe("projects_changed", refresh);

  const archivedSessions = useMemo(
    () =>
      sessions
        .filter((session) => Boolean(session.archived_at))
        .sort((a, b) => (b.archived_at ?? b.updated_at) - (a.archived_at ?? a.updated_at)),
    [sessions],
  );
  const projectNameById = useMemo(
    () => new Map(projects.map((project) => [project.id, project.name])),
    [projects],
  );

  useEffect(() => {
    if (
      openSessionId &&
      !archivedSessions.some((session) => session.id === openSessionId)
    ) {
      setOpenSessionId(null);
    }
  }, [archivedSessions, openSessionId]);

  const loadTranscript = useCallback(
    async (session: SessionMeta) => {
      if (Object.prototype.hasOwnProperty.call(messageCache, session.id)) return;
      if (previewLoadingIds.has(session.id)) return;

      setPreviewLoadingIds((prev) => new Set(prev).add(session.id));
      setPreviewErrors((prev) => ({ ...prev, [session.id]: undefined }));

      try {
        const snapshot = await getContextExplorerSnapshot("current", session.id);
        setMessageCache((prev) => ({
          ...prev,
          [session.id]: snapshot.messages ?? [],
        }));
      } catch (e) {
        setMessageCache((prev) => ({ ...prev, [session.id]: [] }));
        setPreviewErrors((prev) => ({ ...prev, [session.id]: String(e) }));
      } finally {
        setPreviewLoadingIds((prev) => {
          const next = new Set(prev);
          next.delete(session.id);
          return next;
        });
      }
    },
    [messageCache, previewLoadingIds],
  );

  const toggleSession = useCallback(
    (session: SessionMeta) => {
      const nextOpen = openSessionId === session.id ? null : session.id;
      setOpenSessionId(nextOpen);
      if (nextOpen) void loadTranscript(session);
    },
    [loadTranscript, openSessionId],
  );

  const withBusySession = useCallback(
    async (session: SessionMeta, action: () => Promise<void>) => {
      setBusyIds((prev) => new Set(prev).add(session.id));
      setError(null);
      try {
        await action();
      } catch (e) {
        setError(String(e));
        await refresh();
      } finally {
        setBusyIds((prev) => {
          const next = new Set(prev);
          next.delete(session.id);
          return next;
        });
      }
    },
    [refresh],
  );

  const restoreSession = useCallback(
    (session: SessionMeta) =>
      withBusySession(session, async () => {
        setSessions((prev) =>
          prev.map((item) =>
            item.id === session.id ? { ...item, archived_at: null } : item,
          ),
        );
        const restored = await archiveSession(session.id, false);
        setSessions((prev) =>
          prev.map((item) => (item.id === restored.id ? restored : item)),
        );
      }),
    [withBusySession],
  );

  const permanentlyDeleteSession = useCallback(
    (session: SessionMeta) =>
      withBusySession(session, async () => {
        setSessions((prev) => prev.filter((item) => item.id !== session.id));
        await deleteSession(session.id);
      }),
    [withBusySession],
  );

  const permanentlyDeleteAllArchived = useCallback(async () => {
    if (archivedSessions.length === 0 || deletingAll) return;
    const targets = archivedSessions;
    const targetIds = new Set(targets.map((session) => session.id));
    setDeletingAll(true);
    setBusyIds((prev) => {
      const next = new Set(prev);
      for (const id of targetIds) next.add(id);
      return next;
    });
    setError(null);
    try {
      setSessions((prev) => prev.filter((session) => !targetIds.has(session.id)));
      setOpenSessionId(null);
      setMessageCache((prev) => {
        const next = { ...prev };
        for (const id of targetIds) delete next[id];
        return next;
      });
      await Promise.all(targets.map((session) => deleteSession(session.id)));
    } catch (e) {
      setError(String(e));
      await refresh();
    } finally {
      setBusyIds((prev) => {
        const next = new Set(prev);
        for (const id of targetIds) next.delete(id);
        return next;
      });
      setDeletingAll(false);
    }
  }, [archivedSessions, deletingAll, refresh]);

  const confirmArchivedDelete = useCallback(() => {
    const request = deleteConfirm;
    if (!request) return;
    setDeleteConfirm(null);
    if (request.kind === "all") {
      void permanentlyDeleteAllArchived();
      return;
    }
    permanentlyDeleteSession(request.session);
  }, [deleteConfirm, permanentlyDeleteAllArchived, permanentlyDeleteSession]);

  return (
    <div>
      <header className="mb-10 flex items-center justify-between gap-4">
        <h1 className="text-xl font-medium">Archived chats</h1>
        {archivedSessions.length > 0 ? (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={loading || deletingAll}
            onClick={() => setDeleteConfirm({ kind: "all" })}
          >
            {deletingAll ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <Trash2 className="size-3.5" />
            )}
            Delete all
          </Button>
        ) : null}
      </header>

      <section className="overflow-hidden rounded-lg border bg-card">
        {error && (
          <div className="border-b px-4 py-3 text-sm text-destructive">
            {error}
          </div>
        )}
        {loading && archivedSessions.length === 0 ? (
          <div className="flex min-h-24 items-center gap-2 px-4 py-4 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" />
            Loading archived chats
          </div>
        ) : archivedSessions.length === 0 ? (
          <div className="px-4 py-4 text-sm text-muted-foreground">
            No archived chats.
          </div>
        ) : (
          <div className="max-h-[calc(100vh-12rem)] overflow-y-auto">
            {archivedSessions.map((session) => {
              const projectName = session.project_id
                ? projectNameById.get(session.project_id)
                : null;
              const busy = busyIds.has(session.id);
              const open = openSessionId === session.id;
              const messages = messageCache[session.id] ?? [];
              const previewLoading = previewLoadingIds.has(session.id);
              const previewError = previewErrors[session.id] ?? null;

              return (
                <article key={session.id} className="border-t first:border-t-0">
                  <div
                    role="button"
                    tabIndex={0}
                    aria-expanded={open}
                    onClick={() => toggleSession(session)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        toggleSession(session);
                      }
                    }}
                    className={`grid min-h-[68px] cursor-pointer grid-cols-[minmax(0,1fr)_auto] items-center gap-4 px-4 py-3 text-left outline-none transition-colors hover:bg-accent/60 focus-visible:bg-accent ${
                      open ? "bg-accent/80 text-foreground" : ""
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="truncate text-sm font-medium">
                        {session.title}
                      </div>
                      <div className="mt-1 truncate text-xs text-muted-foreground">
                        {formatArchivedChatDate(session.archived_at ?? session.updated_at)}
                        {projectName ? ` · ${projectName}` : ""}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <Button
                        type="button"
                        variant="secondary"
                        size="xs"
                        disabled={busy}
                        onClick={(event) => {
                          event.stopPropagation();
                          restoreSession(session);
                        }}
                      >
                        {busy ? (
                          <Loader2 className="size-3 animate-spin" />
                        ) : (
                          <ArchiveRestore className="size-3" />
                        )}
                        Unarchive
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        disabled={busy}
                        title="Delete permanently"
                        aria-label={`Delete archived chat ${session.title}`}
                        className="text-muted-foreground hover:bg-destructive/15 hover:text-destructive"
                        onClick={(event) => {
                          event.stopPropagation();
                          setDeleteConfirm({ kind: "single", session });
                        }}
                      >
                        <Trash2 className="size-3" />
                      </Button>
                      <ChevronDown
                        className={`size-4 text-muted-foreground transition-transform ${
                          open ? "rotate-180" : ""
                        }`}
                      />
                    </div>
                  </div>

                  {open && (
                    <ArchivedChatTranscript
                      session={session}
                      messages={messages}
                      loading={previewLoading}
                      error={previewError}
                    />
                  )}
                </article>
              );
            })}
          </div>
        )}
      </section>
      <ArchivedChatsDeleteDialog
        request={deleteConfirm}
        count={archivedSessions.length}
        busy={deletingAll}
        onCancel={() => setDeleteConfirm(null)}
        onConfirm={confirmArchivedDelete}
      />
    </div>
  );
}

function ArchivedChatTranscript({
  session,
  messages,
  loading,
  error,
}: {
  session: SessionMeta;
  messages: ChatMessage[];
  loading: boolean;
  error: string | null;
}) {
  return (
    <div className="px-4 pb-4">
      <div className="overflow-hidden rounded-lg border bg-background/50">
        <div className="flex min-h-10 items-center justify-between gap-4 border-b px-3 py-2 text-xs text-muted-foreground">
          <span className="truncate">
            {messages.length} message{messages.length === 1 ? "" : "s"}
          </span>
          <span className="truncate">id: {session.id}</span>
        </div>

        <div className="h-[min(430px,48vh)] min-h-[260px] overflow-y-auto px-4 py-4 [scrollbar-gutter:stable]">
          {loading ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" />
              Loading transcript
            </div>
          ) : error ? (
            <div className="text-sm text-destructive">{error}</div>
          ) : messages.length === 0 ? (
            <div className="text-sm text-muted-foreground">
              No cached transcript for this chat.
            </div>
          ) : (
            <div className="flex flex-col gap-5">
              {messages.map((message, index) => (
                <article
                  key={message.id || `${message.role}-${index}`}
                  className={`flex flex-col gap-1 ${
                    message.role === "user" ? "items-end" : "items-start"
                  }`}
                >
                  <div className="px-1 text-[11px] font-medium uppercase tracking-[0.04em] text-muted-foreground">
                    {message.role}
                    {message.timestamp ? ` · ${formatPreviewTime(message.timestamp)}` : ""}
                  </div>
                  <div
                    className={`max-w-full whitespace-pre-wrap break-words text-sm leading-6 ${
                      message.role === "user"
                        ? "rounded-2xl bg-accent px-3 py-2 text-accent-foreground md:max-w-[88%]"
                        : "w-full"
                    }`}
                  >
                    {message.content}
                  </div>
                </article>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function ArchivedChatsDeleteDialog({
  busy,
  count,
  onCancel,
  onConfirm,
  request,
}: {
  busy: boolean;
  count: number;
  onCancel: () => void;
  onConfirm: () => void;
  request: { kind: "single"; session: SessionMeta } | { kind: "all" } | null;
}) {
  if (!request) return null;
  const title =
    request.kind === "all"
      ? `Delete all ${count} archived chats?`
      : `Delete "${request.session.title}" permanently?`;
  const body =
    request.kind === "all"
      ? "This permanently deletes every archived chat. This cannot be undone."
      : "This permanently deletes this archived chat. This cannot be undone.";

  return (
    <div className="lens-modal-overlay fixed inset-0 z-[120] flex items-center justify-center px-6 py-8">
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="archived-delete-title"
        className="lens-modal-panel w-full max-w-[420px] border bg-card p-4"
      >
        <h2 id="archived-delete-title" className="text-sm font-semibold">
          {title}
        </h2>
        <p className="mt-2 text-sm leading-6 text-muted-foreground">{body}</p>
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

function ExperimentalPage() {
  const { experimental, updateExperimental } = useSettings();

  return (
    <div>
      <header className="mb-10">
        <h1 className="text-xl font-medium">Experimental</h1>
      </header>

      <section className="overflow-hidden rounded-lg border bg-card">
        <div className="divide-y">
          <ChatRendererRow
            value={experimental.chatRenderer}
            onChange={(chatRenderer) => updateExperimental({ chatRenderer })}
          />
          <TextInputRow
            label="External editor command"
            hint="Optional. Leave blank to use the OS default opener; use {path} if the command needs a placeholder."
            value={experimental.externalEditorCommand}
            placeholder="xdg-open {path}"
            onChange={(externalEditorCommand) =>
              updateExperimental({ externalEditorCommand })
            }
          />
        </div>
      </section>
    </div>
  );
}

function ContextExplorerSettingsPage() {
  const { experimental, updateExperimental } = useSettings();

  return (
    <div>
      <header className="mb-10">
        <h1 className="text-xl font-medium">Context Explorer</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          Compare the PACT context tree with the last actual provider request.
        </p>
      </header>

      <section className="overflow-hidden rounded-lg border bg-card">
        <div className="divide-y">
          <ToggleRow
            label="Show context comparison"
            hint="Controls the side-panel inspector. The provider request is still redacted before it reaches the UI."
            checked={experimental.contextExplorerEnabled}
            onChange={(contextExplorerEnabled) =>
              updateExperimental({ contextExplorerEnabled })
            }
          />
          <NumberRow
            label="Preview character limit"
            hint="Maximum JSON characters shown per side before truncation."
            value={experimental.contextExplorerMaxChars}
            onChange={(value) =>
              updateExperimental({
                contextExplorerMaxChars: value ?? 24_000,
              })
            }
          />
          <ToggleRow
            label="Show request metadata"
            hint="Provider, capture time, message count, and tool count."
            checked={experimental.contextExplorerShowMetadata}
            onChange={(contextExplorerShowMetadata) =>
              updateExperimental({ contextExplorerShowMetadata })
            }
          />
        </div>
      </section>
    </div>
  );
}

function AppearancePage() {
  const { appearance, updateAppearance, replaceAppearance } = useSettings();
  const [copied, setCopied] = useState(false);
  const activePreset = useMemo(() => findPreset(appearance), [appearance]);

  const setThemeMode = (themeMode: ThemeMode) => {
    const base =
      themeMode === "light"
        ? APPEARANCE_PRESETS.find((preset) => preset.id === "paper")
        : APPEARANCE_PRESETS.find((preset) => preset.id === "codex");
    updateAppearance({
      ...(base?.settings ?? {}),
      themeMode,
    });
  };

  const applyPreset = (presetId: string) => {
    const preset = APPEARANCE_PRESETS.find((item) => item.id === presetId);
    if (!preset) return;
    updateAppearance(preset.settings);
  };

  const copyTheme = () => {
    const text = exportAppearanceSettings(appearance);
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    });
  };

  const importTheme = () => {
    const raw = window.prompt("Paste a Lens appearance theme JSON object:");
    if (!raw) return;
    try {
      replaceAppearance(normalizeAppearanceSettings(JSON.parse(raw)));
    } catch {
      window.alert("That theme JSON could not be parsed.");
    }
  };

  return (
    <div>
      <header className="mb-10">
        <h1 className="text-xl font-medium">Appearance</h1>
      </header>

      <div className="flex flex-col gap-3">
        <section className="overflow-hidden rounded-lg border bg-card">
          <ThemeChooser value={appearance.themeMode} onChange={setThemeMode} />
          <ThemePreview appearance={appearance} />
        </section>

        <section className="overflow-hidden rounded-lg border bg-card">
          <div className="grid min-h-14 grid-cols-[1fr_auto_auto_auto] items-center gap-3 px-4">
            <h2 className="text-base text-muted-foreground">
              {appearance.themeMode === "light" ? "Light" : "Dark"} theme
            </h2>
            <IconAction icon={<Upload className="size-3.5" />} onClick={importTheme}>
              Import
            </IconAction>
            <IconAction icon={<Copy className="size-3.5" />} onClick={copyTheme}>
              {copied ? "Copied" : "Copy theme"}
            </IconAction>
            <PresetSelect
              activePreset={activePreset}
              presets={APPEARANCE_PRESETS}
              onChange={applyPreset}
            />
          </div>

          <div className="divide-y">
            <ColorRow
              label="Accent"
              value={appearance.accent}
              onChange={(accent) => updateAppearance({ accent })}
            />
            <ColorRow
              label="Background"
              value={appearance.background}
              onChange={(background) => updateAppearance({ background })}
            />
            <ColorRow
              label="Foreground"
              value={appearance.foreground}
              onChange={(foreground) => updateAppearance({ foreground })}
            />
            <FontFamilyRow
              label="UI font"
              options={UI_FONT_OPTIONS}
              value={appearance.uiFont}
              onChange={(uiFont) => updateAppearance({ uiFont })}
            />
            <FontFamilyRow
              label="Code font"
              options={CODE_FONT_OPTIONS}
              value={appearance.codeFont}
              onChange={(codeFont) => updateAppearance({ codeFont })}
            />
            <ToggleRow
              label="Translucent sidebar"
              checked={appearance.translucentSidebar}
              onChange={(translucentSidebar) =>
                updateAppearance({ translucentSidebar })
              }
            />
            <SliderRow
              label="Contrast"
              value={appearance.contrast}
              min={0}
              max={100}
              onChange={(contrast) => updateAppearance({ contrast })}
            />
          </div>
        </section>

        <section className="overflow-hidden rounded-lg border bg-card">
          <div className="divide-y">
            <FontSizeRow
              label="UI font size"
              hint="Adjust the Lens UI text scale"
              value={appearance.uiFontSize}
              min={10}
              max={32}
              suffix="px"
              onChange={(uiFontSize) => updateAppearance({ uiFontSize })}
            />
            <FontSizeRow
              label="Chat font size"
              hint="Adjust only the chat transcript text"
              value={appearance.chatFontSize}
              min={10}
              max={32}
              suffix="px"
              onChange={(chatFontSize) => updateAppearance({ chatFontSize })}
            />
            <SliderRow
              label="Chat width"
              hint="Maximum width for the transcript and composer."
              value={appearance.chatWidth}
              min={40}
              max={72}
              suffix="rem"
              onChange={(chatWidth) => updateAppearance({ chatWidth })}
            />
            <FontSizeRow
              label="Code font size"
              hint="Adjust the base size used for code across chats and files"
              value={appearance.codeFontSize}
              min={6}
              max={96}
              suffix="px"
              onChange={(codeFontSize) => updateAppearance({ codeFontSize })}
            />
          </div>
        </section>

        <div className="pt-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => replaceAppearance(DEFAULT_APPEARANCE)}
          >
            <RotateCcw className="size-3.5" />
            Reset Appearance
          </Button>
        </div>
      </div>
    </div>
  );
}

function ThemeChooser({
  value,
  onChange,
}: {
  value: ThemeMode;
  onChange: (value: ThemeMode) => void;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-4 px-3 py-3">
      <div>
        <h2 className="text-sm font-medium">Theme</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Use light, dark, or match your system
        </p>
      </div>
      <div className="flex items-center gap-1">
        {THEME_OPTIONS.map(({ value: option, label, Icon }) => (
          <button
            key={option}
            type="button"
            onClick={() => onChange(option)}
            aria-pressed={value === option}
            className={`flex h-8 items-center gap-1.5 rounded-full px-3 text-sm transition-colors ${
              value === option
                ? "bg-secondary text-foreground"
                : "text-muted-foreground hover:bg-accent hover:text-foreground"
            }`}
          >
            <Icon className="size-4" />
            <span>{label}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

function ThemePreview({ appearance }: { appearance: AppearanceSettings }) {
  return (
    <div className="overflow-hidden border-t bg-[#0d0d0f]">
      <div
        className="flex min-h-12 items-center gap-3 border-b border-white/10 px-4"
        style={{
          color: appearance.foreground,
          fontFamily: appearance.uiFont,
          fontSize: `${appearance.uiFontSize}px`,
        }}
      >
        <span className="size-2 rounded-full" style={{ background: appearance.accent }} />
        <div className="min-w-0">
          <div className="truncate">The quick brown fox jumps over the lazy dog.</div>
          <div className="truncate opacity-60" style={{ fontSize: "0.82em" }}>
            UI font preview · {appearance.uiFontSize}px
          </div>
        </div>
        <button
          type="button"
          className="ml-auto shrink-0 rounded-md border border-white/15 px-2 py-0.5"
          style={{ fontSize: `${appearance.uiFontSize}px` }}
        >
          Button
        </button>
      </div>
      <div
        className="font-mono"
        style={{
          fontFamily: appearance.codeFont,
          fontSize: `${appearance.codeFontSize}px`,
        }}
      >
        <div className="border-b border-white/10 px-4 py-2 text-emerald-300">
          <span className="text-muted-foreground">// Code font preview · </span>
          <span>{appearance.codeFontSize}px</span>
        </div>
      <div className="grid min-h-[114px] grid-cols-2">
        <PreviewPane danger appearance={appearance} />
        <PreviewPane appearance={appearance} />
      </div>
      </div>
    </div>
  );
}

function PreviewPane({
  danger,
  appearance,
}: {
  danger?: boolean;
  appearance: AppearanceSettings;
}) {
  return (
    <div
      className={`relative overflow-hidden px-4 py-3 ${
        danger ? "bg-red-950/35" : "bg-green-950/35"
      }`}
    >
      <div
        className="absolute inset-y-0 left-0 w-1"
        style={{ background: danger ? "#ef4444" : appearance.accent }}
      />
      {[
        ["1", "const themePreview: ThemeConfig = {"],
        ["2", danger ? '  surface: "sidebar",' : '  surface: "sidebar-elevated",'],
        ["3", danger ? '  accent: "#2563eb",' : `  accent: "${appearance.accent}",`],
        ["4", `  contrast: ${appearance.contrast},`],
        ["5", "};"],
      ].map(([line, code]) => (
        <div key={line} className="grid grid-cols-[2rem_1fr] gap-3 leading-6">
          <span className={danger ? "text-red-400" : "text-emerald-400"}>
            {line}
          </span>
          <span className="truncate text-orange-300">{code}</span>
        </div>
      ))}
    </div>
  );
}

function PresetSelect({
  activePreset,
  presets,
  onChange,
}: {
  activePreset: AppearancePreset | null;
  presets: AppearancePreset[];
  onChange: (presetId: string) => void;
}) {
  return (
    <label className="relative flex h-9 min-w-56 items-center">
      <span className="pointer-events-none absolute left-4 text-xs font-semibold text-[var(--lens-accent)]">
        Aa
      </span>
      <select
        value={activePreset?.id ?? ""}
        onChange={(event) => onChange(event.target.value)}
        title="Theme preset"
        className="h-9 w-full appearance-none rounded-lg border bg-secondary px-10 pr-9 text-sm outline-none focus:border-ring"
      >
        <option value="" disabled>
          Custom
        </option>
        {presets.map((preset) => (
          <option key={preset.id} value={preset.id}>
            {preset.name}
          </option>
        ))}
      </select>
      <ChevronDown className="pointer-events-none absolute right-3 size-4 text-muted-foreground" />
    </label>
  );
}

function IconAction({
  icon,
  children,
  disabled,
  onClick,
}: {
  icon: ReactNode;
  children: ReactNode;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className="flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md px-2 text-sm text-muted-foreground hover:bg-accent hover:text-foreground disabled:cursor-default disabled:opacity-45 disabled:hover:bg-transparent disabled:hover:text-muted-foreground"
    >
      {icon}
      <span>{children}</span>
    </button>
  );
}

function ColorRow({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  const [draft, setDraft] = useState(value.toUpperCase());

  useEffect(() => {
    setDraft(value.toUpperCase());
  }, [value]);

  return (
    <SettingRow label={label}>
      <div
        className="flex w-36 items-center gap-2 rounded-lg px-2 py-1.5 text-xs"
        style={{ background: value, color: readableText(value) }}
      >
        <input
          type="color"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          title={`${label} color`}
          aria-label={`${label} color`}
          className="size-4 shrink-0 rounded-full border bg-transparent p-0"
        />
        <Input
          value={draft}
          onChange={(event) => {
            const next = event.target.value.toUpperCase();
            setDraft(next);
            if (/^#[0-9A-F]{6}$/.test(next)) onChange(next);
          }}
          onBlur={() => {
            if (!/^#[0-9A-F]{6}$/.test(draft)) setDraft(value.toUpperCase());
          }}
          className="h-6 border-0 bg-transparent px-0 text-xs shadow-none focus-visible:ring-0"
          style={{ color: "inherit" }}
        />
      </div>
    </SettingRow>
  );
}

function FontFamilyRow({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: Array<{ id: string; label: string; value: string }>;
  value: string;
  onChange: (value: string) => void;
}) {
  const selectedOption = options.find((option) => option.value === value);

  return (
    <SettingRow label={label}>
      <div className="flex items-center gap-2">
        <label className="relative flex h-9 w-32 items-center">
          <select
            value={selectedOption?.id ?? "custom"}
            onChange={(event) => {
              const option = options.find((item) => item.id === event.target.value);
              if (option) onChange(option.value);
            }}
            className="h-9 w-full appearance-none rounded-lg border bg-secondary px-3 pr-8 text-sm outline-none focus:border-ring"
          >
            <option value="custom" disabled>
              Custom
            </option>
            {options.map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
          </select>
          <ChevronDown className="pointer-events-none absolute right-2.5 size-4 text-muted-foreground" />
        </label>
        <Input
          value={value}
          onChange={(event) => onChange(event.target.value)}
          className="h-9 w-72 rounded-lg text-sm"
        />
      </div>
    </SettingRow>
  );
}

function ToggleRow({
  label,
  hint,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  hint?: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <SettingRow label={label} hint={hint}>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className={`relative h-6 w-10 rounded-full transition-colors disabled:cursor-default disabled:opacity-50 ${
          checked ? "bg-[var(--lens-accent)]" : "bg-secondary"
        }`}
      >
        <span
          className={`absolute left-0 top-1 size-4 rounded-full bg-white transition-transform ${
            checked ? "translate-x-5" : "translate-x-1"
          }`}
        />
      </button>
    </SettingRow>
  );
}

function ChatRendererRow({
  value,
  onChange,
}: {
  value: ChatRendererMode;
  onChange: (value: ChatRendererMode) => void;
}) {
  return (
    <SettingRow label="Chat renderer" hint="Switch between DOM, Codex-shaped turns, and pure canvas.">
      <div className="flex h-8 items-center rounded-lg border bg-secondary p-0.5 text-sm">
        {[
          ["dom", "DOM + Pretext"],
          ["codex", "Codex turns"],
          ["canvas", "Canvas"],
        ].map(([mode, label]) => {
          const selected = value === mode;
          return (
            <button
              key={mode}
              type="button"
              aria-pressed={selected}
              onClick={() => onChange(mode as ChatRendererMode)}
              className={`h-7 rounded-md px-3 transition-colors ${
                selected
                  ? "bg-background text-foreground shadow-sm"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              {label}
            </button>
          );
        })}
      </div>
    </SettingRow>
  );
}

function TextInputRow({
  disabled,
  label,
  hint,
  value,
  placeholder,
  onChange,
}: {
  disabled?: boolean;
  label: string;
  hint?: string;
  value: string;
  placeholder?: string;
  onChange: (value: string) => void;
}) {
  return (
    <SettingRow label={label} hint={hint}>
      <Input
        value={value}
        disabled={disabled}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
        className="h-9 w-72 rounded-lg text-sm"
      />
    </SettingRow>
  );
}

function SliderRow({
  label,
  hint,
  value,
  min,
  max,
  suffix,
  onChange,
}: {
  label: string;
  hint?: string;
  value: number;
  min: number;
  max: number;
  suffix?: string;
  onChange: (value: number) => void;
}) {
  return (
    <SettingRow label={label} hint={hint}>
      <div className="flex w-52 items-center gap-3">
        <input
          type="range"
          min={min}
          max={max}
          value={value}
          onChange={(event) => onChange(Number(event.target.value))}
          className="h-2 flex-1 accent-[var(--lens-accent)]"
        />
        <span className="w-14 text-right text-sm tabular-nums text-muted-foreground">
          {value}
          {suffix}
        </span>
      </div>
    </SettingRow>
  );
}

function FontSizeRow({
  label,
  hint,
  value,
  min,
  max,
  suffix,
  onChange,
}: {
  label: string;
  hint?: string;
  value: number;
  min: number;
  max: number;
  suffix: string;
  onChange: (value: number) => void;
}) {
  const [draft, setDraft] = useState(String(value));

  useEffect(() => {
    setDraft(String(value));
  }, [value]);

  const commit = (raw: string) => {
    const next = Number(raw);
    if (!Number.isFinite(next)) return;
    onChange(Math.min(max, Math.max(min, next)));
  };

  return (
    <SettingRow label={label} hint={hint}>
      <div className="flex items-center gap-2">
        <Input
          type="number"
          value={draft}
          min={min}
          max={max}
          onChange={(event) => {
            const raw = event.target.value;
            setDraft(raw);
            if (raw !== "") commit(raw);
          }}
          onBlur={() => {
            if (draft === "") {
              setDraft(String(value));
              return;
            }
            commit(draft);
          }}
          className="h-8 w-20 rounded-lg text-center"
        />
        <span className="text-sm text-muted-foreground">{suffix}</span>
      </div>
    </SettingRow>
  );
}

function SettingRow({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <div className="grid min-h-12 grid-cols-[minmax(0,1fr)_auto] items-center gap-4 px-4 py-2">
      <div className="min-w-0">
        <div className="text-sm">{label}</div>
        {hint && <div className="mt-1 text-sm text-muted-foreground">{hint}</div>}
      </div>
      {children}
    </div>
  );
}

function findPreset(settings: AppearanceSettings): AppearancePreset | null {
  return (
    APPEARANCE_PRESETS.find((preset) =>
      (Object.keys(preset.settings) as Array<keyof AppearancePreset["settings"]>).every(
        (key) => preset.settings[key] === settings[key],
      ),
    ) ?? null
  );
}

function readableText(hex: string): string {
  const raw = hex.replace("#", "");
  const r = Number.parseInt(raw.slice(0, 2), 16);
  const g = Number.parseInt(raw.slice(2, 4), 16);
  const b = Number.parseInt(raw.slice(4, 6), 16);
  const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return luminance > 0.58 ? "#111111" : "#ffffff";
}

function formatArchivedChatDate(ms: number): string {
  if (!ms) return "Unknown date";
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(ms));
}

function formatPreviewTime(ms: number): string {
  if (!ms) return "";
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(ms));
}
