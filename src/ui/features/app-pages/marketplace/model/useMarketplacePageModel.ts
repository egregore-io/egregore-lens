import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  ActiveProfileResult,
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
import { normalizeScaffoldProfileId } from "../../MarketplaceScaffoldViews";
import { DEFAULT_SCAFFOLD_PROFILE_ID } from "./constants";
import {
  readCachedScaffoldProfile,
  readMarketplaceCache,
  writeCachedScaffoldProfile,
  writeMarketplaceCache,
} from "./cache";
import { useMarketplaceActions } from "./actions";
import { useMarketplaceNavigation } from "./navigation";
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

  // Seed from the cross-mount snapshot cache so switching the Profiles ↔ Scaffolds surfaces (which
  // remounts this page) paints instantly instead of blanking to a spinner while the heavy snapshot
  // re-fetches; refresh() below repopulates silently in the background.
  const cached = readMarketplaceCache();
  const initialActiveProfile = workspaceProfile ?? cached?.activeProfile ?? null;
  const initialSelectedScaffoldProfile = readCachedScaffoldProfile(
    normalizeScaffoldProfileId(
      initialActiveProfile?.bundle.scaffold_profile_id ||
        DEFAULT_SCAFFOLD_PROFILE_ID,
    ),
  );

  const [tab, setTab] = useState<CatalogTab>(initialTab);
  const [view, setView] = useState<MarketplaceView>({ kind: "catalog" });
  const [query, setQuery] = useState("");
  const [activeProfile, setActiveProfile] = useState<ActiveProfileResult | null>(
    initialActiveProfile,
  );
  const [selectedScaffoldProfile, setSelectedScaffoldProfile] =
    useState<ScaffoldProfileBundle | null>(initialSelectedScaffoldProfile);
  const [scaffoldProfiles, setScaffoldProfiles] = useState<
    ScaffoldProfileMeta[]
  >(cached?.scaffoldProfiles ?? []);
  const [agentProfiles, setAgentProfiles] = useState<ProfileMeta[]>(
    cached?.agentProfiles ?? [],
  );
  const [scaffolds, setScaffolds] = useState<ScaffoldInfo[]>(
    cached?.scaffolds ?? [],
  );
  const [schemas, setSchemas] = useState<ScaffoldSchema[]>(
    cached?.schemas ?? [],
  );
  const [loading, setLoading] = useState(false);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [switchingProfileId, setSwitchingProfileId] = useState<string | null>(
    null,
  );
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
    // Only show the spinner on the first-ever (cold) load; once the snapshot is cached, remounts and
    // event-driven refreshes repopulate silently behind the already-rendered data.
    if (!readMarketplaceCache()) setLoading(true);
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
      setScaffoldProfiles(snapshot.scaffold_profiles);
      setSelectedScaffoldProfile(bundle);
      setScaffolds(snapshot.scaffolds);
      setSchemas(snapshot.scaffold_schemas);
      writeMarketplaceCache({
        activeProfile: active,
        agentProfiles: snapshot.profiles,
        scaffoldProfiles: snapshot.scaffold_profiles,
        scaffolds: snapshot.scaffolds,
        schemas: snapshot.scaffold_schemas,
      });
      writeCachedScaffoldProfile(selectedId, bundle);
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
  const actions = useMarketplaceActions({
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
  });

  return {
    ...actions,
    activeProfile,
    activeScaffoldProfileId,
    agentProfiles,
    deleteRequest,
    error,
    filteredScaffolds,
    loading,
    openPage,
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
    selectedSchema,
    setDeleteRequest,
    setQuery,
    setTab,
    setView,
    surfaceById,
    switchingProfileId,
    tab,
    view,
  };
}
