import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Eye,
  Loader2,
  Network,
  Pencil,
  Search,
  Trash2,
  Wrench,
} from "lucide-react";
import { Button } from "@/ui/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/ui/components/ui/dropdown-menu";
import { Input } from "@/ui/components/ui/input";
import { ProviderLogo } from "@/ui/components/ProviderLogo";
import type {
  ActiveProfileResult,
  OverseerProfileBundle,
  OverseerProfileMeta,
  OverseerTemplateVariable,
  ProfileBundle,
  ProfileMeta,
  ProfileManagerPort,
  ScaffoldProfileBundle,
  ScaffoldProfileMeta,
  ScaffoldSchema,
} from "@/ports";
import type { ProviderGroup, ScaffoldInfo } from "@/lib/types";
import { listPaneContributions } from "@/ui/workbench/protocol";
import { requestPaneActivation } from "@/ui/workbench/routing";
import { useSubscribe } from "@/lib/useSubscribe";
import { useProfilePort } from "@/stores/ai/profiles";
import { useProfileManagerPort } from "@/stores/ai/profileManager";
import { useAppPage, type AppPage } from "@/stores/workbench/appChrome";
import {
  CatalogRow,
  ScaffoldDetailPage,
  buildOverseerBehaviorMarkdown,
  defaultOverseerProfileBundle,
  formatInstructionStats,
  formatOverseerProfileDescription,
  normalizeScaffoldProfileId,
  uniqueProfileName,
} from "./MarketplaceScaffoldViews";
import { AgentProfilePage } from "./SettingsPage";

function profileUiTrace(event: string, fields: Record<string, unknown> = {}) {
  console.info("[profiles:trace]", event, fields);
}

type CatalogTab = Extract<AppPage, "profiles" | "scaffolds">;
type MarketplaceView =
  | { kind: "catalog" }
  | { kind: "auxiliaries" }
  | { kind: "agent-current" }
  | { kind: "agent"; profileId: string }
  | { kind: "agent-draft"; draft: ProfileBundle; draftKey: string }
  | { kind: "overseer-profile"; profileId: string }
  | { kind: "scaffold-profile"; profileId: string }
  | { kind: "scaffold-config"; profileId: string; scaffoldId: string };
type MarketplaceHistoryEntry = {
  tab: CatalogTab;
  view: MarketplaceView;
};
type ProfileDeleteRequest =
  | { kind: "agent"; profile: ProfileMeta }
  | { kind: "overseer"; profile: OverseerProfileBundle | OverseerProfileMeta }
  | { kind: "scaffold"; profile: ScaffoldProfileBundle | ScaffoldProfileMeta };

const DEFAULT_SCAFFOLD_PROFILE_ID = "default";
const DEFAULT_OVERSEER_PROFILE_ID = "overseer-default";
const CREATE_AGENT_PROFILE_ID = "__create_agent_profile__";
const CREATE_OVERSEER_PROFILE_ID = "__create_overseer_profile__";
const CREATE_SCAFFOLD_PROFILE_ID = "__create_scaffold_profile__";
const REASONING_EFFORT_OPTIONS = [
  ["auto", "Auto"],
  ["low", "Low"],
  ["medium", "Medium"],
  ["high", "High"],
  ["xhigh", "Extra High"],
  ["minimal", "Minimal"],
  ["none", "None"],
] as const;
const OVERSEER_CONTEXT_MODE_OPTIONS = [
  ["summary", "Summary"],
  ["events", "Events"],
] as const;
const OVERSEER_MODE_OPTIONS = [
  ["wake", "Wake"],
  ["persistent", "Persistent"],
] as const;
const OVERSEER_CONCURRENCY_OPTIONS = [
  ["concurrent", "Concurrent"],
  ["sequential", "Sequential"],
] as const;
const DEFAULT_OVERSEER_WAKE_INGRESS_TEMPLATE = `<introspective-thoughts from="wake-context">
I am taking a step back before continuing.
I woke because: {{session_params.wake.trigger_reason}}.

<worker_system_prompt>
{{session_params.worker.system_prompt}}
</worker_system_prompt>

<worker_scaffolds>
{{session_params.worker.scaffolds}}
</worker_scaffolds>

<current_cycle>
{{session_params.worker.current_cycle_context}}
</current_cycle>
</introspective-thoughts>`;
const DEFAULT_OVERSEER_FIRST_WAKE_INGRESS_TEMPLATE =
  DEFAULT_OVERSEER_WAKE_INGRESS_TEMPLATE;
const DEFAULT_OVERSEER_RECURRING_WAKE_INGRESS_TEMPLATE = `<introspective-thoughts from="wake-context">
I am checking back before continuing.
This is a successive wake.
I woke because: {{session_params.wake.trigger_reason}}.

<worker_system_prompt>
{{session_params.worker.system_prompt}}
</worker_system_prompt>

<worker_scaffolds>
{{session_params.worker.scaffolds}}
</worker_scaffolds>

<current_cycle>
{{session_params.worker.current_cycle_context}}
</current_cycle>
</introspective-thoughts>`;
const DEFAULT_OVERSEER_INTROSPECTION_REQUEST_TEMPLATE = `<introspective-thoughts from="{{session_params.worker.id}}">
{{session_params.worker.message}}

When I introspect, check:
- What am I trying to finish right now?
- Did I miss anything from the current cycle?
- Are there stale files, failed tools, or notifications I need to account for?
- Should I add a note, close context, or continue without intervention?

Tool failure guidance:
If a tool fails, inspect whether the failure is caused by tool misuse, scaffold capacity, stale context, or a genuine runtime failure.
If file-manager capacity is high but no files are open, do not conclude the file manager is broken.

If the build fails after many edits, ask what smallest verification step is missing before opening more files.
</introspective-thoughts>`;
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

