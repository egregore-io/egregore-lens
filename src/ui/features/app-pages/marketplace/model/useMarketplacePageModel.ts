import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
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
import { useSubscribe } from "@/lib/useSubscribe";
import { useProfilePort } from "@/stores/ai/profiles";
import { useProfileManagerPort } from "@/stores/ai/profileManager";
import { listPaneContributions } from "@/ui/workbench/protocol";
import { useAppPageNavigation } from "../../appPageNavigation";
import {
  normalizeScaffoldProfileId,
  uniqueProfileName,
} from "../../MarketplaceScaffoldViews";
import {
  DEFAULT_OVERSEER_FIRST_WAKE_INGRESS_TEMPLATE,
  DEFAULT_OVERSEER_INTROSPECTION_REQUEST_TEMPLATE,
  DEFAULT_OVERSEER_RECURRING_WAKE_INGRESS_TEMPLATE,
  DEFAULT_OVERSEER_WAKE_INGRESS_TEMPLATE,
  DEFAULT_SCAFFOLD_PROFILE_ID,
} from "./constants";
import { useMarketplaceNavigation } from "./navigation";
import {
  profileUiTrace,
} from "./profileHelpers";
import {
  filterScaffoldsByQuery,
  profileNamesByScaffoldProfileId,
  schemaMapByScaffoldId,
  surfaceMapByScaffoldId,
} from "./selectors";
import type {
  CatalogTab,
  MarketplaceView,
  ProfileDeleteRequest,
} from "./types";

export function useMarketplacePageModel({
  initialTab,
}: {
  initialTab: CatalogTab;
}) {
  const {
    activeProfile: workspaceProfile,
    refreshProfiles,
    switchProfile,
  } = useProfilePort();
  const profileManager = useProfileManagerPort();
  const { activeIntent, openPage } = useAppPageNavigation();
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

  useMarketplaceNavigation({
    activeIntent,
    initialTab,
    setQuery,
    setTab,
    setView,
    tab,
    view,
  });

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
  }, [profileManager, workspaceProfile]);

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

  const schemaById = useMemo(() => schemaMapByScaffoldId(schemas), [schemas]);
  const surfaceById = useMemo(
    () => surfaceMapByScaffoldId(listPaneContributions()),
    [],
  );
  const activeScaffoldProfileId =
    normalizeScaffoldProfileId(activeProfile?.bundle.scaffold_profile_id);
  const filteredScaffolds = useMemo(
    () => filterScaffoldsByQuery({ query, scaffolds, schemaById }),
    [query, scaffolds, schemaById],
  );
  const profileByScaffoldProfileId = useMemo(
    () => profileNamesByScaffoldProfileId(agentProfiles),
    [agentProfiles],
  );
  const selectedScaffold =
    view.kind === "scaffold-config"
      ? scaffolds.find((scaffold) => scaffold.id === view.scaffoldId) ?? null
      : null;
  const selectedSchema =
    view.kind === "scaffold-config"
      ? schemaById.get(view.scaffoldId) ?? null
      : null;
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
  }, [activeProfile, activeScaffoldProfileId, agentProfiles]);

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

  return {
    activeProfile,
    activeScaffoldProfileId,
    agentProfiles,
    createAgentProfile,
    createOverseerProfile,
    createScaffoldProfile,
    currentOverseerDraftProfileId,
    deleteRequest,
    error,
    filteredScaffolds,
    loading,
    openPage,
    overseerProfiles,
    profileByScaffoldProfileId,
    profileManager,
    query,
    refresh,
    refreshProfiles,
    savingId,
    scaffoldProfiles,
    scaffolds,
    schemaById,
    selectedScaffold,
    selectedScaffoldProfile,
    selectedScaffoldProfileIdRef,
    selectedOverseerProfile,
    selectedSchema,
    setActiveProfile,
    setCurrentOverseerDraftProfileId,
    setDeleteRequest,
    setError,
    setLoading,
    setQuery,
    setSavingId,
    setSelectedOverseerProfile,
    setSelectedScaffoldProfile,
    setSwitchingProfileId,
    setTab,
    setView,
    surfaceById,
    switchProfile,
    switchingProfileId,
    tab,
    view,
  };
}
