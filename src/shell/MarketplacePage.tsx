import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  Blocks,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Loader2,
  Pencil,
  Plus,
  Search,
  Settings,
  Wrench,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ProviderLogo } from "@/components/ProviderLogo";
import {
  getActiveProfile,
  getScaffoldProfile,
  getScaffoldSchemas,
  listProfiles,
  listScaffoldProfiles,
  listScaffolds,
  saveCurrentScaffoldProfileBundle,
  saveScaffoldProfileBundle,
  type ActiveProfileResult,
  type ProfileMeta,
  type ScaffoldField,
  type ScaffoldProfileBundle,
  type ScaffoldProfileMeta,
  type ScaffoldSchema,
} from "@/lib/ipc";
import type { ScaffoldInfo } from "@/lib/types";
import { listSurfaces } from "@/lib/surfaces";
import { useSubscribe } from "@/lib/useSubscribe";
import { useWorkspace } from "@/workspace/WorkspaceProvider";
import { useAppPage, type AppPage } from "./AppPageContext";
import { AgentProfilePage } from "./SettingsPage";

type CatalogTab = AppPage;
type MarketplaceView =
  | { kind: "catalog" }
  | { kind: "agent"; profileId: string }
  | { kind: "scaffold-profile"; profileId: string }
  | { kind: "scaffold-config"; profileId: string; scaffoldId: string };

const DEFAULT_SCAFFOLD_PROFILE_ID = "default";