function ProfilesCatalog({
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

function OverseerRuntimePage({
  activeProfile,
  creatingOverseerProfile,
  deletingProfileId,
  loading,
  overseerProfiles,
  onBack,
  onCreateOverseerProfile,
  onDeleteOverseerProfile,
  onOpenOverseerProfile,
}: {
  activeProfile: ActiveProfileResult | null;
  creatingOverseerProfile: boolean;
  deletingProfileId: string | null;
  loading: boolean;
  overseerProfiles: OverseerProfileMeta[];
  onBack: () => void;
  onCreateOverseerProfile: () => void;
  onDeleteOverseerProfile: (profile: OverseerProfileMeta) => void;
  onOpenOverseerProfile: (profileId: string) => void;
}) {
  const overseerEnabled = isOverseerEnabled(activeProfile);
  const activeOverseerProfileId = getActiveOverseerProfileId(activeProfile);
  const savedCurrentProfile = activeOverseerProfileId
    ? overseerProfiles.find((profile) => profile.id === activeOverseerProfileId)
    : null;
  const runtimeProfile = currentOverseerProfileFromActive(
    activeProfile,
    savedCurrentProfile
      ? {
          ...savedCurrentProfile,
          system_message: "",
          wake_ingress_template: DEFAULT_OVERSEER_WAKE_INGRESS_TEMPLATE,
          first_wake_ingress_template:
            DEFAULT_OVERSEER_FIRST_WAKE_INGRESS_TEMPLATE,
          recurring_wake_ingress_template:
            DEFAULT_OVERSEER_RECURRING_WAKE_INGRESS_TEMPLATE,
          introspection_request_template:
            DEFAULT_OVERSEER_INTROSPECTION_REQUEST_TEMPLATE,
        }
      : defaultOverseerProfileBundle(),
  );

  return (
    <div className="mx-auto flex w-full max-w-[860px] flex-col pb-24">
      <button
        type="button"
        onClick={onBack}
        className="mb-8 flex w-fit items-center gap-2 text-sm text-muted-foreground hover:text-foreground"
      >
        <span>Profiles</span>
        <ChevronRight className="size-3.5" />
        <span className="text-foreground">Overseer</span>
      </button>

      <header className="mb-8">
        <div className="mb-3 flex size-12 items-center justify-center rounded-xl bg-secondary text-foreground">
          <Eye className="size-6" />
        </div>
        <h1 className="text-2xl font-semibold">Overseer</h1>
        <p className="mt-2 max-w-[42rem] text-sm leading-6 text-muted-foreground">
          Egregore-native auxiliary runtime for forethought, review, and branch awareness.
        </p>
      </header>

      {loading && !activeProfile ? (
        <section className="flex min-h-24 items-center gap-2 rounded-lg border bg-card px-4 py-4 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          Loading auxiliaries
        </section>
      ) : !activeProfile ? (
        <section className="rounded-lg border bg-card px-4 py-8 text-sm text-muted-foreground">
          No active profile is available yet.
        </section>
      ) : (
        <>
          <CatalogSection title="Runtime">
            <div className="overflow-hidden rounded-lg border bg-card">
              <div className="grid min-h-[68px] grid-cols-[2.75rem_minmax(0,1fr)_auto] items-center gap-3 px-4 py-3">
                <div className="flex size-11 items-center justify-center rounded-lg bg-secondary text-foreground">
                  <Eye className="size-6" />
                </div>
                <div className="min-w-0">
                  <div className="flex min-w-0 items-center gap-2">
                    <div className="truncate text-sm font-medium">Overseer</div>
                    {overseerEnabled ? (
                      <span className="shrink-0 rounded-full bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">
                        Enabled
                      </span>
                    ) : null}
                  </div>
                  <div className="truncate text-xs text-muted-foreground">
                    Mounted by agent profiles when enabled.
                  </div>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  onClick={() =>
                    onOpenOverseerProfile(
                      activeOverseerProfileId ||
                        overseerProfiles[0]?.id ||
                        DEFAULT_OVERSEER_PROFILE_ID,
                    )
                  }
                >
                  Open
                </Button>
              </div>
              <div className="divide-y border-t">
                <AuxReadoutRow
                  label="Current auxiliary profile"
                  value={
                    activeOverseerProfileId
                      ? runtimeProfile.name
                      : "Current custom"
                  }
                />
                <AuxReadoutRow
                  label="Model surface"
                  value={runtimeProfile.provider || "inherits profile model"}
                />
                <AuxReadoutRow
                  label="Thinking budget"
                  value={runtimeProfile.reasoning_effort || "auto"}
                />
                <AuxReadoutRow
                  label="Context mode"
                  value={runtimeProfile.context_mode || "summary"}
                />
                <AuxReadoutRow
                  label="Overseer mode"
                  value={runtimeProfile.overseer_mode || "wake"}
                />
                <AuxReadoutRow
                  label="Concurrency"
                  value={runtimeProfile.concurrency || "concurrent"}
                />
                <AuxReadoutRow
                  label="Overseer cadence"
                  value={`awake ${runtimeProfile.overseer_awake || 2}, cadence ${
                    runtimeProfile.overseer_cadence || 5
                  } tool hops`}
                />
              </div>
            </div>
          </CatalogSection>

          <CatalogSection
            title="Auxiliary profiles"
            action={
              <SectionPlusButton
                ariaLabel="Add auxiliary profile"
                loading={creatingOverseerProfile}
                onClick={onCreateOverseerProfile}
              />
            }
          >
            {overseerProfiles.length === 0 ? (
              <div className="px-2 py-8 text-sm text-muted-foreground">
                No Overseer profiles found.
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-x-12 md:grid-cols-2">
                {overseerProfiles.map((profile) => (
                  <ProfileCatalogRow
                    key={profile.id}
                    title={profile.name || "Overseer"}
                    description={formatOverseerProfileDescription(profile)}
                    current={profile.id === activeOverseerProfileId}
                    icon={<Eye className="size-6" />}
                    onOpen={() => onOpenOverseerProfile(profile.id)}
                    onDelete={
                      isDefaultOverseerProfile(profile)
                        ? undefined
                        : () => onDeleteOverseerProfile(profile)
                    }
                    deleting={deletingProfileId === profile.id}
                    selecting={false}
                  />
                ))}
              </div>
            )}
          </CatalogSection>
        </>
      )}
    </div>
  );
}

function OverseerProfilePage({
  activeProfile,
  bundle,
  forceEditable,
  isSaving,
  profileManager,
  onBack,
  onDelete,
  onLoad,
  onSaveCurrent,
  onSaveProfile,
}: {
  activeProfile: ActiveProfileResult | null;
  bundle: OverseerProfileBundle;
  forceEditable?: boolean;
  isSaving: boolean;
  profileManager: ProfileManagerPort;
  onBack: () => void;
  onDelete: () => void;
  onLoad: () => void;
  onSaveCurrent: (bundle: OverseerProfileBundle) => void;
  onSaveProfile: (bundle: OverseerProfileBundle) => void;
}) {
  const loadedProfileId = getActiveOverseerProfileId(activeProfile);
  const isLoaded = loadedProfileId === bundle.id || Boolean(forceEditable);
  const [draft, setDraft] = useState(bundle);
  const [page, setPage] = useState<"details" | "instructions">("details");
  const [rawOpen, setRawOpen] = useState(false);
  const [templateVariables, setTemplateVariables] = useState<
    OverseerTemplateVariable[]
  >(defaultOverseerTemplateVariables());
  const [systemMessageDraft, setSystemMessageDraft] = useState(
    bundle.system_message ?? "",
  );
  const canDelete =
    Boolean(bundle.id) &&
    !isLoaded &&
    !bundle.builtin &&
    bundle.id !== DEFAULT_OVERSEER_PROFILE_ID;

  useEffect(() => {
    const next = isLoaded
      ? currentOverseerProfileFromActive(activeProfile, bundle)
      : bundle;
    setDraft(next);
    setSystemMessageDraft(next.system_message ?? "");
    setPage("details");
    setRawOpen(false);
  }, [activeProfile, bundle, isLoaded]);

  useEffect(() => {
    let cancelled = false;
    profileManager.getOverseerTemplateVariables()
      .then((result) => {
        if (!cancelled && result.variables.length > 0) {
          setTemplateVariables(result.variables);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setTemplateVariables(defaultOverseerTemplateVariables());
        }
      });
    return () => {
      cancelled = true;
    };
  }, [profileManager]);

  const updateDraft = (patch: Partial<OverseerProfileBundle>) => {
    setDraft((prev) => ({ ...prev, ...patch }));
  };

  const systemMessage = draft.system_message ?? "";
  const wakeIngressTemplate =
    draft.wake_ingress_template ?? DEFAULT_OVERSEER_WAKE_INGRESS_TEMPLATE;
  const firstWakeIngressTemplate =
    draft.first_wake_ingress_template ??
    draft.wake_ingress_template ??
    DEFAULT_OVERSEER_FIRST_WAKE_INGRESS_TEMPLATE;
  const recurringWakeIngressTemplate =
    draft.recurring_wake_ingress_template ??
    draft.wake_ingress_template ??
    DEFAULT_OVERSEER_RECURRING_WAKE_INGRESS_TEMPLATE;
  const introspectionRequestTemplate =
    draft.introspection_request_template ??
    DEFAULT_OVERSEER_INTROSPECTION_REQUEST_TEMPLATE;
  const generatedBehaviorMarkdown = buildOverseerBehaviorMarkdown({
    ...draft,
    wake_ingress_template: wakeIngressTemplate,
    first_wake_ingress_template: firstWakeIngressTemplate,
    recurring_wake_ingress_template: recurringWakeIngressTemplate,
    introspection_request_template: introspectionRequestTemplate,
  });
  const previewWakeIngress = renderOverseerTemplatePreview(firstWakeIngressTemplate);
  const variableRows = expandOverseerTemplateVariables(templateVariables);
  const systemMessageStats = formatInstructionStats(systemMessage);
  const systemMessagePreview =
    systemMessage.trim().replace(/\s+/g, " ").slice(0, 180) ||
    "No instructions saved yet.";
  const promptPath = draft.prompt_path?.trim() || null;
  const openPromptInEditor = useCallback(() => {
    if (!promptPath) return;
    requestPaneActivation("file_manager", { reveal: true });
    window.dispatchEvent(
      new CustomEvent("lens:open-file", {
        detail: { path: promptPath },
      }),
    );
  }, [promptPath]);
  const saveInstructions = useCallback(() => {
    const nextDraft = {
      ...draft,
      system_message: systemMessageDraft,
    };
    setDraft(nextDraft);
    if (isLoaded) onSaveCurrent(nextDraft);
    else onSaveProfile(nextDraft);
  }, [
    draft,
    isLoaded,
    onSaveCurrent,
    onSaveProfile,
    systemMessageDraft,
  ]);

  if (page === "instructions") {
    return (
      <div className="mx-auto flex w-full max-w-[760px] flex-col pb-24">
        <button
          type="button"
          onClick={() => setPage("details")}
          className="mb-8 flex w-fit items-center gap-2 text-sm text-muted-foreground hover:text-foreground"
        >
          <span>Profiles</span>
          <ChevronRight className="size-3.5" />
          <span>Overseer</span>
          <ChevronRight className="size-3.5" />
          <span>{bundle.name}</span>
          <ChevronRight className="size-3.5" />
          <span className="text-foreground">Instructions</span>
        </button>

        <header className="mb-8 flex items-start justify-between gap-4">
          <div className="min-w-0">
            <h1 className="text-2xl font-semibold">Overseer instructions</h1>
            <p className="mt-2 max-w-[42rem] text-sm leading-6 text-muted-foreground">
              Edit the system message copy used by this Overseer profile.
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={!promptPath}
              title={
                promptPath
                  ? "Open the managed prompt copy in the editor"
                  : "Save the profile once to materialize an editable prompt file"
              }
              onClick={openPromptInEditor}
            >
              Open in editor
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={isSaving}
              onClick={saveInstructions}
            >
              {isSaving ? <Loader2 className="size-3.5 animate-spin" /> : null}
              {isLoaded ? "Save current" : "Save profile"}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              onClick={() => setPage("details")}
            >
              Back
            </Button>
          </div>
        </header>

        <section className="overflow-hidden rounded-lg border bg-card">
          <div className="flex items-center justify-between gap-4 border-b px-4 py-3 text-sm">
            <span className="text-muted-foreground">System message</span>
            <span className="text-muted-foreground">
              {formatInstructionStats(systemMessageDraft)}
            </span>
          </div>
          <textarea
            value={systemMessageDraft}
            onChange={(event) => setSystemMessageDraft(event.target.value)}
            spellCheck={false}
            disabled={isSaving}
            style={{ minHeight: "min(560px, calc(100vh - 320px))" }}
            className="w-full resize-none bg-background px-4 py-4 font-mono text-sm leading-6 outline-none disabled:opacity-60"
          />
          <div className="flex items-center justify-between gap-4 border-t px-4 py-3">
            <span className="text-sm text-muted-foreground">
              Changes return to the profile draft.
            </span>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={isSaving}
                onClick={() => {
                  setSystemMessageDraft(draft.system_message ?? "");
                  setPage("details");
                }}
              >
                Cancel
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={isSaving}
                onClick={() => {
                  updateDraft({ system_message: systemMessageDraft });
                  setPage("details");
                }}
              >
                Apply to draft
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={isSaving}
                onClick={saveInstructions}
              >
                {isSaving ? <Loader2 className="size-3.5 animate-spin" /> : null}
                {isLoaded ? "Save current" : "Save profile"}
              </Button>
            </div>
          </div>
        </section>
      </div>
    );
  }

  return (
    <div className="mx-auto flex w-full max-w-[1180px] flex-col pb-24">
      <div className="mx-auto w-full max-w-[860px]">
        <button
          type="button"
          onClick={onBack}
          className="mb-8 flex w-fit items-center gap-2 text-sm text-muted-foreground hover:text-foreground"
        >
          <span>Profiles</span>
          <ChevronRight className="size-3.5" />
          <span>Overseer</span>
          <ChevronRight className="size-3.5" />
          <span className="text-foreground">{bundle.name}</span>
        </button>

        <header className="mb-8 flex items-start justify-between gap-4">
          <div className="flex min-w-0 items-start gap-3">
            <div className="flex size-12 shrink-0 items-center justify-center rounded-xl bg-secondary text-foreground">
              <Eye className="size-6" />
            </div>
            <div className="min-w-0">
              <h1 className="text-2xl font-semibold">{bundle.name}</h1>
              <p className="mt-2 max-w-[42rem] text-sm leading-6 text-muted-foreground">
                {isLoaded
                  ? "Current profile Overseer config. Edits here do not mutate the saved profile."
                  : "Editing a saved Overseer JSON profile. It is only used when an agent profile chooses this profile."}
              </p>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {canDelete ? (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={isSaving}
                onClick={onDelete}
                title="Delete this Overseer profile"
              >
                <Trash2 className="size-3.5" />
                Delete
              </Button>
            ) : null}
            <Button
              type="button"
              size="sm"
              disabled={isSaving}
              onClick={() => (isLoaded ? onSaveCurrent(draft) : onSaveProfile(draft))}
            >
              {isSaving ? <Loader2 className="size-3.5 animate-spin" /> : null}
              {isLoaded ? "Save current" : "Save profile"}
            </Button>
            {!isLoaded ? (
              <Button
                type="button"
                size="sm"
                variant="secondary"
                onClick={onLoad}
                disabled={isSaving}
              >
                Use for current profile
              </Button>
            ) : null}
          </div>
        </header>
      </div>

      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_320px]">
        <section className="flex min-w-0 flex-col gap-4">
          <section className="overflow-hidden rounded-lg border bg-card">
            <div className="flex items-center justify-between gap-4 border-b px-4 py-3">
              <div className="min-w-0">
                <h2 className="text-sm font-medium">Metadata</h2>
                <p className="mt-1 text-xs leading-5 text-muted-foreground">
                  Structured fields serialized into the generated auxiliary profile.
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <span className="rounded-full border border-emerald-500/30 px-2 py-0.5 text-xs text-emerald-300">
                  current
                </span>
                <span className="rounded-full border px-2 py-0.5 text-xs text-muted-foreground">
                  generates md
                </span>
              </div>
            </div>
            <div className="divide-y">
              <AuxTextRow
                label="Profile name"
                value={draft.name}
                disabled={isSaving}
                onChange={(name) => updateDraft({ name })}
              />
              <AuxModelSurfaceRow
                label="Model surface"
                hint="Defaults to the current profile model unless explicitly overridden."
                value={draft.provider ?? ""}
                disabled={isSaving}
                profileManager={profileManager}
                onChange={(provider) => updateDraft({ provider: provider || null })}
              />
              <AuxSelectRow
                label="Thinking budget"
                value={draft.reasoning_effort || "auto"}
                disabled={isSaving}
                options={REASONING_EFFORT_OPTIONS.map(([value, label]) => ({
                  value,
                  label,
                }))}
                onChange={(reasoning_effort) => updateDraft({ reasoning_effort })}
              />
              <AuxSelectRow
                label="Context mode"
                hint="Summary sends a compact review prompt; events sends recent event context."
                value={draft.context_mode || "summary"}
                disabled={isSaving}
                options={OVERSEER_CONTEXT_MODE_OPTIONS.map(([value, label]) => ({
                  value,
                  label,
                }))}
                onChange={(context_mode) => updateDraft({ context_mode })}
              />
              <AuxSelectRow
                label="Overseer mode"
                hint="Wake is the classic evaluator lifecycle; persistent keeps an auxiliary branch/runtime active."
                value={draft.overseer_mode || "wake"}
                disabled={isSaving}
                options={OVERSEER_MODE_OPTIONS.map(([value, label]) => ({
                  value,
                  label,
                }))}
                onChange={(overseer_mode) => updateDraft({ overseer_mode })}
              />
              <AuxSelectRow
                label="Concurrency"
                hint="Concurrent lets the worker continue while the Overseer runs; sequential waits for the Overseer before the worker continues."
                value={draft.concurrency || "concurrent"}
                disabled={isSaving}
                options={OVERSEER_CONCURRENCY_OPTIONS.map(([value, label]) => ({
                  value,
                  label,
                }))}
                onChange={(concurrency) => updateDraft({ concurrency })}
              />
              <AuxNumberRow
                label="First wake"
                hint="Early evaluator pass after the worker has moved enough to inspect."
                value={draft.first_wake ?? draft.overseer_awake}
                disabled={isSaving}
                onChange={(first_wake) =>
                  updateDraft({
                    first_wake: first_wake ?? 2,
                    overseer_awake: first_wake ?? 2,
                  })
                }
              />
              <AuxNumberRow
                label="Cadence"
                hint="Recurring evaluator cadence after the first wake in the same run."
                value={draft.cadence ?? draft.overseer_cadence}
                disabled={isSaving}
                onChange={(cadence) =>
                  updateDraft({
                    cadence: cadence ?? 5,
                    overseer_cadence: cadence ?? 5,
                  })
                }
              />
              <AuxNumberRow
                label="Max tool failures"
                hint="Wake when total failed tool results in this run reach this count. Blank disables it."
                value={draft.max_tool_failures ?? null}
                placeholder="disabled"
                disabled={isSaving}
                onChange={(max_tool_failures) =>
                  updateDraft({
                    max_tool_failures: max_tool_failures ?? null,
                  })
                }
              />
              <AuxNumberRow
                label="Consecutive tool failures"
                hint="Wake when this many consecutive tool batches contain failures. Blank disables it."
                value={draft.consecutive_tool_failures ?? null}
                placeholder="disabled"
                disabled={isSaving}
                onChange={(consecutive_tool_failures) =>
                  updateDraft({
                    consecutive_tool_failures:
                      consecutive_tool_failures ?? null,
                  })
                }
              />
              <AuxNumberRow
                label="Token threshold"
                hint="Wake again when total session tokens advance by this many. Blank disables token-threshold wakes."
                value={draft.overseer_token_threshold ?? null}
                placeholder="disabled"
                disabled={isSaving}
                onChange={(overseer_token_threshold) =>
                  updateDraft({
                    overseer_token_threshold: overseer_token_threshold ?? null,
                  })
                }
              />
              <AuxTextRow
                label="Private scaffold profile"
                hint="Reserved for the Overseer's private scaffolds."
                value={draft.private_scaffold_profile_id ?? ""}
                placeholder="default"
                disabled={isSaving}
                onChange={(private_scaffold_profile_id) =>
                  updateDraft({
                    private_scaffold_profile_id:
                      private_scaffold_profile_id || null,
                  })
                }
              />
            </div>
          </section>

          <section className="overflow-hidden rounded-lg border bg-card">
            <div className="flex items-center justify-between gap-4 border-b px-4 py-3">
              <div className="min-w-0">
                <h2 className="text-sm font-medium">System instructions</h2>
                <p className="mt-1 text-xs leading-5 text-muted-foreground">
                  Not edited in this auxiliary profile.
                </p>
              </div>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={isSaving}
                onClick={() => {
                  setSystemMessageDraft(draft.system_message ?? "");
                  setPage("instructions");
                }}
              >
                Edit
              </Button>
            </div>
            <div className="flex items-center justify-between gap-4 px-4 py-4">
              <div className="min-w-0 text-sm leading-6 text-muted-foreground">
                The Overseer system prompt is a separate editable surface. This
                profile only defines metadata, wake ingress, and introspection
                behavior.
                <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 text-xs">
                  <span>{systemMessageStats}</span>
                  <span className="truncate">
                    {promptPath ? "Prompt copy available" : "Save once to create an editor file"}
                  </span>
                  <span className="truncate">{systemMessagePreview}</span>
                </div>
              </div>
              <span className="shrink-0 rounded-full border px-2 py-0.5 text-xs text-muted-foreground">
                external
              </span>
            </div>
          </section>

          <section className="overflow-hidden rounded-lg border bg-card">
            <div className="flex items-center justify-between gap-4 border-b px-4 py-3">
              <div className="min-w-0">
                <h2 className="text-sm font-medium">Behavior profile</h2>
                <p className="mt-1 text-xs leading-5 text-muted-foreground">
                  Wake ingress and introspection behavior generate the raw markdown profile.
                </p>
              </div>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                onClick={() => setRawOpen(true)}
              >
                View raw md
              </Button>
            </div>
            <div className="divide-y">
              <AuxTextareaRow
                label="Automatic first wake"
                hint="Used for the first automatic Overseer wake in a worker run. Insert variables with {{variable_name}}."
                value={firstWakeIngressTemplate}
                disabled={isSaving}
                minRows={13}
                onChange={(first_wake_ingress_template) =>
                  updateDraft({
                    first_wake_ingress_template,
                    wake_ingress_template: first_wake_ingress_template,
                  })
                }
              />
              <AuxTextareaRow
                label="Successive wake"
                hint="Used after the first automatic wake. This lets follow-up checks be shorter or more pointed."
                value={recurringWakeIngressTemplate}
                disabled={isSaving}
                minRows={13}
                onChange={(recurring_wake_ingress_template) =>
                  updateDraft({ recurring_wake_ingress_template })
                }
              />
              <AuxTextareaRow
                label="Introspection request"
                hint="Includes tool-failure guidance. Worker-facing internal thoughts are agent-controlled tool calls, not user-edited profile fields."
                value={introspectionRequestTemplate}
                disabled={isSaving}
                minRows={16}
                onChange={(introspection_request_template) =>
                  updateDraft({ introspection_request_template })
                }
              />
            </div>
          </section>
        </section>

        <aside className="flex min-w-0 flex-col gap-4">
          <section className="overflow-hidden rounded-lg border bg-card">
            <div className="border-b px-4 py-3">
              <h2 className="text-sm font-medium">Sections</h2>
              <p className="mt-1 text-xs leading-5 text-muted-foreground">
                UI sections that generate the markdown file.
              </p>
            </div>
            <div className="space-y-1 p-2">
              <AuxSectionPill label="Metadata" suffix="ui" active />
              <AuxSectionPill label="System instructions" suffix="external" />
              <AuxSectionPill label="Behavior profile" suffix="md" />
              <AuxSectionPill label="Automatic first wake" suffix="child" />
              <AuxSectionPill label="Successive wake" suffix="child" />
              <AuxSectionPill label="Introspection request" suffix="child" />
            </div>
          </section>

          <section className="overflow-hidden rounded-lg border bg-card">
            <div className="border-b px-4 py-3">
              <h2 className="text-sm font-medium">Parsed preview</h2>
              <p className="mt-1 text-xs leading-5 text-muted-foreground">
                Generated from the builder state.
              </p>
            </div>
            <div className="space-y-3 p-3">
              <AuxPreviewBubble label="Worker context copy" tone="worker">
                User: build the vector image editor now.
              </AuxPreviewBubble>
              <AuxPreviewBubble label="Worker context copy" tone="worker">
                Assistant: I will scaffold the project and run a build check.
              </AuxPreviewBubble>
              <AuxPreviewBubble label="Wake Context" tone="ingress">
                <pre className="whitespace-pre-wrap font-mono text-xs leading-5">
                  {previewWakeIngress}
                </pre>
              </AuxPreviewBubble>
              <AuxPreviewBubble label="Overseer thought" tone="thought">
                <pre className="whitespace-pre-wrap font-mono text-xs leading-5">
{`I should run the build before opening more files.`}
                </pre>
              </AuxPreviewBubble>
              <div className="overflow-hidden rounded-lg border border-sky-500/40 bg-sky-950/20 text-xs">
                <div className="flex items-center justify-between border-b border-sky-500/30 px-3 py-2 font-mono text-sky-200">
                  <span>tool request internal_thoughts</span>
                  <span>call_01</span>
                </div>
                <pre className="whitespace-pre-wrap px-3 py-3 font-mono leading-5 text-foreground">
{`{"content":"<internal_thoughts>Run the build check before reopening completed files.</internal_thoughts>"}`}
                </pre>
              </div>
            </div>
          </section>

          <section className="overflow-hidden rounded-lg border bg-card">
            <div className="border-b px-4 py-3">
              <h2 className="text-sm font-medium">Variables</h2>
              <p className="mt-1 text-xs leading-5 text-muted-foreground">
                Use dotted paths such as {"{{session_params.agent.token_budget}}"} inside
                wake and introspection templates. Values are read-only and resolved from
                agent.state at wake time.
              </p>
            </div>
            <div className="space-y-3 p-4 text-sm">
              {variableRows.map((variable) => (
                <AuxVariable
                  key={variable.key}
                  name={`{{${variable.key}}}`}
                  description={variable.description || formatAuxVariableValue(variable.value)}
                  value={variable.value}
                />
              ))}
            </div>
          </section>
        </aside>
      </div>

      {rawOpen ? (
        <div
          className="lens-modal-overlay fixed inset-0 z-50 flex items-center justify-center px-8 py-10"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setRawOpen(false);
          }}
        >
          <section className="lens-modal-panel flex max-h-full w-full max-w-[900px] flex-col overflow-hidden border bg-card">
            <div className="flex items-center justify-between gap-4 border-b px-4 py-3">
              <div className="min-w-0">
                <h2 className="text-sm font-medium">Generated raw markdown</h2>
                <p className="mt-1 text-xs leading-5 text-muted-foreground">
                  Inspection output from the builder. This is not the default editing surface.
                </p>
              </div>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                onClick={() => setRawOpen(false)}
              >
                Close
              </Button>
            </div>
            <textarea
              value={generatedBehaviorMarkdown}
              readOnly
              spellCheck={false}
              className="min-h-[560px] flex-1 resize-none bg-background px-4 py-4 font-mono text-sm leading-6 outline-none"
            />
          </section>
        </div>
      ) : null}
    </div>
  );
}

function AuxReadoutRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="grid min-h-11 grid-cols-[minmax(0,1fr)_auto] items-center gap-4 px-4 py-2">
      <div className="min-w-0 text-sm text-muted-foreground">{label}</div>
      <div className="max-w-[22rem] truncate text-sm text-foreground">{value}</div>
    </div>
  );
}

function AuxSectionPill({
  active,
  label,
  suffix,
}: {
  active?: boolean;
  label: string;
  suffix: string;
}) {
  return (
    <div
      className={`flex items-center justify-between gap-3 rounded-md px-3 py-2 text-sm ${
        active ? "bg-secondary text-foreground" : "text-muted-foreground"
      }`}
    >
      <span className="truncate">{label}</span>
      <span className="font-mono text-xs text-muted-foreground">{suffix}</span>
    </div>
  );
}

function AuxPreviewBubble({
  children,
  label,
  tone,
}: {
  children: ReactNode;
  label: string;
  tone: "worker" | "ingress" | "thought";
}) {
  const toneClass =
    tone === "ingress"
      ? "border-sky-500/50 bg-sky-950/25 text-sky-50"
      : tone === "thought"
        ? "border-amber-500/50 bg-amber-950/25 text-amber-50"
        : "border-border bg-secondary/40 text-foreground";
  const labelClass =
    tone === "ingress"
      ? "text-sky-300"
      : tone === "thought"
        ? "text-amber-300"
        : "text-muted-foreground";
  return (
    <div className={`rounded-lg border px-3 py-3 text-sm leading-6 ${toneClass}`}>
      <div className={`mb-2 font-mono text-[10px] uppercase tracking-[0.16em] ${labelClass}`}>
        {label}
      </div>
      {children}
    </div>
  );
}

