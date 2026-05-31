import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Wrench } from "lucide-react";
import type {
  ActiveProfileResult,
  OverseerProfileBundle,
  OverseerProfileMeta,
  ProfileMeta,
  ScaffoldProfileBundle,
  ScaffoldProfileMeta,
  ScaffoldSchema,
} from "@/ports";
import type { ScaffoldInfo } from "@/lib/types";
import { listPaneContributions } from "@/ui/workbench/protocol";
import { useSubscribe } from "@/lib/useSubscribe";
import { useProfilePort } from "@/stores/ai/profiles";
import { useProfileManagerPort } from "@/stores/ai/profileManager";
import { useAppPage } from "@/stores/workbench/appChrome";
import {
  ScaffoldDetailPage,
  normalizeScaffoldProfileId,
  uniqueProfileName,
} from "./MarketplaceScaffoldViews";
import { AgentProfilePage } from "./SettingsPage";
import {
  ProfileDeleteDialog,
} from "./marketplace/CatalogWidgets";
import {
  CREATE_AGENT_PROFILE_ID,
  CREATE_OVERSEER_PROFILE_ID,
  CREATE_SCAFFOLD_PROFILE_ID,
  DEFAULT_OVERSEER_FIRST_WAKE_INGRESS_TEMPLATE,
  DEFAULT_OVERSEER_INTROSPECTION_REQUEST_TEMPLATE,
  DEFAULT_OVERSEER_RECURRING_WAKE_INGRESS_TEMPLATE,
  DEFAULT_OVERSEER_WAKE_INGRESS_TEMPLATE,
  DEFAULT_SCAFFOLD_PROFILE_ID,
} from "./marketplace/constants";
import {
  OverseerProfilePage,
} from "./marketplace/editors/OverseerProfilePage";
import {
  OverseerRuntimePage,
} from "./marketplace/editors/OverseerRuntimePage";
import { ScaffoldProfilePage } from "./marketplace/editors/ScaffoldProfilePage";
import {
  isMarketplaceView,
  marketplaceHistoryEntriesEqual,
} from "./marketplace/navigation";
import {
  getActiveOverseerProfileId,
  isDefaultAgentProfile,
  isDefaultOverseerProfile,
  isDefaultScaffoldProfile,
  isOverseerEnabled,
  profileUiTrace,
} from "./marketplace/profileHelpers";
import { ProfilesCatalog } from "./marketplace/ProfilesCatalog";
import { ScaffoldsMarketplace } from "./marketplace/ScaffoldsMarketplace";
import type {
  CatalogTab,
  MarketplaceHistoryEntry,
  MarketplaceView,
  ProfileDeleteRequest,
} from "./marketplace/types";
export function MarketplacePage({ initialTab }: { initialTab: CatalogTab }) {
  const {
    activeProfile: workspaceProfile,
    refreshProfiles,
    switchProfile,
  } = useProfilePort();
  const profileManager = useProfileManagerPort();
  const { activeIntent, openPage } = useAppPage();
  const [tab, setTab] = useState<CatalogTab>(initialTab);
  const [view, setView] = useState<MarketplaceView>({ kind: "catalog" });
  const [query, setQuery] = useState("");
  const [activeProfile, setActiveProfile] = useState<ActiveProfileResult | null>(
    workspaceProfile,
  );
  const [selectedScaffoldProfile, setSelectedScaffoldProfile] =
    useState<ScaffoldProfileBundle | null>(null);
  const [scaffoldProfiles, setScaffoldProfiles] = useState<
    ScaffoldProfileMeta[]
  >([]);
  const [agentProfiles, setAgentProfiles] = useState<ProfileMeta[]>([]);
  const [overseerProfiles, setOverseerProfiles] = useState<
    OverseerProfileMeta[]
  >([]);
  const [selectedOverseerProfile, setSelectedOverseerProfile] =
    useState<OverseerProfileBundle | null>(null);
  const [scaffolds, setScaffolds] = useState<ScaffoldInfo[]>([]);
  const [schemas, setSchemas] = useState<ScaffoldSchema[]>([]);
  const [loading, setLoading] = useState(false);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [switchingProfileId, setSwitchingProfileId] = useState<string | null>(
    null,
  );
  const [currentOverseerDraftProfileId, setCurrentOverseerDraftProfileId] =
    useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [deleteRequest, setDeleteRequest] =
    useState<ProfileDeleteRequest | null>(null);
  const selectedScaffoldProfileIdRef = useRef<string | null>(null);
  const refreshSeqRef = useRef(0);
  const refreshTimerRef = useRef<number | null>(null);
  const navHistoryRef = useRef<{
    applying: boolean;
    entries: MarketplaceHistoryEntry[];
    index: number;
  }>({ applying: false, entries: [], index: -1 });

  const publishNavState = useCallback(() => {
    const history = navHistoryRef.current;
    window.dispatchEvent(
      new CustomEvent("lens:marketplace-nav-state", {
        detail: {
          activePage: history.entries[history.index]?.tab ?? tab,
          view: history.entries[history.index]?.view ?? view,
          canGoBack: history.index > 0,
          canGoForward:
            history.index >= 0 && history.index < history.entries.length - 1,
        },
      }),
    );
  }, [tab, view]);

  useEffect(() => {
    const entry: MarketplaceHistoryEntry = { tab, view };
    const history = navHistoryRef.current;
    if (history.applying) {
      history.applying = false;
      publishNavState();
      return;
    }
    const current = history.entries[history.index];
    if (current && marketplaceHistoryEntriesEqual(current, entry)) {
      publishNavState();
      return;
    }
    history.entries = [...history.entries.slice(0, history.index + 1), entry];
    history.index = history.entries.length - 1;
    publishNavState();
  }, [publishNavState, tab, view]);

  useEffect(() => {
    const restore = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const nextTab = event.detail?.tab;
      const nextView = event.detail?.view;
      if (
        (nextTab !== "profiles" && nextTab !== "scaffolds") ||
        !isMarketplaceView(nextView)
      ) {
        return;
      }
      const history = navHistoryRef.current;
      const entry = { tab: nextTab, view: nextView };
      const existingIndex = history.entries.findIndex((item) =>
        marketplaceHistoryEntriesEqual(item, entry),
      );
      if (existingIndex >= 0) {
        history.index = existingIndex;
      } else {
        history.entries = [...history.entries.slice(0, history.index + 1), entry];
        history.index = history.entries.length - 1;
      }
      history.applying = true;
      setTab(nextTab);
      setView(nextView);
      setQuery("");
      publishNavState();
    };
    const navigate = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const delta = event.detail?.delta === 1 ? 1 : -1;
      const history = navHistoryRef.current;
      const nextIndex = history.index + delta;
      const next = history.entries[nextIndex];
      if (!next) {
        publishNavState();
        return;
      }
      history.index = nextIndex;
      history.applying = true;
      setTab(next.tab);
      setView(next.view);
      setQuery("");
      publishNavState();
    };
    window.addEventListener("lens:marketplace-restore", restore);
    window.addEventListener("lens:marketplace-navigate", navigate);
    publishNavState();
    return () => {
      window.removeEventListener("lens:marketplace-restore", restore);
      window.removeEventListener("lens:marketplace-navigate", navigate);
    };
  }, [publishNavState]);

  useEffect(() => {
    setTab(initialTab);
    if (!activeIntent) setView({ kind: "catalog" });
    setQuery("");
  }, [activeIntent, initialTab]);
  useEffect(() => {
    if (!activeIntent) return;
    setQuery("");
    if (activeIntent.kind === "catalog") {
      setTab(initialTab);
      setView({ kind: "catalog" });
      return;
    }
    if (activeIntent.kind === "auxiliaries") {
      setTab("profiles");
      setView({ kind: "auxiliaries" });
      return;
    }
    if (activeIntent.kind === "agent-profile") {
      setTab("profiles");
      setView({ kind: "agent", profileId: activeIntent.profileId });
    }
  }, [activeIntent, initialTab]);
  useEffect(() => {
    setActiveProfile(workspaceProfile);
  }, [workspaceProfile]);

  useEffect(() => {
    selectedScaffoldProfileIdRef.current = selectedScaffoldProfile?.id ?? null;
  }, [selectedScaffoldProfile?.id]);

  const refresh = useCallback(async (preferredScaffoldProfileId?: unknown) => {
    const seq = refreshSeqRef.current + 1;
    refreshSeqRef.current = seq;
    const preferredId =
      typeof preferredScaffoldProfileId === "string"
        ? preferredScaffoldProfileId
        : undefined;
    setLoading(true);
    setError(null);
    try {
      const snapshot = await profileManager.getProfileManagerSnapshot();
      const active = workspaceProfile ?? snapshot.active;
      const selectedId = normalizeScaffoldProfileId(
        preferredId ||
          selectedScaffoldProfileIdRef.current ||
          active.bundle.scaffold_profile_id ||
          DEFAULT_SCAFFOLD_PROFILE_ID,
      );
      const bundle = await profileManager.getScaffoldProfile(selectedId).catch(() =>
        profileManager.getScaffoldProfile(DEFAULT_SCAFFOLD_PROFILE_ID),
      );
      if (seq !== refreshSeqRef.current) return;
      setActiveProfile(active);
      setAgentProfiles(snapshot.profiles);
      setOverseerProfiles(snapshot.overseer_profiles);
      setScaffoldProfiles(snapshot.scaffold_profiles);
      setSelectedScaffoldProfile(bundle);
      setScaffolds(snapshot.scaffolds);
      setSchemas(snapshot.scaffold_schemas);
    } catch (e) {
      if (seq !== refreshSeqRef.current) return;
      setError(String(e));
    } finally {
      if (seq === refreshSeqRef.current) {
        setLoading(false);
      }
    }
  }, [workspaceProfile]);

  useEffect(() => {
    void refresh();
  }, [refresh]);
  const scheduleRefresh = useCallback(() => {
    if (refreshTimerRef.current !== null) {
      window.clearTimeout(refreshTimerRef.current);
    }
    refreshTimerRef.current = window.setTimeout(() => {
      refreshTimerRef.current = null;
      void refresh();
    }, 75);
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
  useSubscribe("overseer_profiles_changed", scheduleRefresh);
  useSubscribe("scaffold_profiles_changed", scheduleRefresh);
  useSubscribe("scaffold_configs_changed", scheduleRefresh);

  useEffect(() => {
    const openAgentProfile = (event: Event) => {
      if (!(event instanceof CustomEvent)) return;
      const profileId = event.detail?.profileId;
      if (typeof profileId !== "string" || !profileId) return;
      openPage("profiles", { kind: "agent-profile", profileId });
      setTab("profiles");
      setView({ kind: "agent", profileId });
      setQuery("");
    };
    const resetView = () => {
      setView({ kind: "catalog" });
      setQuery("");
    };
    const openAuxiliaries = () => {
      openPage("profiles", { kind: "auxiliaries" });
      setTab("profiles");
      setView({ kind: "auxiliaries" });
      setQuery("");
    };
    window.addEventListener(
      "lens:marketplace-open-agent-profile",
      openAgentProfile,
    );
    window.addEventListener("lens:marketplace-reset-view", resetView);
    window.addEventListener(
      "lens:marketplace-open-peer-auxiliaries",
      openAuxiliaries,
    );
    window.addEventListener(
      "lens:marketplace-open-auxiliaries",
      openAuxiliaries,
    );
    return () => {
      window.removeEventListener(
        "lens:marketplace-open-agent-profile",
        openAgentProfile,
      );
      window.removeEventListener("lens:marketplace-reset-view", resetView);
      window.removeEventListener(
        "lens:marketplace-open-peer-auxiliaries",
        openAuxiliaries,
      );
      window.removeEventListener(
        "lens:marketplace-open-auxiliaries",
        openAuxiliaries,
      );
    };
  }, [openPage]);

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
      refreshProfiles,
      switchProfile,
      switchingProfileId,
    ],
  );

  const schemaById = useMemo(
    () => new Map(schemas.map((schema) => [schema.scaffold_id, schema])),
    [schemas],
  );
  const surfaceById = useMemo(
    () =>
      new Map(
        listPaneContributions().map((contribution) => [
          contribution.id,
          contribution,
        ]),
      ),
    [],
  );
  const activeScaffoldProfileId =
    normalizeScaffoldProfileId(activeProfile?.bundle.scaffold_profile_id);

  const filteredScaffolds = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return scaffolds;
    return scaffolds.filter((scaffold) => {
      const schema = schemaById.get(scaffold.id);
      const hay = [
        scaffold.id,
        scaffold.label,
        scaffold.description,
        schema?.label,
        schema?.description,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return hay.includes(needle);
    });
  }, [query, scaffolds, schemaById]);

  const openScaffoldProfile = useCallback(async (profileId: string) => {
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
  }, []);

  const openOverseerProfile = useCallback(async (profileId: string) => {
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
  }, []);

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
  }, [
    activeProfile?.bundle,
    activeScaffoldProfileId,
    agentProfiles,
  ]);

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
  }, [scaffoldProfiles, selectedScaffoldProfile]);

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
  }, [overseerProfiles]);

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
    [refreshProfiles],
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
    [refreshProfiles],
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
    [refresh],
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
    [refresh, refreshProfiles],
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
      refresh,
      refreshProfiles,
      selectedOverseerProfile?.id,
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
    [activeScaffoldProfileId, refreshProfiles],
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
    [refresh, refreshProfiles, selectedScaffoldProfile?.id],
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
    [persistScaffoldProfile, savingId, selectedScaffoldProfile],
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
    [persistScaffoldProfile, savingId, selectedScaffoldProfile, tab],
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
    [persistScaffoldProfile, savingId, selectedScaffoldProfile],
  );

  const profileByScaffoldProfileId = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const profile of agentProfiles) {
      const id = normalizeScaffoldProfileId(profile.scaffold_profile_id);
      map.set(id, [...(map.get(id) ?? []), profile.name]);
    }
    return map;
  }, [agentProfiles]);

  const selectedScaffold =
    view.kind === "scaffold-config"
      ? scaffolds.find((scaffold) => scaffold.id === view.scaffoldId) ?? null
      : null;
  const selectedSchema =
    view.kind === "scaffold-config"
      ? schemaById.get(view.scaffoldId) ?? null
      : null;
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
  ]);

  return (
    <div className="flex h-full min-h-0 flex-1 bg-background text-foreground">
      <section className="min-w-0 flex-1 overflow-hidden">
        <div className="h-full min-h-0 overflow-y-auto">
          <div
            className={`mx-auto flex w-full flex-col px-6 pb-24 pt-10 ${
              view.kind === "overseer-profile" ? "max-w-[1180px]" : "max-w-[860px]"
            }`}
          >
            {error && (
              <div className="mb-4 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                {error}
              </div>
            )}

            {view.kind === "auxiliaries" ? (
              <OverseerRuntimePage
                activeProfile={activeProfile}
                creatingOverseerProfile={savingId === CREATE_OVERSEER_PROFILE_ID}
                deletingProfileId={savingId}
                loading={loading}
                overseerProfiles={overseerProfiles}
                onBack={() => setView({ kind: "catalog" })}
                onCreateOverseerProfile={() => void createOverseerProfile()}
                onDeleteOverseerProfile={(profile) =>
                  setDeleteRequest({ kind: "overseer", profile })
                }
                onOpenOverseerProfile={(profileId) =>
                  void openOverseerProfile(profileId)
                }
              />
            ) : view.kind === "overseer-profile" && selectedOverseerProfile ? (
              <OverseerProfilePage
                activeProfile={activeProfile}
                bundle={selectedOverseerProfile}
                forceEditable={currentOverseerDraftProfileId === selectedOverseerProfile.id}
                isSaving={savingId === selectedOverseerProfile.id}
                profileManager={profileManager}
                onBack={() => setView({ kind: "auxiliaries" })}
                onLoad={() =>
                  void loadOverseerProfileIntoCurrent(selectedOverseerProfile.id)
                }
                onDelete={() =>
                  setDeleteRequest({
                    kind: "overseer",
                    profile: selectedOverseerProfile,
                  })
                }
                onSaveCurrent={(bundle) => void saveCurrentOverseerProfile(bundle)}
                onSaveProfile={(bundle) => void saveOverseerProfile(bundle)}
              />
            ) : view.kind === "agent-current" ? (
              <AgentProfilePage key="agent:current" onSaved={refresh} />
            ) : view.kind === "agent" ? (
              <AgentProfilePage
                key={`agent:${view.profileId}`}
                initialProfileId={view.profileId}
                onSaved={refresh}
                onDeleted={() => {
                  setView({ kind: "catalog" });
                  void refresh();
                }}
              />
            ) : view.kind === "agent-draft" ? (
              <AgentProfilePage
                key={view.draftKey}
                initialDraftProfile={view.draft}
                onSaved={refresh}
              />
            ) : view.kind === "scaffold-profile" &&
              tab === "profiles" &&
              selectedScaffoldProfile ? (
              <ScaffoldProfilePage
                bundle={selectedScaffoldProfile}
                filteredScaffolds={filteredScaffolds}
                loading={loading}
                query={query}
                savingId={savingId}
                schemaById={schemaById}
                scaffolds={scaffolds}
                surfaceById={surfaceById}
                onAddScaffold={(scaffoldId) => void addScaffold(scaffoldId)}
                onSaveProfile={(bundle) => void persistScaffoldProfile(bundle)}
                onOpenCatalog={() => setView({ kind: "catalog" })}
                onDelete={() =>
                  setDeleteRequest({
                    kind: "scaffold",
                    profile: selectedScaffoldProfile,
                  })
                }
                onOpenScaffold={(scaffoldId) =>
                  setView({
                    kind: "scaffold-config",
                    profileId: selectedScaffoldProfile.id,
                    scaffoldId,
                  })
                }
                onQueryChange={setQuery}
              />
            ) : view.kind === "scaffold-config" &&
              selectedScaffoldProfile &&
              selectedScaffold ? (
              <ScaffoldDetailPage
                config={
                  selectedScaffoldProfile.scaffold_configs[selectedScaffold.id] ?? {}
                }
                description={
                  selectedSchema?.description ||
                  selectedScaffold.description ||
                  selectedScaffold.id
                }
                enabled={selectedScaffoldProfile.scaffolds.includes(
                  selectedScaffold.id,
                )}
                icon={
                  (() => {
                    const surface = surfaceById.get(selectedScaffold.id);
                    const Icon = surface?.Icon ?? Wrench;
                    return <Icon className="size-8" />;
                  })()
                }
                isSaving={savingId === selectedScaffold.id}
                onBack={() =>
                  tab === "scaffolds"
                    ? setView({ kind: "catalog" })
                    : setView({
                        kind: "scaffold-profile",
                        profileId: selectedScaffoldProfile.id,
                      })
                }
                onConfigChange={(fieldName, value) =>
                  void updateScaffoldConfig(selectedScaffold.id, fieldName, value)
                }
                onToggle={() =>
                  selectedScaffoldProfile.scaffolds.includes(selectedScaffold.id)
                    ? void removeScaffold(selectedScaffold.id)
                    : void addScaffold(selectedScaffold.id)
                }
                schema={selectedSchema}
                title={selectedSchema?.label ?? selectedScaffold.label}
                rootLabel={
                  tab === "scaffolds" ? "Scaffolds" : selectedScaffoldProfile.name
                }
              />
            ) : tab === "scaffolds" && selectedScaffoldProfile ? (
              <ScaffoldsMarketplace
                activeScaffolds={new Set(selectedScaffoldProfile.scaffolds)}
                filteredScaffolds={filteredScaffolds}
                loading={loading}
                onAddScaffold={(scaffoldId) => void addScaffold(scaffoldId)}
                onOpenScaffold={(scaffoldId) =>
                  setView({
                    kind: "scaffold-config",
                    profileId: selectedScaffoldProfile.id,
                    scaffoldId,
                  })
                }
                onRemoveScaffold={(scaffoldId) => void removeScaffold(scaffoldId)}
                onQueryChange={setQuery}
                query={query}
                savingId={savingId}
                schemaById={schemaById}
                surfaceById={surfaceById}
              />
            ) : (
              <ProfilesCatalog
                activeProfile={activeProfile}
                activeScaffoldProfileId={activeScaffoldProfileId}
                overseerEnabled={isOverseerEnabled(activeProfile)}
                loading={loading}
                profiles={agentProfiles}
                scaffoldProfiles={scaffoldProfiles}
                deletingProfileId={savingId}
                switchingProfileId={switchingProfileId}
                profileByScaffoldProfileId={profileByScaffoldProfileId}
                onOpenCurrentAgent={() => setView({ kind: "agent-current" })}
                onOpenAgent={(profileId) => setView({ kind: "agent", profileId })}
                onCreateAgent={createAgentProfile}
                onDeleteAgent={(profile) =>
                  setDeleteRequest({ kind: "agent", profile })
                }
                onOpenAuxiliaries={() => setView({ kind: "auxiliaries" })}
                onSwitchAgent={(profileId) => void switchAgentProfile(profileId)}
                onCreateScaffoldProfile={() => void createScaffoldProfile()}
                onDeleteScaffoldProfile={(profile) =>
                  setDeleteRequest({ kind: "scaffold", profile })
                }
                onOpenScaffoldProfile={(profileId) =>
                  void openScaffoldProfile(profileId)
                }
                creatingAgent={savingId === CREATE_AGENT_PROFILE_ID}
                creatingScaffold={savingId === CREATE_SCAFFOLD_PROFILE_ID}
              />
            )}
          </div>
        </div>
      </section>
      <ProfileDeleteDialog
        request={deleteRequest}
        busy={Boolean(deleteRequest && savingId === deleteRequest.profile.id)}
        onCancel={() => setDeleteRequest(null)}
        onConfirm={confirmProfileDelete}
      />
    </div>
  );
}