export function MarketplacePage({ initialTab }: { initialTab: CatalogTab }) {
  const { actions, activeProfile: workspaceProfile } = useWorkspace();
  const { openPage } = useAppPage();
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
  const [scaffolds, setScaffolds] = useState<ScaffoldInfo[]>([]);
  const [schemas, setSchemas] = useState<ScaffoldSchema[]>([]);
  const [loading, setLoading] = useState(false);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [switchingProfileId, setSwitchingProfileId] = useState<string | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setTab(initialTab);
    setView({ kind: "catalog" });
    setQuery("");
  }, [initialTab]);
  useEffect(() => {
    setActiveProfile(workspaceProfile);
  }, [workspaceProfile]);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [active, profileList, scaffoldProfileList, scaffoldList, schemaList] =
        await Promise.all([
          workspaceProfile
            ? Promise.resolve(workspaceProfile)
            : getActiveProfile(),
          listProfiles(),
          listScaffoldProfiles(),
          listScaffolds(),
          getScaffoldSchemas(),
        ]);
      const selectedId =
        selectedScaffoldProfile?.id ||
        active.bundle.scaffold_profile_id ||
        DEFAULT_SCAFFOLD_PROFILE_ID;
      const bundle = await getScaffoldProfile(selectedId).catch(() =>
        getScaffoldProfile(DEFAULT_SCAFFOLD_PROFILE_ID),
      );
      setActiveProfile(active);
      setAgentProfiles(profileList.profiles);
      setScaffoldProfiles(
        scaffoldProfileList.profiles.filter(
          (profile) => !isGeneratedScaffoldProfileId(profile.id),
        ),
      );
      setSelectedScaffoldProfile(bundle);
      setScaffolds(scaffoldList.scaffolds);
      setSchemas(schemaList.scaffolds);
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }, [selectedScaffoldProfile?.id, workspaceProfile]);

  useEffect(() => {
    void refresh();
  }, [refresh]);
  useSubscribe("profiles_changed", refresh);
  useSubscribe("scaffold_profiles_changed", refresh);
  useSubscribe("scaffold_configs_changed", refresh);

  const navigateTab = useCallback(
    (nextTab: CatalogTab) => {
      openPage(nextTab);
      setTab(nextTab);
      setView({ kind: "catalog" });
      setQuery("");
    },
    [openPage],
  );

  const switchAgentProfile = useCallback(
    async (profileId: string) => {
      if (!profileId || switchingProfileId) return;
      setSwitchingProfileId(profileId);
      setError(null);
      try {
        await actions.switchProfile(profileId);
        const active = await getActiveProfile();
        setActiveProfile(active);
        await actions.refreshProfiles();
      } catch (e) {
        setError(String(e));
      } finally {
        setSwitchingProfileId(null);
      }
    },
    [actions, switchingProfileId],
  );

  const schemaById = useMemo(
    () => new Map(schemas.map((schema) => [schema.scaffold_id, schema])),
    [schemas],
  );
  const surfaceById = useMemo(
    () => new Map(listSurfaces().map((surface) => [surface.id, surface])),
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
    setLoading(true);
    setError(null);
    try {
      const bundle = await getScaffoldProfile(profileId).catch(() =>
        getScaffoldProfile(DEFAULT_SCAFFOLD_PROFILE_ID),
      );
      setSelectedScaffoldProfile(bundle);
      setView({ kind: "scaffold-profile", profileId: bundle.id });
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  const persistScaffoldProfile = useCallback(
    async (bundle: ScaffoldProfileBundle) => {
      const payload = {
        name: bundle.name || "default",
        scaffolds: bundle.scaffolds,
        scaffold_configs: bundle.scaffold_configs,
        profile_id: bundle.id,
      };
      await saveScaffoldProfileBundle(payload);
      if (bundle.id === activeScaffoldProfileId) {
        await saveCurrentScaffoldProfileBundle(payload);
      }
      const saved = await getScaffoldProfile(bundle.id);
      setSelectedScaffoldProfile(saved);
      await actions.refreshProfiles();
      return saved;
    },
    [actions, activeScaffoldProfileId],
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
      setSavingId(scaffoldId);
      setError(null);
      try {
        const nextConfigs = { ...selectedScaffoldProfile.scaffold_configs };
        delete nextConfigs[scaffoldId];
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
      };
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

  return (
    <div className="flex h-full min-h-0 flex-1 bg-background text-foreground">
      <section className="min-w-0 flex-1 overflow-hidden">
        <div className="flex h-11 shrink-0 items-center justify-between border-b px-4">
          <div className="flex min-w-0 items-center gap-3">
            <div className="min-w-0 truncate text-sm text-muted-foreground">
              {tab === "scaffolds" ? "Scaffolds" : "Profiles"}
            </div>
            <MarketplaceNavigation activeTab={tab} onNavigate={navigateTab} />
          </div>

          <div className="flex items-center gap-2">
            <Button
              variant="secondary"
              size="sm"
              className="h-7 gap-1.5"
              onClick={() => navigateTab(tab)}
            >
              <Settings className="size-3.5" />
              Manage
            </Button>
            <label className="relative flex h-7 min-w-[150px] items-center">
              <select
                value={activeProfile?.profile_id ?? ""}
                onChange={(event) =>
                  setView({ kind: "agent", profileId: event.target.value })
                }
                className="h-7 w-full appearance-none rounded-md border bg-secondary px-2 pr-7 text-sm outline-none focus:border-ring disabled:opacity-60"
                disabled={loading || agentProfiles.length === 0}
                title="Egregore profile"
              >
                {agentProfiles.length === 0 ? (
                  <option value="">Profiles</option>
                ) : (
                  agentProfiles.map((profile) => (
                    <option key={profile.id} value={profile.id}>
                      {profile.name}
                    </option>
                  ))
                )}
              </select>
              <ChevronDown className="pointer-events-none absolute right-2 size-3.5 text-muted-foreground" />
            </label>
          </div>
        </div>

        <div className="h-[calc(100%-2.75rem)] min-h-0 overflow-y-auto">
          <div className="mx-auto flex w-full max-w-[860px] flex-col px-6 pb-24 pt-10">
            {error && (
              <div className="mb-4 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
                {error}
              </div>
            )}

            {view.kind === "agent" ? (
              <AgentProfilePage initialProfileId={view.profileId} />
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
                onOpenCatalog={() => setView({ kind: "catalog" })}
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
                activeProfileId={activeProfile?.profile_id ?? null}
                activeScaffoldProfileId={activeScaffoldProfileId}
                loading={loading}
                profiles={agentProfiles}
                scaffoldProfiles={scaffoldProfiles}
                switchingProfileId={switchingProfileId}
                profileByScaffoldProfileId={profileByScaffoldProfileId}
                onOpenAgent={(profileId) =>
                  setView({ kind: "agent", profileId })
                }
                onSwitchAgent={(profileId) => void switchAgentProfile(profileId)}
                onOpenScaffoldProfile={(profileId) =>
                  void openScaffoldProfile(profileId)
                }
              />
            )}
          </div>
        </div>
      </section>
    </div>
  );
}

function MarketplaceNavigation({
  activeTab,
  onNavigate,
}: {
  activeTab: CatalogTab;
  onNavigate: (tab: CatalogTab) => void;
}) {
  return (
    <nav
      aria-label="Profile sections"
      className="flex h-7 items-center gap-0.5 rounded-md border bg-secondary p-0.5"
    >
      <MarketplaceNavigationItem
        active={activeTab === "profiles"}
        icon={<Bot className="size-3.5" />}
        label="Profiles"
        onClick={() => onNavigate("profiles")}
      />
      <MarketplaceNavigationItem
        active={activeTab === "scaffolds"}
        icon={<Blocks className="size-3.5" />}
        label="Scaffolds"
        onClick={() => onNavigate("scaffolds")}
      />
    </nav>
  );
}

function MarketplaceNavigationItem({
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
      aria-pressed={active}
      onClick={onClick}
      className={`flex h-6 items-center gap-1.5 rounded px-2 text-xs transition-colors ${
        active
          ? "bg-background text-foreground shadow-sm"
          : "text-muted-foreground hover:bg-accent hover:text-foreground"
      }`}
    >
      {icon}
      <span>{label}</span>
    </button>
  );
}

function ProfilesCatalog({
  activeProfileId,
  activeScaffoldProfileId,
  loading,
  onOpenAgent,
  onOpenScaffoldProfile,
  onSwitchAgent,
  profileByScaffoldProfileId,
  profiles,
  scaffoldProfiles,
  switchingProfileId,
}: {
  activeProfileId: string | null;
  activeScaffoldProfileId: string;
  loading: boolean;
  onOpenAgent: (profileId: string) => void;
  onOpenScaffoldProfile: (profileId: string) => void;
  onSwitchAgent: (profileId: string) => void;
  profileByScaffoldProfileId: Map<string, string[]>;
  profiles: ProfileMeta[];
  scaffoldProfiles: ScaffoldProfileMeta[];
  switchingProfileId: string | null;
}) {
  return (
    <>
      <h1 className="mb-7 text-center text-2xl font-medium">Profiles</h1>

      <CatalogSection
        title="Egregore profiles"
        icon={<EgregoreLogo small />}
        headingClassName="text-base"
      >
        {loading && profiles.length === 0 ? (
          <div className="px-2 py-8 text-sm text-muted-foreground">
            Loading profiles...
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-x-12 md:grid-cols-2">
            {profiles.map((profile) => (
              <ProfileCatalogRow
                key={profile.id}
                title={profile.name || "Default"}
                description={profile.provider || "Agent profile"}
                current={profile.id === activeProfileId}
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
                onSelect={() => onSwitchAgent(profile.id)}
                selecting={switchingProfileId === profile.id}
              />
            ))}
          </div>
        )}
      </CatalogSection>

      <CatalogSection
        title="Scaffold profiles"
        icon={<Wrench className="size-4" />}
        headingClassName="text-base"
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
  surfaceById: Map<string, ReturnType<typeof listSurfaces>[number]>;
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
  onOpenCatalog,
  onOpenScaffold,
  onQueryChange,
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
  onOpenCatalog: () => void;
  onOpenScaffold: (scaffoldId: string) => void;
  onQueryChange: (query: string) => void;
  query: string;
  savingId: string | null;
  schemaById: Map<string, ScaffoldSchema>;
  scaffolds: ScaffoldInfo[];
  surfaceById: Map<string, ReturnType<typeof listSurfaces>[number]>;
}) {
  const included = new Set(bundle.scaffolds);
  const includedScaffolds = scaffolds.filter((scaffold) =>
    included.has(scaffold.id),
  );
  const availableScaffolds = filteredScaffolds.filter(
    (scaffold) => !included.has(scaffold.id),
  );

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

      <div className="mb-8">
        <h1 className="text-2xl font-semibold">{bundle.name || "default"}</h1>
        <p className="mt-2 text-sm leading-6 text-muted-foreground">
          Configure this scaffold profile. Agent profiles that reference it pick
          up these saved scaffold settings.
        </p>
      </div>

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
  children,
  headingClassName = "text-sm",
  icon,
  title,
}: {
  children: ReactNode;
  headingClassName?: string;
  icon?: ReactNode;
  title: string;
}) {
  return (
    <section className="mb-8">
      <h2
        className={`flex items-center gap-2 border-b pb-2 font-medium text-foreground ${headingClassName}`}
      >
        {icon ? (
          <span className="flex size-5 items-center justify-center text-muted-foreground">
            {icon}
          </span>
        ) : null}
        <span>{title}</span>
      </h2>
      <div className="pt-3">{children}</div>
    </section>
  );
}

function ProfileCatalogRow({
  current,
  description,
  icon,
  onOpen,
  onSelect,
  selecting,
  title,
}: {
  current: boolean;
  description: string;
  icon: ReactNode;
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
          {current ? (
            <span className="shrink-0 rounded-full bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">
              Current
            </span>
          ) : null}
        </div>
        <div className="truncate text-xs text-muted-foreground">{description}</div>
      </div>
      <div className="flex items-center gap-1">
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

function isDefaultScaffoldProfile(profile: ScaffoldProfileMeta): boolean {
  return (
    profile.id === DEFAULT_SCAFFOLD_PROFILE_ID ||
    profile.name.trim().toLowerCase() === "default"
  );
}

function normalizeScaffoldProfileId(profileId?: string | null): string {
  if (!profileId || isGeneratedScaffoldProfileId(profileId)) {
    return DEFAULT_SCAFFOLD_PROFILE_ID;
  }
  return profileId;
}

function isGeneratedScaffoldProfileId(profileId: string): boolean {
  return (
    profileId !== DEFAULT_SCAFFOLD_PROFILE_ID &&
    (profileId === "default-scaffolds" || profileId.endsWith("-scaffolds"))
  );
}

function CatalogRow({
  description,
  enabled,
  enabledLabel,
  icon,
  onOpen,
  onToggle,
  saving = false,
  title,
}: {
  description: string;
  enabled: boolean;
  enabledLabel?: string;
  icon: ReactNode;
  onOpen?: () => void;
  onToggle?: () => void;
  saving?: boolean;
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
          onOpen?.();
        }
      }}
      className="group grid min-h-[68px] w-full grid-cols-[2.75rem_minmax(0,1fr)_2rem] items-center gap-3 rounded-md px-2 py-2 text-left hover:bg-accent/40"
    >
      <div className="flex size-11 items-center justify-center rounded-lg bg-secondary text-foreground">
        {icon}
      </div>
      <div className="min-w-0">
        <div className="flex min-w-0 items-center gap-2">
          <div className="truncate text-sm font-medium">{title}</div>
          {enabled && enabledLabel ? (
            <span className="shrink-0 rounded-full bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">
              {enabledLabel}
            </span>
          ) : null}
        </div>
        <div className="truncate text-xs text-muted-foreground">{description}</div>
      </div>
      {onToggle ? (
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            onToggle();
          }}
          disabled={saving}
          className="flex size-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-secondary hover:text-foreground"
          aria-label={enabled ? `Disable ${title}` : `Enable ${title}`}
        >
          {enabled ? <Check className="size-4" /> : <Plus className="size-4" />}
        </button>
      ) : enabled ? (
        <span className="flex size-7 items-center justify-center text-muted-foreground">
          <Check className="size-4" />
        </span>
      ) : (
        <span />
      )}
    </div>
  );
}