function AuxVariable({
  description,
  name,
  value,
}: {
  description: string;
  name: string;
  value?: unknown;
}) {
  return (
    <div>
      <code className="font-mono text-xs text-amber-300">{name}</code>
      <p className="mt-1 text-xs leading-5 text-muted-foreground">{description}</p>
      {value === undefined || value === null ? null : (
        <p className="mt-1 truncate font-mono text-[11px] text-muted-foreground/80">
          {formatAuxVariableValue(value)}
        </p>
      )}
    </div>
  );
}

function renderOverseerTemplatePreview(template: string): string {
  const previewValues: Record<string, unknown> = {
    trigger_reason: "worker completed 3 tool hops",
    trigger_kind: "initial_tool_hop_evaluation",
    worker_system_prompt: "...",
    worker_scaffolds: "...",
    current_cycle_context:
      "User: build the vector image editor now.\nAssistant: I will scaffold the project and run a build check.",
    worker_id: "worker_canvas_13",
    message: "I think I need to recheck my current plan.",
    concurrency: "concurrent",
    session_params: {
      agent: {
        id: "worker_canvas_13",
        token_budget: 112800,
        provider: "same as profile",
        model: "same as profile",
        reasoning_effort: "auto",
        max_tool_hops: null,
      },
      overseer: {
        kind: "overseer",
        concurrency: "concurrent",
        context_mode: "summary",
        mode: "wake",
      },
      wake: {
        trigger_kind: "initial_tool_hop_evaluation",
        trigger_reason: "worker completed 3 tool hops",
      },
      worker: {
        id: "worker_canvas_13",
        system_prompt: "...",
        scaffolds: "...",
        current_cycle_context:
          "User: build the vector image editor now.\nAssistant: I will scaffold the project and run a build check.",
        message: "I think I need to recheck my current plan.",
      },
    },
  };
  return template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_match, path) =>
    formatTemplateReplacement(resolveTemplatePath(previewValues, String(path))),
  );
}