function ScaffoldDetailPage({
  config,
  description,
  enabled,
  icon,
  isSaving,
  onBack,
  onConfigChange,
  onToggle,
  rootLabel = "Scaffolds",
  schema,
  title,
}: {
  config: Record<string, unknown>;
  description: string;
  enabled: boolean;
  icon: ReactNode;
  isSaving: boolean;
  onBack: () => void;
  onConfigChange: (fieldName: string, value: unknown) => void;
  onToggle: () => void;
  rootLabel?: string;
  schema: ScaffoldSchema | null;
  title: string;
}) {
  return (
    <div className="mx-auto flex w-full max-w-[860px] flex-col pb-24">
      <div className="mb-8 flex items-center justify-between gap-3">
        <button
          type="button"
          onClick={onBack}
          className="flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground"
        >
          <span>{rootLabel}</span>
          <ChevronRight className="size-3.5" />
          <span className="text-foreground">{title}</span>
        </button>
      </div>

      <div className="mb-8 flex items-start gap-4">
        <div className="flex size-14 shrink-0 items-center justify-center rounded-xl bg-secondary text-foreground">
          {icon}
        </div>
        <div className="min-w-0">
          <h2 className="text-2xl font-semibold">{title}</h2>
          <p className="mt-1 max-w-2xl text-sm leading-6 text-muted-foreground">
            {description}
          </p>
        </div>
      </div>

      <div className="mb-10 flex min-h-[220px] items-center justify-center rounded-xl border bg-card/70 px-6 py-8">
        <div className="flex size-20 items-center justify-center rounded-2xl bg-secondary text-foreground shadow-sm">
          {icon}
        </div>
      </div>

      <section className="mb-8">
        <h3 className="mb-3 text-sm font-medium">Includes</h3>
        <div className="rounded-lg border bg-card">
          <div className="grid min-h-[64px] grid-cols-[2.25rem_minmax(0,1fr)_auto] items-center gap-3 px-4 py-3">
            <div className="flex size-9 items-center justify-center rounded-lg bg-secondary text-muted-foreground">
              {icon}
            </div>
            <div className="min-w-0">
              <div className="text-sm font-medium">{title}</div>
              <div className="truncate text-xs text-muted-foreground">
                {description}
              </div>
            </div>
            <ToggleSwitch checked={enabled} disabled={isSaving} onClick={onToggle} />
          </div>
        </div>
      </section>

      <section className="mb-8">
        <h3 className="mb-3 text-sm font-medium">Settings</h3>
        <div className="overflow-hidden rounded-lg border bg-card">
          {!schema || schema.fields.length === 0 ? (
            <div className="px-4 py-4 text-sm text-muted-foreground">
              No configurable settings for this scaffold.
            </div>
          ) : (
            <div className="divide-y">
              {schema.fields.map((field) => (
                <ScaffoldSettingRow
                  key={field.name}
                  field={field}
                  operations={schema.operations}
                  value={config[field.name] ?? field.default}
                  onChange={(value) => onConfigChange(field.name, value)}
                />
              ))}
            </div>
          )}
        </div>
      </section>

      <section>
        <h3 className="mb-3 text-sm font-medium">Information</h3>
        <div className="overflow-hidden rounded-lg border bg-card text-sm">
          <InfoRow label="Category" value="Built in, Scaffold" />
          <InfoRow label="Capabilities" value={schema?.operations.join(", ") || "Context"} />
          <InfoRow label="Developer" value="Lens" />
          <InfoRow label="Identifier" value={schema?.scaffold_id ?? title} />
        </div>
      </section>
    </div>
  );
}

function ScaffoldSettingRow({
  field,
  operations,
  onChange,
  value,
}: {
  field: ScaffoldField;
  operations: string[];
  onChange: (value: unknown) => void;
  value: unknown;
}) {
  const isOperationList =
    field.name === "disabled_operations" && operations.length > 0;
  return (
    <div className="grid gap-3 px-4 py-4 md:grid-cols-[minmax(0,1fr)_minmax(240px,320px)] md:items-start">
      <div className="min-w-0">
        <div className="text-sm font-medium">{field.name}</div>
        {field.description && (
          <div className="mt-1 text-xs leading-5 text-muted-foreground">
            {field.description}
          </div>
        )}
      </div>
      {isOperationList ? (
        <div className="flex flex-wrap gap-1.5">
          {operations.map((operation) => {
            const selected = Array.isArray(value) && value.includes(operation);
            return (
              <button
                key={operation}
                type="button"
                aria-pressed={selected}
                onClick={() => {
                  const next = new Set(Array.isArray(value) ? value : []);
                  if (selected) next.delete(operation);
                  else next.add(operation);
                  onChange(Array.from(next));
                }}
                className={`rounded-md border px-2 py-1 text-xs ${
                  selected
                    ? "border-[var(--lens-accent)] bg-accent text-foreground"
                    : "text-muted-foreground hover:bg-accent hover:text-foreground"
                }`}
              >
                {operation}
              </button>
            );
          })}
        </div>
      ) : (
        <ScaffoldSettingInput field={field} value={value} onChange={onChange} />
      )}
    </div>
  );
}