function resolveTemplatePath(values: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((current, key) => {
    if (current && typeof current === "object" && key in current) {
      return (current as Record<string, unknown>)[key];
    }
    return "";
  }, values);
}

function formatTemplateReplacement(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "object") return JSON.stringify(value, null, 2);
  return String(value);
}

function expandOverseerTemplateVariables(
  variables: OverseerTemplateVariable[],
): OverseerTemplateVariable[] {
  const out: OverseerTemplateVariable[] = [];
  for (const variable of variables) {
    if (variable.key === "session_params" && isPlainObject(variable.value)) {
      flattenTemplateVariableValue(
        variable.value,
        variable.key,
        variable.description,
        out,
      );
    } else {
      out.push(variable);
    }
  }
  return out;
}

function flattenTemplateVariableValue(
  value: Record<string, unknown>,
  path: string,
  description: string,
  out: OverseerTemplateVariable[],
) {
  for (const [key, child] of Object.entries(value)) {
    const childPath = `${path}.${key}`;
    if (isPlainObject(child)) {
      flattenTemplateVariableValue(child, childPath, description, out);
    } else {
      out.push({
        key: childPath,
        description,
        value: child,
        source: "agent.state",
        readonly: true,
      });
    }
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function defaultOverseerTemplateVariables(): OverseerTemplateVariable[] {
  return [
    {
      key: "session_params",
      description: "Hierarchical session/profile/runtime parameters.",
      value: {
        agent: {
          token_budget: 112800,
          provider: "same as profile",
          model: "same as profile",
          reasoning_effort: "auto",
          max_tool_hops: null,
        },
        overseer: {
          concurrency: "concurrent",
          context_mode: "summary",
          mode: "wake",
        },
        wake: {
          trigger_kind: "set per wake",
          trigger_reason: "set per wake",
        },
        worker: {
          id: "current worker id",
          system_prompt: "resolved at wake time",
          scaffolds: "resolved at wake time",
          current_cycle_context: "resolved at wake time",
          message: "set per introspection call",
        },
      },
      source: "agent.state",
      readonly: true,
    },
    {
      key: "trigger_reason",
      description: "Why the auxiliary woke for this cycle.",
      value: "set per wake",
      source: "agent.state",
      readonly: true,
    },
    {
      key: "trigger_kind",
      description: "Machine-readable wake type, e.g. initial_tool_hop_evaluation or periodic_tool_hop_evaluation.",
      value: "set per wake",
      source: "agent.state",
      readonly: true,
    },
    {
      key: "worker_system_prompt",
      description: "The worker system prompt moved into ingress.",
      value: "resolved at wake time",
      source: "agent.state",
      readonly: true,
    },
    {
      key: "worker_scaffolds",
      description: "Current worker scaffolds moved into ingress.",
      value: "resolved at wake time",
      source: "agent.state",
      readonly: true,
    },
    {
      key: "current_cycle_context",
      description: "The current worker cycle PACT window.",
      value: "resolved at wake time",
      source: "agent.state",
      readonly: true,
    },
    {
      key: "worker_id",
      description: "The worker branch/runtime id used by introspection requests.",
      value: "current worker id",
      source: "agent.state",
      readonly: true,
    },
    {
      key: "message",
      description: "The worker-authored introspection request body.",
      value: "set per introspection call",
      source: "agent.state",
      readonly: true,
    },
    {
      key: "concurrency",
      description: "Whether the worker continues concurrently or waits for the auxiliary.",
      value: "concurrent",
      source: "agent.state",
      readonly: true,
    },
  ];
}

function formatAuxVariableValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function AuxRow({
  children,
  hint,
  label,
}: {
  children: ReactNode;
  hint?: string;
  label: string;
}) {
  return (
    <div className="grid min-h-12 grid-cols-[minmax(0,1fr)_auto] items-center gap-4 px-4 py-2">
      <div className="min-w-0">
        <div className="text-sm">{label}</div>
        {hint ? <div className="mt-1 text-sm text-muted-foreground">{hint}</div> : null}
      </div>
      {children}
    </div>
  );
}

function AuxTextRow({
  disabled,
  hint,
  label,
  onChange,
  placeholder,
  value,
}: {
  disabled?: boolean;
  hint?: string;
  label: string;
  onChange: (value: string) => void;
  placeholder?: string;
  value: string;
}) {
  return (
    <AuxRow label={label} hint={hint}>
      <Input
        value={value}
        disabled={disabled}
        placeholder={placeholder}
        onChange={(event) => onChange(event.target.value)}
        className="h-9 w-72 rounded-lg text-sm"
      />
    </AuxRow>
  );
}

function AuxModelSurfaceRow({
  disabled,
  hint,
  label,
  onChange,
  profileManager,
  value,
}: {
  disabled?: boolean;
  hint?: string;
  label: string;
  onChange: (value: string) => void;
  profileManager: ProfileManagerPort;
  value: string;
}) {
  const [groups, setGroups] = useState<ProviderGroup[]>([]);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState("");

  const refreshModels = async () => {
    setLoading(true);
    try {
      const result = await profileManager.listProviders();
      setGroups(result.groups);
    } catch (error) {
      console.warn("[overseer-profile] failed to load model catalog", error);
      setGroups([]);
    } finally {
      setLoading(false);
    }
  };

  const normalizedQuery = query.trim().toLowerCase();
  const filteredGroups = useMemo(() => {
    if (!normalizedQuery) return groups;
    return groups
      .map((group) => ({
        ...group,
        models: group.models.filter((model) =>
          [group.provider, model.label, model.id]
            .join(" ")
            .toLowerCase()
            .includes(normalizedQuery),
        ),
      }))
      .filter((group) => group.models.length > 0);
  }, [groups, normalizedQuery]);

  const hasModels = groups.some((group) => group.models.length > 0);
  const hasMatchingModels = filteredGroups.some(
    (group) => group.models.length > 0,
  );
  const selectedLabel = value ? formatAuxModelSurfaceLabel(value) : "same as profile";

  return (
    <AuxRow label={label} hint={hint}>
      <DropdownMenu
        onOpenChange={(open) => {
          if (open) void refreshModels();
          else setQuery("");
        }}
      >
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            disabled={disabled}
            title={
              value
                ? `Use ${value} for this auxiliary.`
                : "Use the current profile model for this auxiliary."
            }
            className="flex h-9 w-72 max-w-full items-center justify-between gap-2 rounded-lg border bg-secondary px-3 text-left text-sm text-foreground outline-none hover:border-ring disabled:cursor-not-allowed disabled:opacity-60"
          >
            <span className="flex min-w-0 items-center gap-2">
              {value ? (
                <ProviderLogo providerKey={value} size={14} />
              ) : (
                <span className="text-xs text-muted-foreground">default</span>
              )}
              <span className="truncate">{selectedLabel}</span>
            </span>
            <ChevronDown className="size-4 shrink-0 text-muted-foreground" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-80 overflow-hidden p-1">
          <DropdownMenuCheckboxItem
            checked={!value}
            disabled={disabled}
            onCheckedChange={() => onChange("")}
          >
            <span className="flex min-w-0 flex-col">
              <span className="truncate text-sm">same as profile</span>
              <span className="truncate text-[10px] text-muted-foreground">
                Inherit the active profile model
              </span>
            </span>
          </DropdownMenuCheckboxItem>
          <DropdownMenuSeparator />
          <div
            className="relative mb-1"
            onKeyDown={(event) => {
              if (event.key !== "Escape") event.stopPropagation();
            }}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => event.stopPropagation()}
          >
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <input
              autoFocus
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search models"
              className="h-8 w-full rounded-md border border-border bg-secondary px-8 text-xs text-foreground outline-none placeholder:text-muted-foreground focus:border-ring"
            />
            {query ? (
              <button
                type="button"
                aria-label="Clear model search"
                title="Clear"
                onClick={() => setQuery("")}
                className="absolute right-1.5 top-1/2 flex size-5 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                ×
              </button>
            ) : null}
          </div>
          {loading ? <DropdownMenuItem disabled>Loading models...</DropdownMenuItem> : null}
          {!loading && !hasModels ? (
            <DropdownMenuItem disabled>No models available</DropdownMenuItem>
          ) : null}
          {!loading && hasModels && !hasMatchingModels ? (
            <DropdownMenuItem disabled>No matching models</DropdownMenuItem>
          ) : null}
          {!loading && hasMatchingModels ? (
            <div className="max-h-[12rem] overflow-y-auto pr-1">
              {filteredGroups.map((group, groupIndex) => {
                if (group.models.length === 0) return null;
                return (
                  <div key={group.provider}>
                    {groupIndex > 0 ? <DropdownMenuSeparator /> : null}
                    <DropdownMenuLabel className="flex items-center gap-2 text-[11px] uppercase tracking-wide text-muted-foreground">
                      <ProviderLogo providerKey={group.provider} size={13} />
                      <span>{group.provider}</span>
                      {!group.available ? (
                        <span className="normal-case">(no key)</span>
                      ) : null}
                    </DropdownMenuLabel>
                    {group.models.map((model) => (
                      <DropdownMenuCheckboxItem
                        key={model.id}
                        checked={model.id === value}
                        disabled={disabled || !group.available}
                        onCheckedChange={() => onChange(model.id)}
                      >
                        <span className="flex min-w-0 flex-col">
                          <span className="truncate text-sm">{model.label}</span>
                          <span className="truncate text-[10px] text-muted-foreground">
                            {model.id}
                          </span>
                        </span>
                      </DropdownMenuCheckboxItem>
                    ))}
                  </div>
                );
              })}
            </div>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    </AuxRow>
  );
}

function formatAuxModelSurfaceLabel(provider: string): string {
  return provider.split(":").pop() ?? provider;
}

function AuxSelectRow({
  disabled,
  hint,
  label,
  onChange,
  options,
  value,
}: {
  disabled?: boolean;
  hint?: string;
  label: string;
  onChange: (value: string) => void;
  options: Array<{ value: string; label: string; disabled?: boolean }>;
  value: string;
}) {
  return (
    <AuxRow label={label} hint={hint}>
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
    </AuxRow>
  );
}

function AuxNumberRow({
  disabled,
  hint,
  label,
  onChange,
  placeholder = "default",
  value,
}: {
  disabled?: boolean;
  hint?: string;
  label: string;
  onChange: (value: number | null) => void;
  placeholder?: string;
  value: unknown;
}) {
  return (
    <AuxRow label={label} hint={hint}>
      <Input
        type="number"
        value={value == null ? "" : String(value)}
        disabled={disabled}
        placeholder={placeholder}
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
    </AuxRow>
  );
}

function AuxTextareaRow({
  disabled,
  hint,
  label,
  minRows = 10,
  onChange,
  value,
}: {
  disabled?: boolean;
  hint?: string;
  label: string;
  minRows?: number;
  onChange: (value: string) => void;
  value: string;
}) {
  return (
    <div className="grid gap-3 px-4 py-3">
      <div className="min-w-0">
        <div className="text-sm font-medium">{label}</div>
        {hint ? <div className="mt-1 text-sm text-muted-foreground">{hint}</div> : null}
      </div>
      <textarea
        value={value}
        disabled={disabled}
        spellCheck={false}
        rows={minRows}
        onChange={(event) => onChange(event.target.value)}
        className="w-full resize-y rounded-lg border bg-secondary px-3 py-3 font-mono text-sm leading-6 outline-none focus:border-ring disabled:opacity-60"
      />
    </div>
  );
}

function ScaffoldsMarketplace({
  activeScaffolds,
  filteredScaffolds,
  loading,
  onAddScaffold,
  onOpenScaffold,
  onQueryChange,
  onRemoveScaffold,
  query,
  savingId,
  schemaById,
  surfaceById,
}: {
  activeScaffolds: Set<string>;
  filteredScaffolds: ScaffoldInfo[];
  loading: boolean;
  onAddScaffold: (scaffoldId: string) => void;
  onOpenScaffold: (scaffoldId: string) => void;
  onQueryChange: (query: string) => void;
  onRemoveScaffold: (scaffoldId: string) => void;
  query: string;
  savingId: string | null;
  schemaById: Map<string, ScaffoldSchema>;
  surfaceById: Map<string, ReturnType<typeof listPaneContributions>[number]>;
}) {
  return (
    <>
      <h1 className="mb-7 text-center text-2xl font-medium">Scaffolds</h1>

      <div className="mb-7 flex items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={(event) => onQueryChange(event.target.value)}
            placeholder="Search scaffolds"
            className="h-9 pl-9"
          />
        </div>
        <Button variant="secondary" className="h-9 gap-1.5">
          Built in
          <ChevronDown className="size-3.5" />
        </Button>
        <Button variant="secondary" className="h-9 gap-1.5">
          All
          <ChevronDown className="size-3.5" />
        </Button>
      </div>

      <CatalogSection title="Builtins">
        {loading ? (
          <div className="px-2 py-8 text-sm text-muted-foreground">
            Loading scaffolds...
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-x-12 md:grid-cols-2">
            {filteredScaffolds.map((scaffold) => {
              const schema = schemaById.get(scaffold.id);
              const surface = surfaceById.get(scaffold.id);
              const Icon = surface?.Icon ?? Wrench;
              const enabled = activeScaffolds.has(scaffold.id);
              return (
                <CatalogRow
                  key={scaffold.id}
                  title={schema?.label ?? scaffold.label}
                  description={
                    schema?.description || scaffold.description || scaffold.id
                  }
                  enabled={enabled}
                  enabledLabel="Attached"
                  icon={<Icon className="size-6" />}
                  saving={savingId === scaffold.id}
                  onOpen={() => onOpenScaffold(scaffold.id)}
                  onToggle={() =>
                    enabled
                      ? onRemoveScaffold(scaffold.id)
                      : onAddScaffold(scaffold.id)
                  }
                />
              );
            })}
          </div>
        )}
      </CatalogSection>
    </>
  );
}

function ScaffoldProfilePage({
  bundle,
  filteredScaffolds,
  loading,
  onAddScaffold,
  onDelete,
  onOpenCatalog,
  onOpenScaffold,
  onQueryChange,
  onSaveProfile,
  query,
  savingId,
  schemaById,
  scaffolds,
  surfaceById,
}: {
  bundle: ScaffoldProfileBundle;
  filteredScaffolds: ScaffoldInfo[];
  loading: boolean;
  onAddScaffold: (scaffoldId: string) => void;
  onDelete: () => void;
  onOpenCatalog: () => void;
  onOpenScaffold: (scaffoldId: string) => void;
  onQueryChange: (query: string) => void;
  onSaveProfile: (bundle: ScaffoldProfileBundle) => void;
  query: string;
  savingId: string | null;
  schemaById: Map<string, ScaffoldSchema>;
  scaffolds: ScaffoldInfo[];
  surfaceById: Map<string, ReturnType<typeof listPaneContributions>[number]>;
}) {
  const included = new Set(bundle.scaffolds);
  const includedScaffolds = scaffolds.filter((scaffold) =>
    included.has(scaffold.id),
  );
  const availableScaffolds = filteredScaffolds.filter(
    (scaffold) => !included.has(scaffold.id),
  );
  const canDelete =
    Boolean(bundle.id) &&
    !bundle.builtin &&
    bundle.id !== DEFAULT_SCAFFOLD_PROFILE_ID;
  const [profileName, setProfileName] = useState(bundle.name || "default");
  const [instructionName, setInstructionName] = useState(
    bundle.instruction_profile_name || "Default scaffold instructions",
  );
  const [instructionText, setInstructionText] = useState(bundle.instructions || "");

  useEffect(() => {
    setProfileName(bundle.name || "default");
    setInstructionName(bundle.instruction_profile_name || "Default scaffold instructions");
    setInstructionText(bundle.instructions || "");
  }, [bundle.id, bundle.name, bundle.instruction_profile_name, bundle.instructions]);

  const saveProfilePatch = (patch: Partial<ScaffoldProfileBundle>) => {
    onSaveProfile({
      ...bundle,
      name: profileName.trim() || bundle.name || "Scaffold profile",
      instruction_profile_name: instructionName,
      instructions: instructionText,
      ...patch,
    });
  };

  return (
    <div className="mx-auto flex w-full max-w-[860px] flex-col pb-24">
      <button
        type="button"
        onClick={onOpenCatalog}
        className="mb-8 flex w-fit items-center gap-2 text-sm text-muted-foreground hover:text-foreground"
      >
        <span>Profiles</span>
        <ChevronRight className="size-3.5" />
        <span className="text-foreground">{bundle.name || "default"}</span>
      </button>

      <header className="mb-8 flex items-start justify-between gap-4">
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold">{profileName || "Scaffold profile"}</h1>
          <p className="mt-2 text-sm leading-6 text-muted-foreground">
            Configure this scaffold profile. Agent profiles that reference it pick
            up these saved scaffold settings.
          </p>
        </div>
        {canDelete ? (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            disabled={savingId === bundle.id}
            onClick={onDelete}
            title="Delete this scaffold profile"
          >
            {savingId === bundle.id ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <Trash2 className="size-3.5" />
            )}
            Delete
          </Button>
        ) : null}
      </header>

      <section className="mb-8 rounded-lg border bg-card">
        <div className="grid gap-3 border-b px-4 py-3 md:grid-cols-[minmax(0,1fr)_auto] md:items-center">
          <div className="min-w-0">
            <h2 className="text-sm font-medium">Profile details</h2>
            <p className="mt-1 text-xs leading-5 text-muted-foreground">
              Rename this scaffold profile. Agent profiles keep referencing the same profile id.
            </p>
          </div>
          <Button
            type="button"
            size="sm"
            disabled={savingId === bundle.id}
            onClick={() => saveProfilePatch({ name: profileName })}
          >
            {savingId === bundle.id ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : null}
            Save profile
          </Button>
        </div>
        <div className="grid gap-3 p-4">
          <Input
            value={profileName}
            disabled={savingId === bundle.id || bundle.builtin}
            onChange={(event) => setProfileName(event.target.value)}
            placeholder="Scaffold profile name"
            className="h-9"
          />
        </div>
      </section>

      <section className="mb-8 rounded-lg border bg-card">
        <div className="grid gap-3 border-b px-4 py-3 md:grid-cols-[minmax(0,1fr)_auto] md:items-center">
          <div className="min-w-0">
            <h2 className="text-sm font-medium">Instruction profile</h2>
            <p className="mt-1 text-xs leading-5 text-muted-foreground">
              Scaffold-specific tool-use guidance appended to the active agent
              instructions when this scaffold profile is loaded.
            </p>
          </div>
          <Button
            type="button"
            size="sm"
            disabled={savingId === bundle.id}
            onClick={() => saveProfilePatch({})}
          >
            {savingId === bundle.id ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : null}
            Save instructions
          </Button>
        </div>
        <div className="grid gap-3 p-4">
          <Input
            value={instructionName}
            onChange={(event) => setInstructionName(event.target.value)}
            placeholder="Instruction profile name"
            className="h-9"
          />
          <textarea
            value={instructionText}
            onChange={(event) => setInstructionText(event.target.value)}
            spellCheck={false}
            className="min-h-44 resize-y rounded-lg border bg-secondary px-3 py-2 font-mono text-xs leading-5 outline-none focus:border-ring"
          />
        </div>
      </section>

      <section className="mb-8">
        <h2 className="mb-3 text-sm font-medium">Included scaffolds</h2>
        <div className="rounded-lg border bg-card p-3">
          {includedScaffolds.length === 0 ? (
            <div className="px-2 py-5 text-sm text-muted-foreground">
              No scaffolds attached to this profile yet.
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
              {includedScaffolds.map((scaffold) => {
                const schema = schemaById.get(scaffold.id);
                const surface = surfaceById.get(scaffold.id);
                const Icon = surface?.Icon ?? Wrench;
                return (
                  <CatalogRow
                    key={scaffold.id}
                    title={schema?.label ?? scaffold.label}
                    description={
                      schema?.description || scaffold.description || scaffold.id
                    }
                    enabled
                    enabledLabel="Attached"
                    icon={<Icon className="size-6" />}
                    onOpen={() => onOpenScaffold(scaffold.id)}
                  />
                );
              })}
            </div>
          )}
        </div>
      </section>

      <div className="mb-7 flex items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={query}
            onChange={(event) => onQueryChange(event.target.value)}
            placeholder="Search builtins"
            className="h-9 pl-9"
          />
        </div>
        <Button variant="secondary" className="h-9 gap-1.5">
          Built in
          <ChevronDown className="size-3.5" />
        </Button>
        <Button variant="secondary" className="h-9 gap-1.5">
          All
          <ChevronDown className="size-3.5" />
        </Button>
      </div>

      <CatalogSection title="Available builtins">
        {loading ? (
          <div className="px-2 py-8 text-sm text-muted-foreground">
            Loading builtins...
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-x-12 md:grid-cols-2">
            {availableScaffolds.map((scaffold) => {
              const schema = schemaById.get(scaffold.id);
              const surface = surfaceById.get(scaffold.id);
              const Icon = surface?.Icon ?? Wrench;
              return (
                <CatalogRow
                  key={scaffold.id}
                  title={schema?.label ?? scaffold.label}
                  description={
                    schema?.description || scaffold.description || scaffold.id
                  }
                  enabled={false}
                  icon={<Icon className="size-6" />}
                  saving={savingId === scaffold.id}
                  onToggle={() => onAddScaffold(scaffold.id)}
                />
              );
            })}
          </div>
        )}
      </CatalogSection>
    </div>
  );
}

function CatalogSection({
  action,
  children,
  headingClassName = "text-sm",
  icon,
  title,
}: {
  action?: ReactNode;
  children: ReactNode;
  headingClassName?: string;
  icon?: ReactNode;
  title: string;
}) {
  return (
    <section className="mb-8">
      <h2
        className={`flex items-center border-b pb-2 font-medium text-foreground ${headingClassName}`}
      >
        <span className="flex min-w-0 items-center gap-2">
          {icon ? (
            <span className="flex size-5 items-center justify-center text-muted-foreground">
              {icon}
            </span>
          ) : null}
          <span className="truncate">{title}</span>
        </span>
        {action ? <span className="ml-auto pl-3">{action}</span> : null}
      </h2>
      <div className="pt-3">{children}</div>
    </section>
  );
}

function SectionPlusButton({
  ariaLabel,
  loading,
  onClick,
}: {
  ariaLabel: string;
  loading: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-label={ariaLabel}
      title={ariaLabel}
      disabled={loading}
      onClick={(event) => {
        event.stopPropagation();
        onClick();
      }}
      className="flex size-6 shrink-0 items-center justify-center text-lg leading-none text-muted-foreground transition-colors hover:text-foreground disabled:opacity-60"
    >
      {loading ? (
        <Loader2 className="size-3.5 animate-spin" />
      ) : (
        <span aria-hidden="true">+</span>
      )}
    </button>
  );
}

function CurrentProfileSection({
  activeProfile,
  isCustom,
  onOpen,
}: {
  activeProfile: ActiveProfileResult;
  isCustom: boolean;
  onOpen: () => void;
}) {
  const bundle = activeProfile.bundle;
  const title = bundle.name?.trim() || "Current profile";
  const provider = bundle.provider?.trim() || "";
  const description = provider || "Agent profile";
  return (
    <CatalogSection
      title="Current profile"
      icon={provider ? <ProviderLogo providerKey={provider} size={16} /> : <EgregoreLogo small />}
      headingClassName="text-base"
    >
      <ProfileCatalogRow
        title={title}
        description={description}
        current={false}
        badge={isCustom ? "Custom" : undefined}
        icon={
          provider ? (
            <ProviderLogo providerKey={provider} size={24} />
          ) : (
            <EgregoreLogo />
          )
        }
        onOpen={onOpen}
        selecting={false}
      />
    </CatalogSection>
  );
}

function ProfileCatalogRow({
  badge,
  current,
  deleting = false,
  description,
  icon,
  onDelete,
  onOpen,
  onSelect,
  selecting,
  title,
}: {
  badge?: string;
  current: boolean;
  deleting?: boolean;
  description: string;
  icon: ReactNode;
  onDelete?: () => void;
  onOpen: () => void;
  onSelect?: () => void;
  selecting: boolean;
  title: string;
}) {
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onOpen}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onOpen();
        }
      }}
      className="group grid min-h-[68px] w-full grid-cols-[2.75rem_minmax(0,1fr)_auto] items-center gap-3 rounded-md px-2 py-2 text-left hover:bg-accent/40"
    >
      <div className="flex size-11 items-center justify-center rounded-lg bg-secondary text-foreground">
        {icon}
      </div>
      <div className="min-w-0">
        <div className="flex min-w-0 items-center gap-2">
          <div className="truncate text-sm font-medium">{title}</div>
          {badge ? (
            <span className="shrink-0 rounded-full bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">
              {badge}
            </span>
          ) : current ? (
            <span className="shrink-0 rounded-full bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">
              Current
            </span>
          ) : null}
        </div>
        <div className="truncate text-xs text-muted-foreground">{description}</div>
      </div>
      <div className="flex items-center gap-1">
        {onDelete ? (
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              onDelete();
            }}
            disabled={deleting || selecting}
            className="flex size-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-destructive/15 hover:text-destructive disabled:opacity-60"
            aria-label={`Delete ${title}`}
            title={`Delete ${title}`}
          >
            {deleting ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <Trash2 className="size-4" />
            )}
          </button>
        ) : null}
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            onOpen();
          }}
          className="flex size-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
          aria-label={`Edit ${title}`}
          title={`Edit ${title}`}
        >
          <Pencil className="size-4" />
        </button>
        {onSelect && !current ? (
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              onSelect();
            }}
            disabled={selecting}
            className="flex size-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground disabled:opacity-60"
            aria-label={`Apply ${title}`}
            title={`Apply ${title}`}
          >
            {selecting ? (
              <Loader2 className="size-3.5 animate-spin" />
            ) : (
              <Check className="size-4" />
            )}
          </button>
        ) : null}
      </div>
    </div>
  );
}

function ProfileDeleteDialog({
  busy,
  onCancel,
  onConfirm,
  request,
}: {
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  request: ProfileDeleteRequest | null;
}) {
  if (!request) return null;
  const label = deleteRequestLabel(request);
  const description =
    request.kind === "scaffold"
      ? "This removes the saved scaffold-profile JSON bundle. It does not delete scaffold implementations."
      : "This removes the saved profile JSON. Existing sessions are left alone.";
  return (
    <div className="lens-modal-overlay fixed inset-0 z-[120] flex items-center justify-center px-6 py-8">
      <section
        role="dialog"
        aria-modal="true"
        aria-labelledby="profile-delete-title"
        className="lens-modal-panel w-full max-w-[420px] border bg-card p-4"
      >
        <h2 id="profile-delete-title" className="text-sm font-semibold">
          Delete {label}?
        </h2>
        <p className="mt-2 text-sm leading-6 text-muted-foreground">
          {description}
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

function deleteRequestLabel(request: ProfileDeleteRequest): string {
  const name = request.profile.name || "profile";
  if (request.kind === "agent") return `Egregore profile "${name}"`;
  if (request.kind === "overseer") return `Overseer profile "${name}"`;
  return `scaffold profile "${name}"`;
}

function EgregoreLogo({ small = false }: { small?: boolean }) {
  return (
    <img
      src="/white-sigil.svg"
      alt=""
      className={`${small ? "size-4" : "size-9"} object-contain`}
      draggable={false}
    />
  );
}

function isDefaultAgentProfile(profile: ProfileMeta): boolean {
  return (
    profile.id === "default" ||
    profile.name.trim().toLowerCase() === "default"
  );
}

function marketplaceHistoryEntriesEqual(
  left: MarketplaceHistoryEntry,
  right: MarketplaceHistoryEntry,
): boolean {
  return (
    left.tab === right.tab &&
    JSON.stringify(left.view) === JSON.stringify(right.view)
  );
}

function isMarketplaceView(value: unknown): value is MarketplaceView {
  if (!value || typeof value !== "object") return false;
  const view = value as Partial<MarketplaceView>;
  if (
    view.kind === "catalog" ||
    view.kind === "auxiliaries" ||
    view.kind === "agent-current"
  ) {
    return true;
  }
  if (
    (view.kind === "agent" ||
      view.kind === "overseer-profile" ||
      view.kind === "scaffold-profile") &&
    typeof (view as { profileId?: unknown }).profileId === "string"
  ) {
    return true;
  }
  if (
    view.kind === "agent-draft" &&
    typeof (view as { draftKey?: unknown }).draftKey === "string" &&
    typeof (view as { draft?: unknown }).draft === "object" &&
    (view as { draft?: unknown }).draft !== null
  ) {
    return true;
  }
  if (
    view.kind === "scaffold-config" &&
    typeof (view as { profileId?: unknown }).profileId === "string" &&
    typeof (view as { scaffoldId?: unknown }).scaffoldId === "string"
  ) {
    return true;
  }
  return false;
}

function isDefaultScaffoldProfile(profile: ScaffoldProfileMeta): boolean {
  return (
    profile.id === DEFAULT_SCAFFOLD_PROFILE_ID ||
    profile.name.trim().toLowerCase() === "default"
  );
}

function isDefaultOverseerProfile(
  profile: OverseerProfileBundle | OverseerProfileMeta,
): boolean {
  return (
    profile.builtin ||
    profile.id === DEFAULT_OVERSEER_PROFILE_ID ||
    profile.name.trim().toLowerCase() === "default"
  );
}

function isOverseerEnabled(activeProfile: ActiveProfileResult | null): boolean {
  const settings = activeProfile?.bundle.agent_settings;
  if (!settings) return false;
  return Boolean(getAuxiliaryRefs(settings).overseer);
}

function getActiveOverseerProfileId(
  activeProfile: ActiveProfileResult | null,
): string | null {
  const value = getAuxiliaryRefs(activeProfile?.bundle.agent_settings).overseer;
  return typeof value === "string" && value ? value : null;
}

function getAuxiliaryRefs(
  settings: Record<string, unknown> | undefined,
): Record<string, string> {
  const value = settings?.auxiliaries;
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).filter(
      ([, item]) => typeof item === "string" && item,
    ),
  ) as Record<string, string>;
}