function ScaffoldSettingInput({
  field,
  onChange,
  value,
}: {
  field: ScaffoldField;
  onChange: (value: unknown) => void;
  value: unknown;
}) {
  if (field.kind === "bool") {
    return (
      <ToggleSwitch
        checked={Boolean(value)}
        onClick={() => onChange(!Boolean(value))}
      />
    );
  }

  if (field.kind === "select") {
    return (
      <label className="relative flex h-9 min-w-0 items-center">
        <select
          value={value == null ? "" : String(value)}
          onChange={(event) => onChange(event.target.value)}
          className="h-9 w-full appearance-none rounded-lg border bg-secondary px-3 pr-9 text-sm outline-none focus:border-ring"
        >
          {field.choices?.map((choice) => (
            <option key={choice} value={choice}>
              {choice}
            </option>
          ))}
        </select>
        <ChevronDown className="pointer-events-none absolute right-3 size-4 text-muted-foreground" />
      </label>
    );
  }

  if (field.kind === "int" || field.kind === "float") {
    return (
      <Input
        type="number"
        step={field.kind === "float" ? 0.1 : 1}
        value={value == null ? "" : String(value)}
        placeholder={field.optional ? "default" : ""}
        onChange={(event) => {
          const raw = event.target.value;
          if (raw === "") {
            onChange(null);
            return;
          }
          const parsed =
            field.kind === "float"
              ? Number.parseFloat(raw)
              : Number.parseInt(raw, 10);
          if (!Number.isNaN(parsed)) onChange(parsed);
        }}
        className="h-9 w-full rounded-lg text-sm"
      />
    );
  }

  if (field.kind === "json") {
    return <JsonSettingInput value={value} onChange={onChange} />;
  }

  return (
    <Input
      value={value == null ? "" : String(value)}
      placeholder={field.optional ? "default" : ""}
      onChange={(event) => onChange(event.target.value || null)}
      className="h-9 w-full rounded-lg text-sm"
    />
  );
}