function currentOverseerProfileFromActive(
  activeProfile: ActiveProfileResult | null,
  fallback: OverseerProfileBundle,
): OverseerProfileBundle {
  return {
    ...fallback,
    id: getActiveOverseerProfileId(activeProfile) ?? fallback.id,
    name: fallback.name,
    provider: fallback.provider,
    reasoning_effort: fallback.reasoning_effort ?? "auto",
    context_mode: fallback.context_mode ?? "summary",
    overseer_mode: fallback.overseer_mode ?? "wake",
    concurrency: fallback.concurrency ?? "concurrent",
    first_wake: fallback.first_wake ?? fallback.overseer_awake ?? 2,
    cadence: fallback.cadence ?? fallback.overseer_cadence ?? 5,
    max_tool_failures: fallback.max_tool_failures ?? null,
    consecutive_tool_failures: fallback.consecutive_tool_failures ?? null,
    overseer_awake: fallback.first_wake ?? fallback.overseer_awake ?? 2,
    overseer_cadence: fallback.cadence ?? fallback.overseer_cadence ?? 5,
    overseer_token_threshold: fallback.overseer_token_threshold ?? null,
    system_message: fallback.system_message ?? "",
    wake_ingress_template:
      fallback.wake_ingress_template ?? DEFAULT_OVERSEER_WAKE_INGRESS_TEMPLATE,
    first_wake_ingress_template:
      fallback.first_wake_ingress_template ??
      fallback.wake_ingress_template ??
      DEFAULT_OVERSEER_FIRST_WAKE_INGRESS_TEMPLATE,
    recurring_wake_ingress_template:
      fallback.recurring_wake_ingress_template ??
      fallback.wake_ingress_template ??
      DEFAULT_OVERSEER_RECURRING_WAKE_INGRESS_TEMPLATE,
    introspection_request_template:
      fallback.introspection_request_template ??
      DEFAULT_OVERSEER_INTROSPECTION_REQUEST_TEMPLATE,
    prompt_path: fallback.prompt_path,
    private_scaffold_profile_id: fallback.private_scaffold_profile_id,
    builtin: false,
  };
}