function JsonSettingInput({
  onChange,
  value,
}: {
  onChange: (value: unknown) => void;
  value: unknown;
}) {
  const [text, setText] = useState(() =>
    value == null ? "" : JSON.stringify(value, null, 2),
  );
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setText(value == null ? "" : JSON.stringify(value, null, 2));
    setError(null);
  }, [value]);

  const commit = () => {
    const trimmed = text.trim();
    if (!trimmed) {
      onChange(null);
      setError(null);
      return;
    }
    try {
      onChange(JSON.parse(trimmed));
      setError(null);
    } catch (e) {
      setError(String(e));
    }
  };

  return (
    <div>
      <textarea
        value={text}
        onBlur={commit}
        onChange={(event) => setText(event.target.value)}
        spellCheck={false}
        className={`min-h-20 w-full resize-y rounded-lg border bg-secondary px-3 py-2 font-mono text-xs outline-none focus:border-ring ${
          error ? "border-destructive" : ""
        }`}
      />
      {error && <div className="mt-1 text-xs text-destructive">{error}</div>}
    </div>
  );
}

function ToggleSwitch({
  checked,
  disabled,
  onClick,
}: {
  checked: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={onClick}
      className={`relative h-6 w-10 rounded-full transition-colors disabled:opacity-60 ${
        checked ? "bg-[var(--lens-accent)]" : "bg-secondary"
      }`}
    >
      <span
        className={`absolute left-0 top-1 size-4 rounded-full bg-white transition-transform ${
          checked ? "translate-x-5" : "translate-x-1"
        }`}
      />
    </button>
  );
}

function InfoRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="grid gap-2 border-b px-4 py-4 last:border-b-0 sm:grid-cols-[10rem_minmax(0,1fr)]">
      <div className="text-muted-foreground">{label}</div>
      <div className="min-w-0 text-foreground">{value}</div>
    </div>
  );
}
