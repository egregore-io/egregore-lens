import { PageComing } from "@/ui/design/patterns/layout";
import { useShownHere } from "@/ui/workbench/frame/shownHere";
import { useLensDesign } from "./projectDesign";
import {
  useCallback,
  useEffect,
  useInsertionEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type MutableRefObject,
} from "react";
import { egregoreChatEnabled } from "@/lib/buildFeatures";
import {
  BookOpen, Clock3, ClipboardList, ChevronDown, LayoutDashboard, MessagesSquare, Plus, Puzzle, Settings,
  Check,
  Code2,
  ArrowUpRight,
  LayoutGrid,
  MessageSquarePlus,
  MoreHorizontal,
} from "lucide-react";
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Textarea,
} from "@/ui/design/primitives";
import { StatusBadge } from "@/ui/design/patterns";
import { coverIndex, portfolioCovers } from "@/ui/design/ProjectLandscape";
import {
  ensureProjectConciergeSession,
  enterProjectCodingMode,
  getProject,
  listRegisteredProjectIntegrations,
  openProjectWorkspaceFolder,
  pickFolderPath,
  projectStatusDigest,
  projectIconForValue,
  readProjectDashboardLayout,
  readProjectDecisionBacklinks,
  registeredExtensionsRevision,
  requestFleetChatWindow,
  subscribeRegisteredExtensions,
  TaskDiscussionSummaries,
  PROJECT_CODING_WORKBENCH_VIEW_ID,
  type ExtensionSurfaceRenderProps,
  type ProjectDetail,
  type ProjectMeta,
  type ProjectStatusDigestResult,
  updateProject,
  useNavigation,
  useOpenExtensionSurface,
  openReferenceOverlay,
  openTicketAnywhere,
  evictProjectDetailCache,
  evictProjectsListCache,
  evictProjectStatusDigestCache,
  getCachedProjectDetail,
  getCachedProjectsList,
  getCachedProjectStatusDigest,
  readProjectsListCached,
  seedProjectDetailCache,
  seedProjectsListCache,
  seedProjectStatusDigestCache,
} from "@/ui/extensions/host";
import {
  evictProjectActivityCacheSafe,
  evictProjectManagerCacheSafe,
  readProjectStatusDigestCachedSafe,
} from "./projectReadCacheAccess";
import { isBackendTimeoutError } from "@/lib/backendTimeout";
import { useLensRuntime, type LensRuntimeContract } from "@/runtime";
import { RegionErrorBoundary } from "@/ui/workbench/layout/RegionErrorBoundary";
import { LENS_PROJECTS_REFRESH_EVENT } from "@/lib/protocol";
import { projectDocumentOpenInput } from "../project-wiki/projectDocumentTabs";
import { PROJECTS_CENTER_TITLE, projectsDashboardViewRef, publishProjectsDashboardPlace } from "./projectsDashboardNavigation";
import { invalidateProjectBranches } from "./projectRepoReads";
import { projectRefreshConcerns } from "./useProjectLinkedFleet";
import { projectIntegrationViewRef } from "./projectIntegrationNavigation";
import { officialProjectIntegration, type OwnedProjectIntegration } from "./projectDependencyState";
import { useProjectDependency } from "./useProjectDependency";
import { ProjectCommentThreads, openDecisionThreadCount, projectCommentThreadRows } from "./ProjectCommentThreads";
import { ProjectReports } from "./ProjectReports";
import { ProjectOverviewAtAGlance, type GlanceHeaderContent } from "./ProjectOverviewAtAGlance";
import { overviewThreads } from "./overview-dial/threads";
import { ProjectStatistics } from "./ProjectStatistics";
import { ProjectOverview } from "./ProjectOverview";
import {
  projectDashboardStrip,
  projectDashboardTabLabel,
  projectDashboardTabForScopeChange,
  projectIntegrationTabs,
  type ActiveProjectDashboardTab,
  type ProjectDashboardTab,
  type ProjectIntegrationTabEntry,
} from "./projectDashboardTabs";
import { ProjectManagerControl } from "./ProjectManagerControl";
import { useProjectRuntimeLinkActions } from "./projectRuntimeLinkActions";
import type {
  ProjectIntegrationRenderProps,
  ProjectIntegrationActivationSnapshot,
  ProjectIntegrationOpenTarget,
} from "@/ports";
import { codingResourceIsReadOnly } from "./projectCodingModel";
import { ThemeScope } from "@/ui/design/ThemeScope";
import { DEFAULT_APPEARANCE, projectThemeScope, readAppearance, type Appearance, type ThemeTab } from "./projectAppearance";
import {
  seedProjectAppearance,
  seedProjectAppearances,
  syncRuntimeAppearancePersistence,
  useProjectAppearanceState,
} from "./ProjectThemeScope";
import "./projectDock.css";
import "./projectPageColumn.css";
import { ProjectThemes } from "./ProjectThemes";
import { ProjectsHome } from "./ProjectsHome";
import type { InventoryWitness } from "./projectWaitingRequests";
import { useProjectActionItems } from "./useProjectActionItems";
import { ProjectNeedsYouPanel } from "./ProjectNeedsYouPanel";
import { ProjectNeedsTab } from "./OverviewNeeds";
import type { DecisionOrigin } from "./DecisionAnswerCard";
import { renderDecisionDiscuss, useDecisionCardSender } from "./DecisionDiscussSlot";
import { decisionsTabCount } from "./projectDecisions";
import {
  useProjectOpenDecisions,
  type ProjectOpenDecisions,
} from "./useProjectOpenDecisions";
import { projectTrackers } from "./overviewTrackers";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import { usePhonePage } from "@/lib/phoneHistory";
import { useSurfaceHeader } from "@/ui/workbench/frame/surfaceHeader";
import { PhoneProjectHead } from "./PhoneProjects";
import { UnderPhoneHead } from "@/ui/workbench/frame/PhonePage";
import { ProjectSettings } from "./ProjectSettings";
import { ProjectCodingFiles } from "./ProjectCodingFiles";
import { humanErrorMessage } from "@/lib/humanErrors";
import {
  registerExtensionSubView,
  subscribeExtensionSubViewRequests,
  takeExtensionSubViewRequest,
} from "@/ui/extensions/host";
import { PROJECTS_DASHBOARD_SURFACE_ID, dashboardPlaceFromSubView, dashboardSubView } from "./projectsDashboardSubView";
import { ProjectNerveCenterTab, type NerveCenterPage, type NerveCenterTarget } from "./ProjectNerveCenterTab";
import {
  readPersistedDocumentReader,
  type PersistedDocumentReader,
} from "../project-wiki/ProjectDocumentSurface";
import { isWorkspaceResource, ProjectReposPanel, type FolderLinkOutcome } from "./projectWorkspaces";
import { PageDraftsProvider } from "../project-wiki/pageDrafts";
import "./projects-dashboard.css";
import "./projectDeco.css";

const PHONE_PAGE = { phoneEdge: true } as const;

type DashboardScope = { kind: "home" } | { kind: "project"; projectId: string };

/** The per-project surface's name (it was the project dashboard and the wiki). */
export const CONTROL_CENTER_TITLE = "Control Center";
/** The Control Center's documents panel (plans, docs, reports). */
export const DOCUMENTS_TITLE = "Documents";

/**
 * The projects dashboard. Nerve Center pages read their drafts from the app's
 * one draft store (APP_PAGE_DRAFTS, keyed per page), so moving between tabs,
 * projects or Back keeps unsaved page text.
 */
export function ProjectsDashboardSurface(props: ExtensionSurfaceRenderProps) {
  return (
    <PageDraftsProvider>
      <DashboardSurface key={props.contract.identity?.surfaceId} {...props} />
    </PageDraftsProvider>
  );
}

// C31 retains the last committed location while this exact surface is alive.
// It is never a surface param or a restart preference. A Back/Forward request
// is applied separately and always wins over this initial value.
function initialDashboardPlace(contract: ExtensionSurfaceRenderProps["contract"], projectId: string) {
  const saved = contract.instanceState?.snapshot.dashboardPlace;
  if (!projectId || !saved || typeof saved !== "object" || !("projectId" in saved) || saved.projectId !== projectId) return null;
  const fields: Record<string, string> = {};
  for (const [key, value] of Object.entries(saved)) {
    if (typeof value === "string") fields[key] = value;
  }
  return dashboardPlaceFromSubView(fields);
}

function initialDocumentReader(
  contract: ExtensionSurfaceRenderProps["contract"],
  projectId: string,
  page: NerveCenterPage | null,
): PersistedDocumentReader | null {
  if (!projectId || !page) return null;
  const raw = contract.instanceState?.snapshot.documentReader;
  const matched = readPersistedDocumentReader(raw, {
    projectId,
    kind: page.kind,
    slug: page.slug,
  });
  if (!matched) return null;
  return {
    projectId,
    kind: page.kind,
    slug: page.slug,
    ...(matched.sectioned !== undefined ? { sectioned: matched.sectioned } : {}),
    chapterId: matched.chapterId ?? null,
  };
}

function DashboardSurface({
  contract,
  extension,
  pane,
  updateParams,
}: ExtensionSurfaceRenderProps) {
  const runtime = useLensRuntime();
  const projectsSource = runtime.projects;
  const projectsSourceLatest = useRef(projectsSource);
  projectsSourceLatest.current = projectsSource;
  const returnTo = useRef<import("./ProjectsHome").ProjectReturn | null>(null);
  const portfolioScenes = useRef<ReadonlyMap<string, string>>(new Map());
  const projectsPane = useRef<HTMLDivElement>(null);
  const surfaceParams = contract.params ?? pane.params ?? {};
  const projectCapability = contract.capabilities.project.available
    ? contract.capabilities.project
    : null;
  const sessionCapability = contract.capabilities.session.available
    ? contract.capabilities.session
    : null;
  const projectId =
    projectCapability?.projectId ??
    (typeof surfaceParams.projectId === "string" ? surfaceParams.projectId : "");
  const navigation = useNavigation();
  const updateSurfaceParams = useCallback(
    (params: Record<string, unknown>) => {
      if (contract.capabilities.layout.available) {
        contract.actions.updateParams(params);
      } else {
        updateParams(params);
      }
    },
    [contract, updateParams],
  );
  const surfaceRegionId = contract.chrome?.regionId ?? pane?.slot ?? "main";
  const inMain =
    surfaceRegionId === "main" &&
    contract.chrome?.frame !== "floating" &&
    contract.chrome?.frame !== "native";
  const openDashboardScope = useCallback(
    (nextProjectId: string | null | undefined) => {
      if (!inMain) {
        const id = typeof nextProjectId === "string" ? nextProjectId.trim() : "";
        updateSurfaceParams({ projectId: id || undefined, edit: undefined });
        return;
      }
      navigation.to(projectsDashboardViewRef(nextProjectId));
    },
    [inMain, navigation, updateSurfaceParams],
  );
  // One project's page is its Control Center; without a project it is the Projects list.
  const surfaceTitle = projectId ? CONTROL_CENTER_TITLE : PROJECTS_CENTER_TITLE;
  const { updateParams: updateContractParams } = contract.actions;
  useEffect(() => {
    if (contract.title !== surfaceTitle) updateContractParams({}, { title: surfaceTitle });
  }, [contract.title, surfaceTitle, updateContractParams]);
  const scope: DashboardScope = projectId
    ? { kind: "project", projectId }
    : { kind: "home" };
  // "Project settings" (rail) opens the dashboard with edit=1 to drop the
  // hero straight into its purpose/instructions editor.
  const editRequested = surfaceParams.edit === "1";
  // Edit chosen from the tab row's menu on another tab: the hero opens on Overview in its editor.
  const [editAsked, setEditAsked] = useState(false);
  const [projectsInventoryState, setProjectsInventoryState] = useState<{
    source: LensRuntimeContract["projects"] | null;
    projects: ProjectMeta[];
    loaded: boolean;
    liveLoaded: boolean;
    sequence: number;
    current: boolean;
  }>(() => {
    const cached = getCachedProjectsList?.(projectsSource) ?? null;
    return {
      source: cached ? projectsSource : null,
      projects: cached ?? [],
      loaded: Boolean(cached),
      liveLoaded: false,
      sequence: 0,
      current: false,
    };
  });
  const projectsInventoryReads = useRef({ started: 0 });
  const projectsInventoryLatest = useRef(projectsInventoryState);
  projectsInventoryLatest.current = projectsInventoryState;
  const inventoryMatchesSource = projectsInventoryState.source === projectsSource;
  const visibleProjects = inventoryMatchesSource ? projectsInventoryState.projects : [];
  const visibleProjectsLoaded = inventoryMatchesSource && projectsInventoryState.loaded;
  /** The cover that a project has in the list of all projects while it has chosen none itself. */
  const defaultCoverOf = (id: string) => portfolioScenes.current.get(id) ??
    portfolioCovers(visibleProjects.filter(p => p.status !== "archived")).get(id);
  const projectsInventoryWitness = useMemo<InventoryWitness>(() => {
    const capturedSequence = projectsInventoryState.sequence;
    const capturedSource = projectsInventoryState.source;
    const witnessCurrentAtRender =
      projectsInventoryState.current && capturedSource === projectsSource;
    return {
      current: witnessCurrentAtRender,
      isCurrent: () =>
        witnessCurrentAtRender &&
        projectsInventoryLatest.current.current &&
        projectsInventoryLatest.current.sequence === capturedSequence &&
        projectsInventoryLatest.current.source === capturedSource &&
        projectsInventoryReads.current.started === capturedSequence &&
        projectsSourceLatest.current === capturedSource,
    };
  }, [projectsInventoryState.current, projectsInventoryState.sequence, projectsInventoryState.source, projectsSource]);
  const [detailState, setDetailState] = useState<{
    visit: ProjectVisit | null;
    detail: ProjectDetail | null;
    sequence: number;
    current: boolean;
  }>(() => ({
    visit: null,
    detail: getCachedProjectDetail?.(projectsSource, projectId) ?? null,
    sequence: 0,
    current: false,
  }));
  const detailReads = useRef({ started: 0, applied: 0 });
  const detailLatest = useRef(detailState);
  detailLatest.current = detailState;
  const [loadedDigest, setStatusDigest] = useState<{
    visit: ProjectVisit | null;
    digest: ProjectStatusDigestResult | null;
  }>(() => ({
    visit: null,
    digest: getCachedProjectStatusDigest?.(projectsSource, projectId) ?? null,
  }));
  // Visit token derived below; resolve SWR fallback after projectGeneration is known.
  const [error, setError] = useState<string>("");
  const [projectsListError, setProjectsListError] = useState<string>("");
  const [nerveRoot, setNerveRoot] = useState("");
  const sessionId = sessionCapability?.sessionId ?? null;
  const openExtensionSurface = useOpenExtensionSurface();
  const extensionRegistryRevision = useSyncExternalStore(
    subscribeRegisteredExtensions,
    registeredExtensionsRevision,
    registeredExtensionsRevision,
  );
  const projectIntegrations = useMemo(
    () => [...listRegisteredProjectIntegrations()],
    [extensionRegistryRevision],
  );
  const boardIntegration = projectIntegrations.find(
    ({ extension: owner, integration }) =>
      owner.id === "lens.action-board" && integration.id === "action-board",
  )?.integration;
  const actionItemsSource = boardIntegration?.actionItems;
  const { actions, actionsUnavailable, loadedActionSource } = useProjectActionItems(actionItemsSource);
  // One visit token per project visit, derived during render (so a render
  // that never commits publishes nothing) and published at commit time by
  // <ProjectVisitFence>. Runtime link writes, detail reads, tab selection
  // and link selection compare against this token so switching projects
  // never flashes the previous project's tab or selected link. A new object
  // per projectId change keeps project 1 -> 2 -> 1 from reviving 1's state.
  // React may discard a memo during Fast Refresh. Visit identity must only
  // change when the project actually changes.
  const [visit, setVisit] = useState<ProjectVisit>(() => Object.freeze({ projectId }));
  const projectGeneration = visit.projectId === projectId ? visit : Object.freeze({ projectId });
  if (projectGeneration !== visit) setVisit(projectGeneration);
  const detailResolvedForVisit = detailState.visit === projectGeneration;
  const rawProjectDetail = detailResolvedForVisit
    ? (detailState.detail?.project.id === projectId ? detailState.detail : null)
    : (detailState.detail?.project.id === projectId
        ? detailState.detail
        : (getCachedProjectDetail?.(projectsSource, projectId) ?? null));
  const projectDetail = normalizeProjectDetail(rawProjectDetail);
  const digestResolvedForVisit = loadedDigest.visit === projectGeneration;
  const statusDigest = digestResolvedForVisit
    ? (loadedDigest.digest?.project_id === projectId ? loadedDigest.digest : null)
    : (loadedDigest.digest?.project_id === projectId
        ? loadedDigest.digest
        : (getCachedProjectStatusDigest?.(projectsSource, projectId) ?? null));
  const [initialPlace] = useState(() => initialDashboardPlace(contract, projectId));
  const restoredNervePageRef = useRef<{ projectId: string; kind: string; slug: string } | null>(
    initialPlace?.tab === "nerve-center" && initialPlace.page && projectId
      ? { projectId, kind: initialPlace.page.kind, slug: initialPlace.page.slug }
      : null,
  );
  const [documentReaderState, setDocumentReaderState] = useState<{
    visit: ProjectVisit;
    reader: PersistedDocumentReader | null;
  } | null>(() => {
    const restored = initialDocumentReader(
      contract,
      projectId,
      initialPlace?.tab === "nerve-center" ? initialPlace.page : null,
    );
    return restored ? { visit: projectGeneration, reader: restored } : null;
  });
  const activeDocumentReader =
    documentReaderState?.visit === projectGeneration ? documentReaderState.reader : null;
  const currentProjectGeneration = useRef<ProjectVisit | null>(null);
  const [dashboardTabState, setDashboardTabState] = useState<{
    visit: ProjectVisit;
    tab: ActiveProjectDashboardTab;
  } | null>(() => initialPlace ? { visit: projectGeneration, tab: initialPlace.tab } : null);
  const dashboardTab: ActiveProjectDashboardTab =
    dashboardTabState?.visit === projectGeneration
      ? dashboardTabState.tab
      : projectDashboardTabForScopeChange();
  // The Nerve Center tab's place: an opener's target and the page shown.
  // View state for this visit, like the tab itself.
  const [nerveStateRaw, setNerveState] = useState<{
    visit: ProjectVisit;
    target: NerveCenterTarget;
    page: NerveCenterPage | null;
  } | null>(() => initialPlace ? {
    visit: projectGeneration, target: { section: initialPlace.section ?? null }, page: initialPlace.page,
  } : null);
  const nerveState = nerveStateRaw?.visit === projectGeneration
    ? nerveStateRaw
    : { visit: projectGeneration, target: {}, page: null };
  // Functional: the index clears an opener's target and then opens its page
  // in one pass, so each change must build on the latest state.
  const updateNerveState = useCallback(
    (change: Partial<{ target: NerveCenterTarget; page: NerveCenterPage | null }>) =>
      setNerveState((previous) => ({
        ...(previous?.visit === projectGeneration
          ? previous
          : { visit: projectGeneration, target: {}, page: null }),
        ...change,
      })),
    [projectGeneration],
  );
  const [selectedActionId, setSelectedActionId] = useState<string | null>(null);
  const [selectedThreadState, setSelectedThreadState] = useState<{
    visit: ProjectVisit;
    id: string | null;
  } | null>(null);
  const selectedThreadId =
    selectedThreadState?.visit === projectGeneration ? selectedThreadState.id : null;
  const setSelectedThreadId = useCallback(
    (id: string | null) => setSelectedThreadState({ visit: projectGeneration, id }),
    [projectGeneration],
  );
  // Detail handed to the Action Board by the Overview or a comment-thread row.
  const [selectedBoardTarget, setBoardTarget] = useState<{
    visit: ProjectVisit; taskId: string; threadId?: string; landing?: string;
  } | null>(() => initialPlace?.taskId ? {
    visit: projectGeneration, taskId: initialPlace.taskId, threadId: initialPlace.threadId,
  } : null);
  const boardTarget = selectedBoardTarget?.visit === projectGeneration ? selectedBoardTarget : null;
  // The Overview's edit mode ("Edit widgets"): view state, never stored;
  // leaving the Overview or the project ends it.
  // Pre-theme installs stored a global widget preference. Never let that
  // override a project's chosen Control Center, including on a restored tab.
  const [widgetVisit, setWidgetVisit] = useState<ProjectVisit | null>(null);
  const toggleOverviewLayout = () => {
    setWidgetVisit(current => current === projectGeneration ? null : projectGeneration);
    setOverviewEditing(false);
  };
  const [overviewEditing, setOverviewEditing] = useState(false);
  // A decision landing in progress (a D-n clicked elsewhere, see below): its
  // alias until the card is reached or the landing is dropped. Dropped after
  // its tries, on leaving the Decisions tab, and (cleared) on a project switch.
  const [landingRef, setLandingRef] = useState<{ ref: string; projectId: string } | null>(null);
  const handledLanding = useRef<{ key: string; done: boolean } | null>(null);
  const dropLanding = useCallback(() => {
    setLandingRef(null);
    if (handledLanding.current) handledLanding.current.done = true;
  }, []);
  const integrationTabs = useMemo(
    () => projectIntegrationTabs(projectIntegrations),
    [projectIntegrations],
  );
  const activeIntegrationTab = useMemo(
    () => integrationTabs.find((entry) => entry.id === dashboardTab) ?? null,
    [dashboardTab, integrationTabs],
  );
  const phone = usePhoneLayout();
  const effectiveDashboardTab: ActiveProjectDashboardTab =
    (dashboardTab.startsWith("integration:") && !activeIntegrationTab) || (!phone && dashboardTab === "reports")
      ? "overview"
      : dashboardTab;
  // Once an active integration tab unregisters, commit the fallback to
  // Overview so a later re-registration never yanks the user off Overview.
  useEffect(() => {
    if (dashboardTab.startsWith("integration:") && !activeIntegrationTab) {
      setDashboardTabState({ visit: projectGeneration, tab: "overview" });
    }
  }, [activeIntegrationTab, dashboardTab, projectGeneration]);
  const chooseDashboardTab = useCallback((tab: ActiveProjectDashboardTab) => {
    setBoardTarget(null);
    setDashboardTabState({ visit: projectGeneration, tab });
    if (tab !== "overview") setOverviewEditing(false);
    if (tab !== "decisions") dropLanding();
  }, [dropLanding, projectGeneration]);
  const openActionBoardTab = useCallback((selectedId: string | null, threadId?: string) => {
    setBoardTarget(selectedId ? { visit: projectGeneration, taskId: selectedId, threadId } : null);
    setDashboardTabState({ visit: projectGeneration, tab: "action-board" });
    setOverviewEditing(false);
    dropLanding();
  }, [dropLanding, projectGeneration]);
  // C-005: the Control Center's tab and Nerve Center page join Back/Forward
  // through the generic extension sub-view bridge. They are never surface
  // params (restorableParams stays ["projectId"], a fresh pane opens Overview);
  // a user change records the place, a restore applies it without recording.
  // C-018: the open Nerve Center section is part of the place, so Back and
  // Forward step through sections as well as pages.
  const nerveSection = nerveState.target.section ?? null;
  const dashboardPlace = useMemo(
    () => (scope.kind === "project"
      ? dashboardSubView({ tab: effectiveDashboardTab, page: nerveState.page, section: nerveSection, taskId: boardTarget?.taskId, threadId: boardTarget?.threadId })
      : null),
    [effectiveDashboardTab, nerveState.page, nerveSection, scope.kind, boardTarget],
  );
  // On the phone each part and each page of a project is one step back.
  usePhonePage("projects", phone && inMain && contract.active ? JSON.stringify([projectId || null, dashboardPlace]) : null, key => {
    const [id, subView] = JSON.parse(key) as [string | null, typeof dashboardPlace];
    navigation.to({ ...projectsDashboardViewRef(id), ...(subView ? { subView } : {}), ...(contract.identity?.surfaceId ? { surfaceId: contract.identity.surfaceId } : {}) } as Parameters<typeof navigation.to>[0]);
  });
  const [preview, setPreview] = useState<{ visit: ProjectVisit; value: Appearance; center: ThemeTab } | null>(null);
  const dashboardPlaceRef = useRef(dashboardPlace);
  useLayoutEffect(() => {
    dashboardPlaceRef.current = dashboardPlace;
  }, [dashboardPlace]);
  const instanceState = contract.instanceState;
  useEffect(() => {
    if (!instanceState) return;
    const next = projectId && dashboardPlace ? { projectId, ...dashboardPlace } : null;
    const previous = instanceState.snapshot.dashboardPlace ?? null;
    const nextReader =
      projectId &&
      effectiveDashboardTab === "nerve-center" &&
      nerveState.page &&
      activeDocumentReader &&
      activeDocumentReader.projectId === projectId &&
      activeDocumentReader.kind === nerveState.page.kind &&
      activeDocumentReader.slug === nerveState.page.slug
        ? activeDocumentReader
        : null;
    const previousReader = instanceState.snapshot.documentReader ?? null;
    const patch: Record<string, unknown> = {};
    if (JSON.stringify(previous) !== JSON.stringify(next)) patch.dashboardPlace = next;
    if (JSON.stringify(previousReader) !== JSON.stringify(nextReader)) patch.documentReader = nextReader;
    if (Object.keys(patch).length > 0) instanceState.patch(patch as never);
  }, [activeDocumentReader, dashboardPlace, effectiveDashboardTab, instanceState, nerveState.page, projectId]);
  // The project bar's "you are here" (C-015): the main Control Center
  // publishes its tab and Nerve Center page whenever they change.
  const publishedProjectId = scope.kind === "project" ? scope.projectId : null;
  useEffect(() => {
    if (!inMain || !publishedProjectId) return undefined;
    publishProjectsDashboardPlace(publishedProjectId, {
      tab: effectiveDashboardTab,
      page: nerveState.page,
      section: nerveSection,
    });
    return () => publishProjectsDashboardPlace(null, null);
  }, [inMain, publishedProjectId, effectiveDashboardTab, nerveState.page, nerveSection]);
  // Keyed by this exact instance: derivation reads the main view's own
  // adapter, so a second instance (a split) never answers for it.
  const surfaceInstanceId = contract.identity?.surfaceId ?? null;
  useEffect(() => {
    if (!inMain || !surfaceInstanceId) return undefined;
    return registerExtensionSubView(surfaceInstanceId, {
      get: () => dashboardPlaceRef.current,
    });
  }, [inMain, surfaceInstanceId]);
  const placeProjectId = scope.kind === "project" ? scope.projectId : null;
  const restoredPlaceKey = useRef<string | null>(null);
  const recordedPlaceKey = useRef<string | null>(null);
  useEffect(() => {
    if (!inMain || !placeProjectId) return undefined;
    const currentProjectId = placeProjectId;
    const take = () => {
      const request = takeExtensionSubViewRequest(
        extension.id,
        PROJECTS_DASHBOARD_SURFACE_ID,
        (params) => params.projectId === currentProjectId,
        surfaceInstanceId,
      );
      if (!request) return;
      const place = dashboardPlaceFromSubView(request.subView);
      // Mark only a restore that changes the place: a no-op restore (Overview
      // already open) must not swallow the user's next real change.
      const key = JSON.stringify([currentProjectId, dashboardSubView(place)]);
      restoredPlaceKey.current = key !== recordedPlaceKey.current ? key : null;
      setBoardTarget(place.taskId ? { visit: projectGeneration, taskId: place.taskId, threadId: place.threadId } : null);
      setPreview(null);
      setWidgetVisit(null);
      setDashboardTabState({ visit: projectGeneration, tab: place.tab });
      setNerveState({ visit: projectGeneration, target: { section: place.section ?? null }, page: place.page });
    };
    take();
    return subscribeExtensionSubViewRequests(extension.id, PROJECTS_DASHBOARD_SURFACE_ID, take);
  }, [extension.id, inMain, placeProjectId, projectGeneration, surfaceInstanceId]);
  useEffect(() => {
    if (!inMain || !placeProjectId) {
      recordedPlaceKey.current = null;
      return;
    }
    const key = JSON.stringify([placeProjectId, dashboardPlace]);
    const previous = recordedPlaceKey.current;
    recordedPlaceKey.current = key;
    // The first place of a visit is what opened it (already in history).
    if (previous === null || previous === key) return;
    if (JSON.parse(previous)[0] !== placeProjectId) return;
    // The change a restore made is not the user's: skip it once. Any other
    // change retires a leftover marker and records.
    const restored = restoredPlaceKey.current === key;
    restoredPlaceKey.current = null;
    if (restored) return;
    navigation.record({
      kind: "extension-surface",
      extensionId: extension.id,
      extensionSurfaceId: PROJECTS_DASHBOARD_SURFACE_ID,
      params: { projectId: placeProjectId },
      ...(dashboardPlace ? { subView: dashboardPlace } : {}),
      // The exact pane, on every view including the default Overview:
      // Back/Forward restore it, not a same-project sibling.
      ...(surfaceInstanceId ? { surfaceId: surfaceInstanceId } : {}),
    });
  }, [dashboardPlace, extension.id, inMain, navigation, placeProjectId, surfaceInstanceId]);
  const loadProjectDetail = useSequencedProjectDetail(
    currentProjectGeneration,
    detailReads,
    setDetailState,
    runtime,
  );
  const refreshVisitDetail = useCallback(
    (targetProjectId: string) => loadProjectDetail(targetProjectId, projectGeneration),
    [loadProjectDetail, projectGeneration],
  );
  const projectDetailCurrent =
    detailState.visit === projectGeneration &&
    detailState.current &&
    detailState.detail?.project.id === projectId;
  const detailWitness = useMemo(
    () => ({
      current: projectDetailCurrent,
      isCurrent: () => {
        const state = detailLatest.current;
        return (
          state.visit !== null &&
          currentProjectGeneration.current === state.visit &&
          state.current &&
          detailReads.current.started === state.sequence &&
          state.detail?.project.id === state.visit.projectId
        );
      },
    }),
    [projectDetailCurrent],
  );
  const [roster, setRoster] = useState<{
    visit: ProjectVisit;
    sessions: ProjectDetail["sessions"];
  } | null>(null);
  const projectSessions = roster?.visit === projectGeneration ? roster.sessions : null;
  // One owner per project visit serves both the Decisions tab's count chip
  // (read while the tab is not selected) and its panel: no second read path.
  const decisionsScope = useMemo(
    () => (projectId ? { kind: "project" as const, projectId } : null),
    [projectId],
  );
  const phoneOverview = phone && effectiveDashboardTab === "overview" && !editAsked && !editRequested;

  const sectionLabel = activeIntegrationTab?.label ?? projectDashboardTabLabel(effectiveDashboardTab as ProjectDashboardTab);
  const shownPage = effectiveDashboardTab === "nerve-center" ? nerveState.page : null;
  useShownHere(projectId && projectDetail ? {
    words: "this page",
    text: `project ${projectDetail.project.name}, ${sectionLabel}${shownPage ? `, lens://project/${projectId}/${shownPage.kind}/${shownPage.slug}` : ""}`,
  } : null);
  useSurfaceHeader(phone && scope.kind === "project" ? PHONE_PAGE : null);
  const atAGlance = effectiveDashboardTab === "overview" && (phoneOverview || widgetVisit !== projectGeneration);
  useEffect(() => {
    if (effectiveDashboardTab !== "overview" || widgetVisit !== projectGeneration) setWidgetVisit(null);
  }, [effectiveDashboardTab, projectGeneration, widgetVisit]);
  const openDecisions = useProjectOpenDecisions(decisionsScope, true);

  useEffect(() => {
    setOverviewEditing(false);
    setSelectedActionId(null);
    // Another project's alias is never searched for here; a landing for THIS
    // visit (not finished yet) is applied again by the landing effect below.
    setLandingRef(null);
  }, [projectGeneration]);

  // A board landing selects the stored task, or the board’s decision detail.
  const boardLandingKey =
    surfaceParams.tab === "action-board" && surfaceParams.projectId === projectId && surfaceParams.landing !== undefined
      ? `${projectId}#board#${String(surfaceParams.landing)}`
      : null;
  const boardTaskId = typeof surfaceParams.taskId === "string" ? surfaceParams.taskId : null;
  const boardDecision = typeof surfaceParams.decisionRef === "string" && /^D-[1-9]\d*$/.test(surfaceParams.decisionRef) ? surfaceParams.decisionRef : null;
  const handledBoardLanding = useRef<string | null>(null);
  useEffect(() => {
    if (!boardLandingKey || handledBoardLanding.current === boardLandingKey) return;
    handledBoardLanding.current = boardLandingKey;
    setBoardTarget(boardTaskId ? { visit: projectGeneration, taskId: boardTaskId, landing: boardLandingKey } : null);
    if (boardDecision) openExtensionSurface("lens.action-board", "action-board-decision", { decisionRef: boardDecision });
    setOverviewEditing(false);
    setDashboardTabState({ visit: projectGeneration, tab: "action-board" });
  }, [boardLandingKey, boardTaskId, boardDecision, openExtensionSurface, projectGeneration]);

  // A decision reference (D-n clicked in a chat or a document) opens this
  // project's Decisions tab and lands on that decision, once per click.
  const landingDecision =
    surfaceParams.tab === "decisions" && typeof surfaceParams.decisionRef === "string"
      ? surfaceParams.decisionRef
      : null;
  const landingKey =
    landingDecision && surfaceParams.projectId === projectId
      ? `${landingDecision}#${String(surfaceParams.landing ?? "")}`
      : null;
  // Once per click. Until the landing is finished (its card reached, or given
  // up on), a re-run of the tab reset (a new project visit, or React running
  // effects twice on mount) is followed by the landing again; once finished it
  // never applies again.
  const decisionsPanelRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!landingKey) return;
    const handled = handledLanding.current;
    if (handled && handled.key === landingKey && handled.done) return;
    handledLanding.current = { key: landingKey, done: false };
    setBoardTarget(null);
    setOverviewEditing(false);
    setDashboardTabState({ visit: projectGeneration, tab: "decisions" });
    if (landingDecision) setLandingRef({ ref: landingDecision, projectId });
  }, [landingDecision, landingKey, projectGeneration, projectId]);
  useEffect(() => {
    // Only this project's landing: a switch commits the new project's cards before
    // the reset clears the old landing, so the project is checked here too.
    if (!landingRef || landingRef.projectId !== projectId || effectiveDashboardTab !== "decisions") return;
    // The card is drawn after this commit: look for it a few times (bounded).
    let tries = 0;
    let timer = 0;
    const land = () => {
      const card = [...(decisionsPanelRef.current?.querySelectorAll<HTMLElement>(".lens-projects-decision-ref") ?? [])]
        .find((node) => node.textContent?.trim() === landingRef.ref)
        ?.closest<HTMLElement>("article");
      if (!card) {
        tries += 1;
        if (tries < 30) timer = window.setTimeout(land, 100);
        else dropLanding();
        return;
      }
      setLandingRef(null);
      if (handledLanding.current) handledLanding.current.done = true;
      card.scrollIntoView({ block: "center" });
      card.dataset.referenceLanded = "true";
      window.setTimeout(() => {
        delete card.dataset.referenceLanded;
      }, 2400);
    };
    land();
    return () => window.clearTimeout(timer);
  }, [dropLanding, effectiveDashboardTab, landingRef, openDecisions, projectId]);

  useEffect(() => {
    let active = true;
    let reading = false;
    let retryTimer: number | null = null;
    let timeoutAttempts = 0;
    const clearRetry = () => {
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer);
        retryTimer = null;
      }
    };
    setProjectsListError("");
    const refresh = (event?: Event) => {
      if (event) {
        invalidateProjectBranches(runtime, event);
        evictProjectsListCache?.(projectsSource, event);
      }
      clearRetry();
      const request = ++projectsInventoryReads.current.started;
      setProjectsInventoryState((prev) => ({
        source: projectsSource,
        projects: prev.source === projectsSource ? prev.projects : [],
        loaded: prev.source === projectsSource ? prev.loaded : false,
        liveLoaded: prev.source === projectsSource ? prev.liveLoaded : false,
        sequence: request,
        current: false,
      }));
      // Every signal retires the published witness immediately. While the
      // bridge is busy collapse superseding requests into one trailing read.
      if (reading) return;
      reading = true;
      const listPromise = readProjectsListCached
        ? readProjectsListCached(projectsSource)
        : projectsSource.list();
      void listPromise.then(result => {
        if (!active || request !== projectsInventoryReads.current.started) return;
        timeoutAttempts = 0;
        syncRuntimeAppearancePersistence(runtime);
        seedProjectsListCache?.(projectsSource, result.projects);
        seedProjectAppearances(projectsSource, result.projects);
        setProjectsListError("");
        setProjectsInventoryState({
          source: projectsSource,
          projects: result.projects,
          loaded: true,
          liveLoaded: true,
          sequence: request,
          current: true,
        });
      }, err => {
        if (!active || request !== projectsInventoryReads.current.started) return;
        evictProjectsListCache?.(projectsSource);
        setProjectsInventoryState((prev) => ({
          source: projectsSource,
          projects: prev.source === projectsSource && prev.liveLoaded ? prev.projects : [],
          loaded: prev.source === projectsSource && prev.liveLoaded ? prev.loaded : false,
          liveLoaded: prev.source === projectsSource ? prev.liveLoaded : false,
          sequence: request,
          current: false,
        }));
        if (isBackendTimeoutError(err)) {
          // Bridge is still starting or slow: keep a quiet loading state and
          // retry with gentle capped backoff; surface an error only on a real
          // bridge failure.
          setProjectsListError("");
          const delayMs = Math.min(1000 * (timeoutAttempts + 1), 3000);
          timeoutAttempts += 1;
          retryTimer = window.setTimeout(() => {
            retryTimer = null;
            if (active && request === projectsInventoryReads.current.started) {
              refresh();
            }
          }, delayMs);
          return;
        }
        timeoutAttempts = 0;
        setProjectsListError(errorMessage(err, "Could not load projects."));
      }).finally(() => {
        reading = false;
        if (active && request !== projectsInventoryReads.current.started) refresh();
      });
    };
    refresh();
    window.addEventListener(LENS_PROJECTS_REFRESH_EVENT, refresh);
    return () => {
      active = false;
      clearRetry();
      const cancelled = ++projectsInventoryReads.current.started;
      setProjectsInventoryState((prev) => ({
        ...prev,
        sequence: cancelled,
        current: false,
      }));
      window.removeEventListener(LENS_PROJECTS_REFRESH_EVENT, refresh);
    };
  }, [projectsSource, runtime]);


  useEffect(() => {
    const visit = projectGeneration;
    if (!visit.projectId) {
      detailReads.current.started += 1;
      setDetailState({ visit: null, detail: null, sequence: 0, current: false });
      setStatusDigest({ visit: null, digest: null });
      return;
    }
    // The native catalog overlays each saved session's registered turn. Its
    // development fallback only knows saved metadata.
    let projectionRead = 0;
    const otherSessionIds = new Set<string>();
    const refreshRoster = async (isCurrent: () => boolean) => {
      setRoster(null);
      try {
        const { sessions } = await runtime.sessions.list({ fallback: false });
        if (!isCurrent()) return;
        otherSessionIds.clear();
        const localSessions: ProjectDetail["sessions"] = [];
        for (const row of sessions) {
          if (row.project_id === visit.projectId && !row.archived_at) localSessions.push(row);
          else otherSessionIds.add(row.id);
        }
        setRoster({ visit, sessions: localSessions });
      } catch {
        if (isCurrent()) setRoster(null);
      }
    };
    const refreshObservations = (evictFirst = false, event?: Event | null) => {
      if (currentProjectGeneration.current !== visit) return;
      if (evictFirst) {
        evictProjectStatusDigestCache?.(runtime.projects, visit.projectId, event);
      }
      const sequence = ++projectionRead;
      const isCurrent = () => currentProjectGeneration.current === visit && sequence === projectionRead;
      void refreshRoster(isCurrent);
      const digestPromise = readProjectStatusDigestCachedSafe(
        runtime.projects,
        visit.projectId,
        projectStatusDigest,
      );
      void digestPromise.then(
        (digest) => {
          if (digest?.project_id) {
            seedProjectStatusDigestCache?.(runtime.projects, digest);
          } else {
            evictProjectStatusDigestCache?.(runtime.projects, visit.projectId);
          }
          if (isCurrent()) setStatusDigest({ visit, digest: digest ?? null });
        },
        () => {
          evictProjectStatusDigestCache?.(runtime.projects, visit.projectId);
          if (isCurrent()) setStatusDigest({ visit, digest: null });
        },
      );
    };
    const refresh = (evictFirst = false, event?: Event | null) => {
      otherSessionIds.clear();
      if (evictFirst) {
        evictProjectDetailCache?.(runtime.projects, visit.projectId, event);
        evictProjectManagerCacheSafe(runtime.projects, visit.projectId, event);
        evictProjectActivityCacheSafe(runtime.projects, visit.projectId, event);
      }
      void loadProjectDetail(visit.projectId, visit).catch((err) => {
        evictProjectDetailCache?.(runtime.projects, visit.projectId);
        if (currentProjectGeneration.current === visit) {
          setDetailState({ visit, detail: null, sequence: detailReads.current.started, current: false });
          setError(errorMessage(err, "Could not load project."));
        }
      });
      refreshObservations(evictFirst, event);
    };
    const sessionChanged = (event: Event) => {
      const change = (event as CustomEvent<{ id?: string; turn_changed?: boolean }>).detail;
      if (change?.turn_changed && change.id) {
        if (!otherSessionIds.has(change.id)) refreshObservations(true, event);
      } else {
        refresh(true, event);
      }
    };
    refresh(false);
    const changed = (event: Event) => {
      if (projectRefreshConcerns(event, visit.projectId)) refresh(true, event);
    };
    window.addEventListener(LENS_PROJECTS_REFRESH_EVENT, changed);
    window.addEventListener("lens:sessions-refresh", sessionChanged);
    return () => {
      projectionRead++;
      detailReads.current.started += 1;
      window.removeEventListener(LENS_PROJECTS_REFRESH_EVENT, changed);
      window.removeEventListener("lens:sessions-refresh", sessionChanged);
    };
  }, [loadProjectDetail, projectGeneration, runtime]);

  useEffect(() => {
    let cancelled = false;
    if (scope.kind === "home") {
      setNerveRoot("");
      return () => {
        cancelled = true;
      };
    }
    readProjectDashboardLayout(scope.projectId)
      .then((result) => {
        if (!cancelled) {
          setNerveRoot(nerveCenterRoot(result.path));
        }
      })
      .catch(() => {
        if (!cancelled) {
          setNerveRoot("");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [scope.kind, scope.kind === "project" ? scope.projectId : ""]);

  // The documents index and its pages live in the Nerve Center tab (C-004),
  // so no Documents tab is opened beside the Control Center on a visit.

  const selectedProject =
    projectDetail?.project ?? visibleProjects.find((project) => project.id === projectId);
  const scopedActions = useMemo(() => {
    if (!projectId) return actions;
    return actions.filter((item) => item.egregoreProjectId === projectId);
  }, [actions, projectId]);
  const openProjectTicket = (id: string | null, threadRef?: string) => {
    const alias = scopedActions.find(item => item.id === id)?.ref;
    if (alias && openReferenceOverlay({ kind: "ticket", alias, threadRef })) return;
    if (id && !threadRef && openTicketAnywhere(id, "popup") !== "fallback") return;
    openActionBoardTab(id, threadRef);
  };
  const discussions = TaskDiscussionSummaries.useProject(projectId || null, scopedActions);
  const boardUnavailable = !actionItemsSource || actionsUnavailable || actionItemsSource.readStatus?.()?.state === "stale";
  const commentsUnavailable = boardUnavailable || discussions.unavailable;
  const commentRows = useMemo(() => {
    if (!discussions.threads || commentsUnavailable || loadedActionSource !== actionItemsSource) return null;
    return projectCommentThreadRows(discussions.threads, scopedActions);
  }, [discussions.threads, commentsUnavailable, loadedActionSource, actionItemsSource, scopedActions]);
  // The project's decisions that have comment threads: rows of the same Threads tab.
  const decisionThreads = TaskDiscussionSummaries.useProjectDecisions(projectId || null);
  const surfaces = TaskDiscussionSummaries.useProjectSurfaces(projectId || null);
  const openDecisionThreads = openDecisionThreadCount(decisionThreads);
  const allThreads = useMemo(() => overviewThreads(commentRows, decisionThreads.rows, surfaces.rows), [commentRows, decisionThreads.rows, surfaces.rows]);
  // A partial read cannot establish the project count.
  const openCommentCount = commentRows && openDecisionThreads !== null && !decisionThreads.more && surfaces.rows
    ? commentRows.filter(row => row.state === "open").length + openDecisionThreads + surfaces.rows.filter(row => row.state === "open").length
    : null;
  const openSession = useCallback(
    (nextSessionId: string) => {
      navigation.to({ kind: "session", sessionId: nextSessionId });
      void sessionCapability?.focusSession?.(nextSessionId);
    },
    [navigation, sessionCapability],
  );
  const openConcierge = useCallback(() => {
    if (scope.kind !== "project") return;
    const projectName = selectedProject?.name ?? "Project";
    ensureProjectConciergeSession(scope.projectId)
      .then((session) => {
        requestFleetChatWindow(session, {
          kind: "concierge",
          projectName,
        });
        void sessionCapability?.focusSession?.(session.id);
      })
      .catch((err) => setError(errorMessage(err, "Could not open concierge.")));
  }, [scope, selectedProject?.name, sessionCapability]);
  // Documents (the hero shortcut) and a plan named by an Overview tracker go
  // to the Nerve Center tab; a plan opens as its page there.
  const openProjectWiki = useCallback(
    (slug?: string, kind: "plans" | "reports" = "plans") => {
      if (scope.kind !== "project") return;
      chooseDashboardTab("nerve-center");
      setNerveState({
        visit: projectGeneration,
        target: slug ? { kind, slug } : {},
        page: null,
      });
    },
    [chooseDashboardTab, projectGeneration, scope.kind],
  );
  // "From <page>" on a decision (C-075) opens that page in the Nerve Center tab,
  // in its own section.
  const openDecisionOrigin = useCallback(
    (origin: DecisionOrigin) => {
      if (scope.kind !== "project") return;
      const kind = origin.kind === "plans" || origin.kind === "reports" ? origin.kind : "docs";
      chooseDashboardTab("nerve-center");
      setNerveState({
        visit: projectGeneration,
        target: { kind, slug: origin.slug, section: origin.section ?? null },
        page: null,
      });
    },
    [chooseDashboardTab, projectGeneration, scope.kind],
  );
  const openCodingMode = useCallback(async () => {
    if (scope.kind !== "project" || !projectDetail) return;
    const sessions = projectDetail.sessions ?? [];
    const existing =
      sessions.find((session) => session.id === sessionId) ??
      [...sessions].sort((a, b) => b.updated_at - a.updated_at)[0];
    let targetId: string | null = existing?.id ?? null;
    if (!targetId) {
      const visit = currentProjectGeneration.current;
      // No session linked yet — coding mode binds to one, so mint it under
      // the project on the way in.
      try {
        targetId =
          (await sessionCapability?.newProjectSession?.(scope.projectId)) ?? null;
      } catch (err) {
        if (currentProjectGeneration.current === visit) {
          setError(errorMessage(err, "Could not start a coding session."));
        }
        return;
      }
      if (!targetId || currentProjectGeneration.current !== visit) return;
      loadProjectDetail(scope.projectId, visit).catch(() => {});
    }
    enterProjectCodingMode({
      projectId: scope.projectId,
      sessionId: targetId,
    });
    // navigation.to records AND activates exactly once via the realizer's
    // takeover case. projectName/sessionTitle are stripped: they are not in
    // the coding view's restorableParams (["projectId","sessionId"]).
    navigation.to({
      kind: "takeover",
      viewDefId: PROJECT_CODING_WORKBENCH_VIEW_ID,
      params: {
        projectId: scope.projectId,
        sessionId: targetId,
      },
    });
    void sessionCapability?.focusSession?.(targetId);
  }, [loadProjectDetail, navigation, projectDetail, scope, sessionCapability, sessionId]);
  // Coding mode needs something to code on: a workspace resource or, failing
  // that, an existing session whose repo it can adopt.
  const codingModeAvailable =
    scope.kind === "project" &&
    Boolean(
      projectDetail &&
        ((projectDetail.resources ?? []).some(isWorkspaceResource) ||
          (projectDetail.sessions ?? []).length),
    );
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const detachFolder = useCallback(
    async (resourceId: string) => {
      if (scope.kind !== "project") return;
      const visit = currentProjectGeneration.current;
      try {
        await runtime.projects.removeResource(resourceId);
        if (currentProjectGeneration.current !== visit) return;
        await loadProjectDetail(scope.projectId, visit);
      } catch (err) {
        if (currentProjectGeneration.current === visit) {
          setError(errorMessage(err, "Could not detach the folder."));
        }
      }
    },
    [loadProjectDetail, runtime, scope],
  );
  // The one folder link of the page (C44): a typed path and Browse (the
  // Repos widget's "Link repo") end here. The host validates the
  // path and decides repo or folder (a `.git` entry); nothing here runs git.
  const linkFolder = useCallback(
    async (path: string, expectedVisit?: ProjectVisit | null): Promise<FolderLinkOutcome> => {
      if (scope.kind !== "project") return { status: "refused", reason: "No project is shown." };
      const visit = expectedVisit === undefined ? currentProjectGeneration.current : expectedVisit;
      if (!visit || currentProjectGeneration.current !== visit || visit.projectId !== scope.projectId) {
        return { status: "refused", reason: "Project view changed." };
      }
      try {
        const result = await runtime.projects.linkFolder(scope.projectId, path);
        if (currentProjectGeneration.current === visit) {
          await loadProjectDetail(scope.projectId, visit);
        }
        return { status: result.status, resourceId: result.resource.id };
      } catch (err) {
        return { status: "refused", reason: hostRefusalText(err) };
      }
    },
    [loadProjectDetail, runtime, scope],
  );
  const browseFolder = useCallback(async (): Promise<FolderLinkOutcome | null> => {
    if (scope.kind !== "project") return null;
    const visit = currentProjectGeneration.current;
    if (!visit || visit.projectId !== scope.projectId) return null;
    let folder: string | null = null;
    try {
      folder = await pickFolderPath(
        runtime.windows.pickFolderPath,
        folderInputRef.current,
      );
    } catch {
      folder = null;
    }
    if (!folder?.trim() || currentProjectGeneration.current !== visit) return null;
    return linkFolder(folder, visit);
  }, [linkFolder, runtime, scope]);
  const startNewSession = useCallback(() => {
    if (scope.kind !== "project") {
      if (!sessionCapability?.newChat) {
        setError("Session capability is unavailable.");
        return;
      }
      Promise.resolve(sessionCapability.newChat({ projectId: null }))
        .then(() => navigation.focusMainChat())
        .catch((err: unknown) =>
          setError(errorMessage(err, "Could not start a session.")),
        );
      return;
    }
    // Mint a real session under the project so it shows up in the rail and
    // Sessions widget immediately, then jump into its chat.
    if (!sessionCapability?.newProjectSession) {
      setError("Session capability is unavailable.");
      return;
    }
    const visit = currentProjectGeneration.current;
    sessionCapability
      .newProjectSession(scope.projectId)
      .then((newSessionId) => {
        if (!newSessionId || currentProjectGeneration.current !== visit) return;
        navigation.to({ kind: "session", sessionId: newSessionId });
        loadProjectDetail(scope.projectId, visit).catch(() => {});
      })
      .catch((err) => {
        if (currentProjectGeneration.current === visit) {
          setError(errorMessage(err, "Could not start a session."));
        }
      });
  }, [loadProjectDetail, navigation, scope, sessionCapability]);

  const renderProjectHero = (glance?: GlanceHeaderContent, settings = false) => (
    <ProjectHero
      key={`hero-${projectId}`}
      settings={settings}
      glance={glance}
      onOpenActionBoard={() => openActionBoardTab(null)}
      autoEdit={editRequested || editAsked}
      detail={projectDetail}
      fallbackName={selectedProject?.name ?? "Project"}
      onEditConsumed={() => {
        setEditAsked(false);
        if (editRequested) updateSurfaceParams({ edit: "" });
      }}
      onHome={() => openDashboardScope(null)}
      onNewSession={startNewSession}
      onOpenCodingMode={openCodingMode}
      onOpenConcierge={openConcierge}
      onOpenProjectWiki={() => openProjectWiki()}
      codingModeAvailable={codingModeAvailable}
      onProjectUpdated={(project) => {
        syncRuntimeAppearancePersistence(runtime);
        seedProjectAppearance(projectsSource, project.id, project.metadata?.appearance ?? null);
        setDetailState((current) => {
          if (current.detail?.project.id !== project.id) return current;
          const nextDetail = { ...current.detail, project };
          seedProjectDetailCache?.(projectsSource, nextDetail);
          return { ...current, detail: nextDetail };
        });
      }}
    />
  );

  const currentDetail =
    detailState.visit === projectGeneration && detailState.detail?.project.id === projectId
      ? detailState.detail
      : null;
  syncRuntimeAppearancePersistence(runtime);
  const cachedAppearanceState = useProjectAppearanceState(
    scope.kind === "project" ? projectId : null,
    { fetch: false, projects: projectsSource },
  );
  const selectedProjectAppearanceKnown =
    selectedProject !== undefined &&
    selectedProject !== null &&
    "appearance" in selectedProject &&
    selectedProject.appearance !== undefined;
  const detailSettled = detailState.visit === projectGeneration && detailState.current;

  const editing = preview?.visit === projectGeneration ? preview : null;
  const themeKnown =
    Boolean(editing) ||
    Boolean(currentDetail) ||
    selectedProjectAppearanceKnown ||
    cachedAppearanceState.ready ||
    detailSettled;
  const [coldThemeTimedOutVisit, setColdThemeTimedOutVisit] = useState<ProjectVisit | null>(null);
  useEffect(() => {
    if (scope.kind !== "project" || themeKnown || Boolean(error)) return;
    const visit = projectGeneration;
    const timer = window.setTimeout(() => {
      setColdThemeTimedOutVisit(visit);
    }, 1200);
    return () => window.clearTimeout(timer);
  }, [scope.kind, themeKnown, error, projectGeneration]);
  const themePending =
    scope.kind === "project" &&
    !themeKnown &&
    !error &&
    coldThemeTimedOutVisit !== projectGeneration;
  const theme =
    editing?.value ??
    (currentDetail
      ? readAppearance(currentDetail.project.metadata?.appearance)
      : cachedAppearanceState.ready
        ? (cachedAppearanceState.appearance ?? DEFAULT_APPEARANCE)
        : selectedProjectAppearanceKnown
          ? readAppearance(selectedProject.appearance)
          : DEFAULT_APPEARANCE);
  const themedTab: ThemeTab | undefined = effectiveDashboardTab === "nerve-center" ? "nerve"
    : effectiveDashboardTab === "action-board" ? "board"
    : effectiveDashboardTab === "jobs" ? "jobs"
    : effectiveDashboardTab === "threads" ? "threads"
    : effectiveDashboardTab === "overview" ? "control" : undefined;
  const center = themedTab ?? editing?.center ?? "control";
  const themeScope = {
    ...projectThemeScope(theme, themedTab, useLensDesign()),
    ...(themedTab ? { "data-pc-layout": theme[themedTab].layout } : {}),
  };
  const showThemes = () => {
    if (editing) { setPreview(null); return; }
    setPreview({ visit: projectGeneration, value: theme, center });
    setWidgetVisit(null);
    chooseDashboardTab("overview");
  };
  const showCenter = (next: ThemeTab) => {
    if (currentProjectGeneration.current !== projectGeneration) return;
    setPreview(old => old?.visit === projectGeneration ? { ...old, center: next } : old);
    if (next === "control") setWidgetVisit(null);
    chooseDashboardTab(next === "nerve" ? "nerve-center" : next === "board" ? "action-board" : next === "jobs" ? "jobs"
      : next === "threads" ? "threads" : "overview");
  };
  const agentEntry = integrationTabs.find(entry => entry.owned.integration.projectManagerDeclaration);
  const jobsIntegration = officialProjectIntegration(projectIntegrations, "nexus");
  const jobsEntry = integrationTabs.find(entry => entry.owned === jobsIntegration);
  const panelEntry = effectiveDashboardTab === "jobs" ? jobsEntry : activeIntegrationTab;
  type Context = NonNullable<ProjectIntegrationRenderProps["agentLaunch"]>;
  const [agentRequest, setAgentRequest] = useState<{
    visit: ProjectVisit; entry: ProjectIntegrationTabEntry["id"]; origin: string; request: NonNullable<Context["request"]>;
  } | null>(null);
  const [filterAuthor, setFilterAuthor] = useState<{ visit: ProjectVisit; name: string } | null>(null);
  const requestSequence = useRef(0);
  function launch(action: "launch" | "link", initialPrompt = "") {
    if (!agentEntry || !currentDetail || currentProjectGeneration.current !== projectGeneration) return;
    setAgentRequest({ visit: projectGeneration, entry: agentEntry.id, origin: action === "launch" ? effectiveDashboardTab : agentEntry.id,
      request: { action, initialPrompt, id: String(++requestSequence.current) } });
    if (action === "link") chooseDashboardTab(agentEntry.id);
  }
  const dialogOnly = agentRequest?.visit === projectGeneration && agentRequest.origin === effectiveDashboardTab
    && agentRequest.request.action === "launch" && activeIntegrationTab !== agentEntry;
  const agentLaunch: Context | undefined = currentDetail && (activeIntegrationTab === agentEntry || dialogOnly) && agentEntry ? {
    dialogOnly,
    projectName: currentDetail.project.name,
    recentDiscussions: commentRows?.slice(0, 3).map(({ task, threadId }) => ({
      id: threadId, title: task.title, ref: task.ref ?? "",
      open: () => {
        if (currentProjectGeneration.current === projectGeneration) openProjectTicket(task.id, threadId);
      },
    })) ?? null,
    folders: currentDetail.resources.flatMap(folder =>
      folder.project_id === projectId && isWorkspaceResource(folder) && folder.path && !codingResourceIsReadOnly(folder)
        ? [{ id: folder.id, label: folder.label, path: folder.path }] : []),
    request: agentRequest?.visit === projectGeneration && agentRequest.entry === agentEntry.id ? agentRequest.request : undefined,
    onConsumed: id => setAgentRequest(old => old?.visit === projectGeneration && old.request.id === id ? null : old),
    onThreads: name => {
      if (currentProjectGeneration.current !== projectGeneration) return;
      setFilterAuthor({ visit: projectGeneration, name });
      chooseDashboardTab("threads");
    },
  } : undefined;
  useEffect(() => {
    if (agentRequest && (agentRequest.visit !== projectGeneration || agentRequest.origin !== effectiveDashboardTab)) setAgentRequest(null);
    if (filterAuthor && (filterAuthor.visit !== projectGeneration || effectiveDashboardTab !== "threads")) setFilterAuthor(null);
    if (preview && preview.visit !== projectGeneration) setPreview(null);
  }, [projectGeneration, effectiveDashboardTab, agentRequest, filterAuthor, preview]);

  const openProjectDecision = (decisionRef: string) => {
    setBoardTarget(null);
    setOverviewEditing(false);
    setDashboardTabState({ visit: projectGeneration, tab: "decisions" });
    if (decisionRef && projectId) setLandingRef({ ref: decisionRef, projectId });
  };

  const ProjectMark = projectIconForValue(selectedProject?.icon);
  const contentPane = useRef<HTMLDivElement>(null);
  const positions = useMemo(() => new Map<string, number>(), [projectGeneration]);
  const scrollKey = JSON.stringify(dashboardPlace);
  useLayoutEffect(() => {
    const panel = contentPane.current;
    if (!panel) return;
    panel.scrollTop = positions.get(scrollKey) ?? 0;
    const remember = () => {
      positions.set(scrollKey, panel.scrollTop);
      if (positions.size > 64) positions.delete(positions.keys().next().value!);
    };
    panel.addEventListener("scroll", remember);
    return () => panel.removeEventListener("scroll", remember);
  }, [positions, scrollKey]);
  function selectWorkspaceTab(tab: ActiveProjectDashboardTab) {
    setPreview(null);
    chooseDashboardTab(tab);
  }
  return (
    <div ref={projectsPane} className={"lens-projects-dashboard" + (scope.kind === "home" ? " lens-projects-dashboard-home" : phone ? " phone-project" : "")}>
      {/* Must stay the FIRST child: see ProjectVisitFence. */}
      <ProjectVisitFence visit={projectGeneration} current={currentProjectGeneration} />
      {/* Workspace navigation stays mounted across project tabs. */}
      <div className="lens-projects-dashboard-inner" data-project={scope.kind === "project" || undefined} data-deco={(scope.kind === "project" && themeScope["data-pc-design"] === "deco") || undefined} data-phone-scroll={phone && scope.kind === "project" ? "" : undefined}
        data-glance={scope.kind === "project" && atAGlance || undefined}
        data-lens-opening-pending={themePending || (!visibleProjectsLoaded && !projectsListError) ? "" : undefined}
        data-theme-pending={themePending ? "true" : undefined}>
        {(error || projectsListError) ? (
          <div className="lens-projects-error">{error || projectsListError}</div>
        ) : null}

        {scope.kind === "home" ? (
          <ProjectsHome returnTo={returnTo}
            actions={actions}
            actionsUnavailable={!actionItemsSource || actionsUnavailable || loadedActionSource !== actionItemsSource || actionItemsSource.readStatus?.()?.state === "stale"}
            actionItemsSource={actionItemsSource ?? null}
            projects={visibleProjects}
            projectsLoaded={visibleProjectsLoaded}
            projectsLoading={!visibleProjectsLoaded && !projectsListError}
            projectsInventoryWitness={projectsInventoryWitness}
            homePaneId={pane.id}
            homeActive={contract.active}
            onOpenProject={(id, scenes) => { portfolioScenes.current = scenes; openDashboardScope(id); }}
            onOpenItem={(itemKey, title) => {
              const params = { homePaneId: pane.id, itemKey };
              if (contract.capabilities.layout.available) {
                contract.capabilities.layout.openSurface({
                  kind: "extension", extensionId: extension.id, extensionSurfaceId: "projects-home-item",
                  params, dedupeParams: ["homePaneId"], placement: "tab", regionAffinity: "right", title,
                });
              } else {
                openExtensionSurface(extension.id, "projects-home-item", params, { chrome: "inspector", slot: "right", title });
              }
            }}
          />
        ) : null}

        {scope.kind === "project" ? (
          // Fallback picker for Browse when the native folder dialog is unavailable.
          <input
            ref={folderInputRef}
            type="file"
            className="u-hidden"
            // @ts-expect-error non-standard directory-picker attribute
            webkitdirectory=""
            aria-hidden="true"
            tabIndex={-1}
          />
        ) : null}

        {scope.kind === "project" && phone && !shownPage && (
          <PhoneProjectHead name={selectedProject?.name ?? "Project"} projectId={scope.projectId} projects={visibleProjects} active={effectiveDashboardTab}
            tabs={integrationTabs.filter(entry => entry !== agentEntry)} counts={{ threads: openCommentCount ?? undefined }}
            onSection={id => selectWorkspaceTab(id as ActiveProjectDashboardTab)} onSettings={() => selectWorkspaceTab("roles")} choose={openDashboardScope}
            create={[
              ...(actionItemsSource ? [{ label: "New task", icon: <ClipboardList aria-hidden="true" size={20} />, run: () => openExtensionSurface("lens.action-board", "action-board-new", { projectId: scope.projectId, project: selectedProject?.name ?? "" }) }] : []),
              { label: "New page", icon: <BookOpen aria-hidden="true" size={20} />, run: () => selectWorkspaceTab("nerve-center") },
              ...(agentEntry && currentDetail ? [{ label: "Launch an agent", icon: <Plus aria-hidden="true" size={20} />, run: () => launch("launch") },
                { label: "Link an agent", icon: <Puzzle aria-hidden="true" size={20} />, run: () => launch("link") }] : []),
              { label: "Link a folder", icon: <LayoutGrid aria-hidden="true" size={20} />, run: () => { if (currentDetail) void browseFolder(); else selectWorkspaceTab("roles"); } },
              ...projectShortcuts({ codingModeAvailable, onOpenCodingMode: openCodingMode, onOpenProjectWiki: () => openProjectWiki() })
                .map(({ label, Icon, open, disabled, title }) => ({ label, icon: <Icon aria-hidden="true" size={20} />, run: open, disabled: disabled ? title ?? label : undefined })),
              ...(egregoreChatEnabled ? [{ label: "New session", icon: <MessageSquarePlus aria-hidden="true" size={20} />, run: startNewSession },
                { label: "Concierge", icon: <MessagesSquare aria-hidden="true" size={20} />, run: openConcierge }] : []),
            ]} />
        )}
        {scope.kind === "project" && !phone && (
          <div
            className="lens-projects-tab-row pc-dock"
            style={
              selectedProject?.color
                ? ({ "--pc-project-color": selectedProject.color } as React.CSSProperties)
                : undefined
            }
          >
            <div className="pc-crumbs">
              <button type="button" onClick={() => openDashboardScope(null)}>Projects</button>
              <span>/</span>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button className="pc-switch" type="button" title="Switch project">
                    <ProjectMark size={16} /><b>{selectedProject?.name ?? "Project"}</b><ChevronDown size={14} />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start">
                  {visibleProjects.map(item => <DropdownMenuItem key={item.id} onSelect={() => openDashboardScope(item.id)}>
                    {item.name}{item.id === projectId && <Check size={15} />}
                  </DropdownMenuItem>)}
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
            <ProjectDashboardTabs
              projectId={scope.projectId}
              active={activeIntegrationTab && activeIntegrationTab === agentEntry ? "overview" : effectiveDashboardTab}
              decisions={openDecisions}
              integrationTabs={integrationTabs.filter(entry => entry !== agentEntry)}
              openCommentCount={openCommentCount}
              onChange={selectWorkspaceTab}
              themesOpen={Boolean(editing)}
              deco={themeScope["data-pc-design"] === "deco"}
            />
            <div className="pc-quick">
              <details key={effectiveDashboardTab} onBlur={event => {
                if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
              }} onKeyDown={event => {
                if (event.key !== "Escape") return;
                event.currentTarget.open = false;
                event.currentTarget.querySelector("summary")?.focus();
              }}>
                <summary role="button" aria-label={`Create in ${selectedProject?.name ?? "project"}`}><Plus size={18} /></summary>
                <div onClick={event => {
                  if ((event.target as Element).closest("button")) event.currentTarget.closest("details")!.open = false;
                }}>
                  {actionItemsSource ? (
                    <button type="button" onClick={() => selectWorkspaceTab("action-board")}>New ticket</button>
                  ) : null}
                  <button type="button" onClick={() => selectWorkspaceTab("nerve-center")}>New document</button>
                  {agentEntry && currentDetail ? <>
                    <button type="button" onClick={() => launch("launch")}>Launch agent</button>
                    <button type="button" onClick={() => launch("link")}>Link an agent</button>
                  </> : null}
                  <button type="button" onClick={() => {
                    if (currentDetail) void browseFolder();
                    else selectWorkspaceTab("roles");
                  }}>Link folder</button>
                </div>
              </details>
              {effectiveDashboardTab === "overview" ? (
                <button type="button" className="lens-overview-layout-toggle" onClick={toggleOverviewLayout}>
                  <LayoutGrid size={15} /> {atAGlance ? "Widget layout" : "At a glance"}
                </button>
              ) : null}
              {effectiveDashboardTab !== "overview" && effectiveDashboardTab !== "roles" ? (
                <ProjectActionsMenu
                  className="lens-projects-tab-actions"
                  pages={(["decisions", "needs-you", "statistics"] as const).map(tab => ({
                    label: tab === "statistics" ? "Statistics" : projectDashboardTabLabel(tab), open: () => selectWorkspaceTab(tab),
                  }))}
                  shortcuts={projectShortcuts({ codingModeAvailable, onOpenCodingMode: openCodingMode, onOpenProjectWiki: () => openProjectWiki() })}
                  onNewSession={startNewSession}
                  onHome={() => openDashboardScope(null)}
                  onEdit={projectDetail?.project.id === scope.projectId ? () => {
                    chooseDashboardTab("overview");
                    setEditAsked(true);
                  } : undefined}
                  onOpenConcierge={openConcierge}
                />
              ) : null}
              <button type="button" aria-label="Project settings" title="Project settings"
                aria-pressed={effectiveDashboardTab === "roles" || Boolean(editing)} onClick={() => selectWorkspaceTab("roles")}>
                <Settings size={18} />
              </button>
            </div>
            {effectiveDashboardTab === "overview" && !atAGlance ? (
              <Button
                size="sm"
                variant="quiet"
                className="lens-projects-edit-widgets"
                onClick={() => setOverviewEditing((current) => !current)}
              >
                {overviewEditing ? (
                  <Check aria-hidden="true" className="lens-projects-button-icon" />
                ) : (
                  <LayoutGrid aria-hidden="true" className="lens-projects-button-icon" />
                )}
                {overviewEditing ? "Done editing" : "Edit widgets"}
              </Button>
            ) : null}
          </div>
        )}

        {currentDetail && editing && <ProjectThemes key={projectId} project={currentDetail.project} active={center}
          preview={theme} change={value => setPreview({ visit: projectGeneration, value, center })}
          navigate={showCenter} close={() => setPreview(null)} onSaved={project => {
            if (currentProjectGeneration.current !== projectGeneration) return;
            syncRuntimeAppearancePersistence(runtime);
            seedProjectAppearance(projectsSource, project.id, project.metadata?.appearance ?? null);
            setDetailState(old => old.detail?.project.id === project.id ? { ...old, detail: { ...old.detail, project } } : old);
            setPreview(null);
          }} />}
        {scope.kind === "project" && dialogOnly && agentEntry && agentLaunch && (
              <ProjectIntegrationTabView agentLaunch={agentLaunch}
                key={`launch:${scope.projectId}:${agentRequest?.request.id}`}
                entry={agentEntry}
                projectId={scope.projectId}
                projectName={projectDetail?.project.id === scope.projectId ? projectDetail.project.name : undefined}
                runtimeLinks={projectDetail?.project.id === scope.projectId ? projectDetail.runtime_links : []}
                selectedId={selectedThreadId}
                onSelect={setSelectedThreadId}
                onNavigate={(target) => navigation.to(projectIntegrationViewRef(target))}
                visit={projectGeneration}
                currentVisit={currentProjectGeneration}
                refreshProjectDetail={refreshVisitDetail}
              />
        )}
        {scope.kind === "project" ? (
          <ThemeScope value={themeScope}><UnderPhoneHead.Provider value={phone}>
          <div ref={contentPane}
            data-project-page={effectiveDashboardTab}
            data-board-layout={effectiveDashboardTab === "action-board" ? theme.board.layout : undefined}
            data-jobs-layout={effectiveDashboardTab === "jobs" ? theme.jobs.layout : undefined}
            data-threads-layout={effectiveDashboardTab === "threads" ? theme.threads.layout : undefined}
            data-control-layout={effectiveDashboardTab === "overview" ? theme.control.layout : undefined}
            data-nerve-layout={effectiveDashboardTab === "nerve-center" ? theme.nerve.layout : undefined}
            {...themeScope}
            aria-labelledby={phone || activeIntegrationTab === agentEntry || effectiveDashboardTab === "statistics" ? undefined : `project-dashboard-tab-${effectiveDashboardTab}`}
            aria-label={phone || activeIntegrationTab === agentEntry || effectiveDashboardTab === "statistics" ? sectionLabel : undefined}
            className="lens-projects-tab-panel"
            id="project-dashboard-panel"
            role={phone ? "region" : "tabpanel"}
          >
            {themeScope["data-pc-design"] === "deco" && effectiveDashboardTab === "reports" &&
              <h1 className="pc-reports-title">Recent reports</h1>}
            {effectiveDashboardTab === "statistics" ? (
              <ProjectStatistics key={scope.projectId} projectId={scope.projectId} name={selectedProject?.name ?? "Project"}
                owner={actionItemsSource} revision={JSON.stringify(scopedActions.map(item => [item.id, item.updatedAt, item.status, item.assignee?.id]))}
                onBack={() => chooseDashboardTab("overview")} />
            ) : atAGlance ? (
              <ProjectOverviewAtAGlance key={scope.projectId} widgets={theme.control.widgets}
                cover={coverIndex(scope.projectId, projectDetail?.project.metadata?.cover ?? defaultCoverOf(scope.projectId))}
                layout={theme.control.layout}
                navigate={chooseDashboardTab}
                editing={Boolean(editAsked || editRequested)}
                showAgents={agentEntry ? () => chooseDashboardTab(agentEntry.id) : undefined}
                onStatistics={() => chooseDashboardTab("statistics")}
                onOpenReport={slug => openProjectWiki(slug, "reports")}
                projectId={scope.projectId} detail={projectDetail} detailWitness={detailWitness} sessions={projectSessions} statusDigest={statusDigest}
                actions={scopedActions} actionsUnavailable={boardUnavailable || loadedActionSource !== actionItemsSource}
                decisions={openDecisions} integrations={projectIntegrations}
                discussionThreads={commentsUnavailable ? null : discussions.threads}
                onOpenSession={openSession} onOpenPlan={slug => openProjectWiki(slug)}
                onOpenDecision={openProjectDecision} onOpenThread={() => chooseDashboardTab("threads")}
                onBrowseFolder={browseFolder}
                onDetachFolder={(resourceId) => void detachFolder(resourceId)}
                onLinkFolder={linkFolder}
                onOpenTicket={openProjectTicket}
                threads={allThreads}
                onThread={thread => thread.ticket ? openProjectTicket(thread.ticket.id, thread.ticket.threadId)
                  : thread.decision ? openProjectDecision(thread.decision) : chooseDashboardTab("threads")}
                onPage={openDecisionOrigin}
                onSection={section => {
                  chooseDashboardTab("nerve-center");
                  setNerveState({ visit: projectGeneration, target: { section }, page: null });
                }}
                renderHeader={renderProjectHero}
              />
            ) : effectiveDashboardTab === "overview" ? (<>
              {renderProjectHero()}
              <ProjectOverview
                key={scope.projectId}
                projectId={scope.projectId}
                onStatistics={() => chooseDashboardTab("statistics")}
                projectName={selectedProject?.name}
                detail={projectDetail}
                detailWitness={detailWitness}
                statusDigest={statusDigest}
                sessions={projectSessions}
                actions={scopedActions}
                actionsUnavailable={actionsUnavailable}
                session={contract.capabilities.session}
                decisions={openDecisions}
                discussionThreads={commentsUnavailable ? null : discussions.threads}
                integrations={projectIntegrations}
                visit={projectGeneration}
                currentVisit={currentProjectGeneration}
                refreshProjectDetail={refreshVisitDetail}
                selectedActionId={selectedActionId}
                selectedThreadId={selectedThreadId}
                onSelectAction={setSelectedActionId}
                onSelectThread={setSelectedThreadId}
                onNavigate={(target) => navigation.to(projectIntegrationViewRef(target))}
                onOpenActionBoardTab={openProjectTicket}
                onOpenSession={openSession}
                onOpenPlan={(slug) => openProjectWiki(slug)}
                onOpenDecision={openProjectDecision}
                onOpenThread={() => chooseDashboardTab("threads")}
                onBrowseFolder={browseFolder}
                onDetachFolder={(resourceId) => void detachFolder(resourceId)}
                onLinkFolder={linkFolder}
                editing={overviewEditing}
              />
            </>) : effectiveDashboardTab === "action-board" ? (
              <ProjectActionBoardTab
                key={boardTarget?.landing ?? scope.projectId}
                integrations={projectIntegrations}
                openItemId={boardTarget?.taskId ?? null}
                commentThreadId={boardTarget?.threadId}
                projectId={scope.projectId}
                projectName={selectedProject?.name ?? "Project"}
                projectIcon={selectedProject?.icon}
                projectColor={selectedProject?.color}
              />
            ) : effectiveDashboardTab === "threads" ? (
              <ProjectCommentThreads
                projectName={selectedProject?.name}
                onOpenDecision={openProjectDecision}
                initialSearch={filterAuthor?.visit === projectGeneration ? filterAuthor.name : ""}
                onLaunch={agentEntry && currentDetail ? text => launch("launch", text) : undefined}
                onTasks={actionItemsSource ? () => chooseDashboardTab("action-board") : undefined}
                key={scope.projectId}
                projectId={scope.projectId}
                rows={commentRows}
                unavailable={commentsUnavailable}
                onRetry={discussions.unavailable ? discussions.retry : undefined}
                decisions={decisionThreads}
                surfaces={surfaces}
                onOpenPage={openDecisionOrigin}
                onOpen={openProjectTicket}
              />
            ) : effectiveDashboardTab === "needs-you" ? (
              <ProjectNeedsTab key={scope.projectId} projectId={scope.projectId} detail={projectDetail}
                detailWitness={detailWitness} actions={scopedActions}
                actionsUnavailable={boardUnavailable || loadedActionSource !== actionItemsSource}
                decisions={openDecisions}
                discussionThreads={commentsUnavailable || loadedActionSource !== actionItemsSource ? null : discussions.threads} />
            ) : effectiveDashboardTab === "reports" ? (
              <ProjectReports projectId={scope.projectId} open={slug => openProjectWiki(slug, "reports")} all />
            ) : effectiveDashboardTab === "coding-files" ? (
              <ProjectCodingFiles key={scope.projectId} detail={projectDetail}
                tickets={boardUnavailable || loadedActionSource !== actionItemsSource ? null : scopedActions}
                openTicket={openProjectTicket}>
              <ProjectReposPanel key={scope.projectId}
                workspaces={projectDetail?.resources.filter(isWorkspaceResource) ?? null}
                onBrowse={browseFolder} onDetach={resourceId => void detachFolder(resourceId)}
                onLinkPath={linkFolder} showEmptyLinkLabel />
              </ProjectCodingFiles>
            ) : effectiveDashboardTab === "roles" ? (
              projectDetail?.project.id === scope.projectId ?
              <ProjectSettings defaultCover={defaultCoverOf(scope.projectId)}
                onThemes={showThemes} key={scope.projectId} detail={projectDetail} entries={integrationTabs}
                onBrowseFolder={browseFolder}
                onDetachFolder={resourceId => void detachFolder(resourceId)}
                onLinkFolder={linkFolder}
                onOpenFolder={workspace => {
                  if (workspace.path) void openProjectWorkspaceFolder(workspace.path);
                  else chooseDashboardTab("coding-files");
                }}
                folders={<ProjectReposPanel key={scope.projectId}
                  workspaces={(projectDetail.resources ?? []).filter(isWorkspaceResource)}
                  onBrowse={browseFolder} onDetach={resourceId => void detachFolder(resourceId)}
                  onLinkPath={linkFolder} showEmptyLinkLabel />}
                board={Boolean(actionItemsSource)} go={chooseDashboardTab}
                tickets={boardUnavailable || loadedActionSource !== actionItemsSource ? null : scopedActions}
                openTicket={id => openProjectTicket(id)}
                onSaved={project => {
                  syncRuntimeAppearancePersistence(runtime);
                  seedProjectAppearance(projectsSource, project.id, project.metadata?.appearance ?? null);
                  setDetailState(current => current.detail?.project.id === project.id
                    ? { ...current, detail: { ...current.detail, project } } : current);
                }} /> : <PageComing label="Loading project settings…" />
            ) : effectiveDashboardTab === "decisions" ? (
              <div className="lens-projects-project-decisions" ref={decisionsPanelRef}>
                <ProjectNeedsYouPanel
                  key={scope.projectId}
                  tickets={boardUnavailable || loadedActionSource !== actionItemsSource ? [] : scopedActions}
                  decisions={openDecisions}
                  projectId={scope.projectId}
                  detail={projectDetail}
                  detailWitness={detailWitness}
                  discuss={renderDecisionDiscuss}
                  useNoteSender={useDecisionCardSender}
                  readDecisionBacklinks={readProjectDecisionBacklinks}
                  onOpenPage={openDecisionOrigin}
                />
              </div>
            ) : effectiveDashboardTab === "jobs" && !jobsEntry ? (
              <p role="status">Enable Nexus to see scheduled jobs for this project.</p>
            ) : panelEntry ? (
              <ProjectIntegrationTabView agentLaunch={activeIntegrationTab === agentEntry ? agentLaunch : undefined}
                key={`${scope.projectId}:${effectiveDashboardTab}`}
                entry={panelEntry}
                projectId={scope.projectId}
                projectName={projectDetail?.project.id === scope.projectId ? projectDetail.project.name : undefined}
                runtimeLinks={projectDetail?.project.id === scope.projectId ? projectDetail.runtime_links : []}
                selectedId={selectedThreadId}
                onSelect={setSelectedThreadId}
                onNavigate={(target) => navigation.to(projectIntegrationViewRef(target))}
                visit={projectGeneration}
                currentVisit={currentProjectGeneration}
                refreshProjectDetail={refreshVisitDetail}
              />
            ) : (
              <ProjectNerveCenterTab
                layout={theme.nerve.layout}
                projectIcon={ProjectMark}
                key={scope.projectId}
                projectId={scope.projectId}
                projectName={selectedProject?.name}
                nerveRoot={nerveRoot}
                trackers={statusDigest ? projectTrackers(statusDigest) : null}
                target={nerveState.target}
                page={nerveState.page}
                onTarget={(target) => updateNerveState({ target })}
                onPage={(page) => {
                  restoredNervePageRef.current = null;
                  if (!page) {
                    setDocumentReaderState({ visit: projectGeneration, reader: null });
                  }
                  updateNerveState({ page });
                }}
                onRedirectedDocument={(next) => {
                  if (
                    restoredNervePageRef.current &&
                    restoredNervePageRef.current.projectId === next.projectId
                  ) {
                    restoredNervePageRef.current = {
                      projectId: next.projectId,
                      kind: next.kind,
                      slug: next.slug,
                    };
                  }
                  setDocumentReaderState((previous) => {
                    if (
                      previous?.visit !== projectGeneration ||
                      !previous.reader ||
                      previous.reader.projectId !== next.projectId
                    ) {
                      return previous;
                    }
                    return {
                      visit: projectGeneration,
                      reader: {
                        ...previous.reader,
                        kind: next.kind,
                        slug: next.slug,
                      },
                    };
                  });
                  updateNerveState({
                    page: { kind: next.kind, slug: next.slug, ...(next.title ? { title: next.title } : {}) },
                  });
                }}
                initialReaderLocation={
                  nerveState.page
                    ? readPersistedDocumentReader(activeDocumentReader, {
                        projectId: scope.projectId,
                        kind: nerveState.page.kind,
                        slug: nerveState.page.slug,
                      })
                    : null
                }
                onReaderLocationChange={(location) => {
                  if (!nerveState.page) return;
                  setDocumentReaderState({
                    visit: projectGeneration,
                    reader: {
                      projectId: scope.projectId,
                      kind: nerveState.page.kind,
                      slug: nerveState.page.slug,
                      sectioned: location.sectioned,
                      chapterId: location.chapterId,
                    },
                  });
                }}
                onDocLoaded={(loaded) => {
                  const restored = restoredNervePageRef.current;
                  if (
                    restored &&
                    restored.projectId === loaded.projectId &&
                    restored.kind === loaded.kind &&
                    restored.slug === loaded.slug
                  ) {
                    restoredNervePageRef.current = null;
                  }
                }}
                onMissingDocument={(missing) => {
                  const restored = restoredNervePageRef.current;
                  if (
                    restored &&
                    restored.projectId === missing.projectId &&
                    restored.kind === missing.kind &&
                    restored.slug === missing.slug
                  ) {
                    restoredNervePageRef.current = null;
                    setDocumentReaderState({ visit: projectGeneration, reader: null });
                    updateNerveState({ page: null });
                  }
                }}
                onOpenDocumentTab={(page) => {
                  if (!contract.capabilities.layout.available) return;
                  contract.capabilities.layout.openSurface(
                    projectDocumentOpenInput({ projectId: scope.projectId, ...page }),
                  );
                }}
                onOpenFolder={() => {
                  openProjectWorkspaceFolder(scope.projectId).catch((err) =>
                    setError(errorMessage(err, "Could not open the nerve center folder.")),
                  );
                }}
              />
            )}
          </div>
          </UnderPhoneHead.Provider></ThemeScope>
        ) : null}

      </div>
    </div>
  );
}

const subscribeBadgeNever = () => () => undefined;
const readBadgeNull = () => null;

function useProjectIntegrationTabCount(
  entry: ProjectIntegrationTabEntry | undefined,
  projectId: string,
): number | null {
  const badge = entry?.owned.integration.projectTabBadge;
  const subscribe = useCallback(
    (listener: () => void) => (badge ? badge.subscribe(projectId, listener) : subscribeBadgeNever()),
    [badge, projectId],
  );
  const read = useCallback(
    () => (badge ? badge.getCount(projectId) : readBadgeNull()),
    [badge, projectId],
  );
  return useSyncExternalStore(subscribe, read, read);
}

function ProjectDashboardTabButton({
  item,
  index,
  primary,
  ordered,
  active,
  themesOpen,
  deco,
  projectId,
  onChange,
}: {
  item: {
    id: ActiveProjectDashboardTab;
    label: string;
    count?: ReturnType<typeof decisionsTabCount>;
    title?: string;
    entry?: ProjectIntegrationTabEntry;
  };
  index: number;
  primary: readonly string[];
  ordered: readonly { id: ActiveProjectDashboardTab }[];
  active: ActiveProjectDashboardTab;
  themesOpen: boolean;
  deco: boolean;
  projectId: string;
  onChange(tab: ActiveProjectDashboardTab): void;
}) {
  const integrationCount = useProjectIntegrationTabCount(item.entry, projectId);
  const effectiveCount =
    item.count ??
    (integrationCount !== null && integrationCount > 0
      ? {
          text: String(integrationCount),
          name: `${item.label}, ${integrationCount}`,
        }
      : undefined);
  const Icon = item.id === "overview" ? LayoutDashboard : item.id === "nerve-center" ? BookOpen
    : item.id === "threads" ? MessagesSquare : item.id === "action-board" ? ClipboardList : item.id === "jobs" ? Clock3
    : item.id.startsWith("integration:") ? Puzzle : null;
  return (
    <button
      aria-controls="project-dashboard-panel"
      data-secondary={!Icon || undefined}
      data-highlight={active === item.id && !themesOpen || undefined}
      aria-selected={active === item.id}
      data-project-dashboard-tab={item.id}
      id={`project-dashboard-tab-${item.id}`}
      onClick={() => onChange(item.id)}
      onKeyDown={(event) => {
        let nextIndex: number;
        if (event.key === "ArrowRight") nextIndex = (index + 1) % primary.length;
        else if (event.key === "ArrowLeft") nextIndex = (index + primary.length - 1) % primary.length;
        else if (event.key === "Home") nextIndex = 0;
        else if (event.key === "End") nextIndex = primary.length - 1;
        else return;
        event.preventDefault();
        const next = ordered[nextIndex]!.id;
        onChange(next);
        event.currentTarget.parentElement
          ?.querySelector<HTMLButtonElement>(`[data-project-dashboard-tab="${next}"]`)
          ?.focus();
      }}
      role="tab"
      tabIndex={(!primary.includes(active) ? item.id === "overview" : active === item.id) ? 0 : -1}
      type="button"
      aria-label={effectiveCount?.name ?? item.label}
      title={item.title ?? item.label}
    >
      {Icon && <Icon size={16} aria-hidden="true" />}
      <span>{item.id === "overview" ? (deco ? "Overview" : "Control Center") : item.label}</span>
      {effectiveCount?.text != null ? (
        <StatusBadge aria-hidden="true" className="lens-projects-tab-count">
          {effectiveCount.text}
        </StatusBadge>
      ) : null}
    </button>
  );
}

function ProjectDashboardTabs({
  projectId,
  active,
  decisions,
  integrationTabs,
  openCommentCount,
  themesOpen,
  deco,
  onChange,
}: {
  projectId: string;
  active: ActiveProjectDashboardTab;
  decisions: ProjectOpenDecisions;
  integrationTabs: readonly ProjectIntegrationTabEntry[];
  openCommentCount: number | null;
  themesOpen: boolean;
  deco: boolean;
  onChange(tab: ActiveProjectDashboardTab): void;
}) {
  const strip = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const row = strip.current;
    const tab = row?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!row || !tab) return;
    // Keep the selected label visible on narrow panes without moving the page.
    const reveal = () => {
      const bounds = row.getBoundingClientRect();
      const label = tab.getBoundingClientRect();
      if (label.left < bounds.left) row.scrollLeft += label.left - bounds.left;
      else if (label.right > bounds.right) row.scrollLeft += label.right - bounds.right;
    };
    reveal();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(reveal);
    observer.observe(row);
    return () => observer.disconnect();
  }, [active]);
  const counts: Partial<Record<ProjectDashboardTab, ReturnType<typeof decisionsTabCount>>> = {
    decisions: decisionsTabCount(decisions.view),
    threads: {
      text: String(openCommentCount ?? "?"),
      name: openCommentCount === null ? "Comment threads, open count unknown" : `Comment threads, ${openCommentCount} open`,
    },
  };
  const items: Array<{
    id: ActiveProjectDashboardTab;
    label: string;
    count?: ReturnType<typeof decisionsTabCount>;
    title?: string;
    entry?: ProjectIntegrationTabEntry;
  }> = projectDashboardStrip(integrationTabs).map((item) =>
    item.kind === "builtin"
      ? {
          id: item.id,
          label: item.label,
          count: counts[item.id],
          title: item.id === "threads" ? "Project comment threads" : undefined,
        }
      : { id: item.id, label: item.label, entry: item.entry },
  );
  const primary = ["overview", "nerve-center", "action-board", "jobs", "threads"];
  const ordered = [...primary.flatMap(id => items.filter(item => item.id === id)),
    ...items.filter(item => !primary.includes(item.id))];
  return (
    <div ref={strip} className="lens-projects-tabs" role="tablist" aria-label={CONTROL_CENTER_TITLE}>
      {ordered.map((item, index) => (
        <ProjectDashboardTabButton
          key={item.id}
          item={item}
          index={index}
          primary={primary}
          ordered={ordered}
          active={active}
          themesOpen={themesOpen}
          deco={deco}
          projectId={projectId}
          onChange={onChange}
        />
      ))}
    </div>
  );
}

const READY_TAB_ACTIVATION: ProjectIntegrationActivationSnapshot = { status: "ready" };
const subscribeTabNever = () => () => undefined;
const readTabReady = () => READY_TAB_ACTIVATION;

/**
 * Generic host for a manifest-declared integration tab (C35 "Project tab").
 * Renders the integration's existing `Render` in `mode="expanded"` inside an
 * error boundary, with activation gating and existing `open` admission.
 */
function ProjectIntegrationTabView({
  agentLaunch,
  entry,
  projectId,
  projectName,
  runtimeLinks,
  selectedId,
  onSelect,
  onNavigate,
  visit,
  currentVisit,
  refreshProjectDetail,
}: {
  agentLaunch?: ProjectIntegrationRenderProps["agentLaunch"];
  entry: ProjectIntegrationTabEntry;
  projectId: string;
  projectName?: string;
  runtimeLinks: ProjectDetail["runtime_links"];
  selectedId: string | null;
  onSelect(id: string): void;
  onNavigate(target: ProjectIntegrationOpenTarget): void;
  visit: ProjectVisit;
  currentVisit: MutableRefObject<ProjectVisit | null>;
  refreshProjectDetail: (projectId: string) => Promise<unknown>;
}) {
  const { owned, label } = entry;
  const activation = owned.integration.activation;
  const snapshot = useSyncExternalStore(
    activation?.subscribe ?? subscribeTabNever,
    activation?.getSnapshot ?? readTabReady,
    activation?.getSnapshot ?? readTabReady,
  );
  useEffect(() => {
    if (snapshot.status === "idle") activation?.activate();
  }, [activation, snapshot.status]);

  const projectLinks = useMemo(
    () => runtimeLinks.filter((link) => link.project_id === projectId),
    [projectId, runtimeLinks],
  );
  const writer = useProjectRuntimeLinkActions({
    owned,
    projectId,
    visit,
    currentVisit,
    refreshDetail: refreshProjectDetail,
  });

  if (snapshot.status === "error") {
    return (
      <div className="lens-project-integration-reduced lens-projects-board-tab-note" role="alert">
        <span>{snapshot.message || `${label} failed to load.`}</span>
        {activation ? (
          <Button size="sm" variant="ghost" onClick={() => activation.retry()}>
            Retry
          </Button>
        ) : null}
      </div>
    );
  }
  if (snapshot.status !== "ready") {
    return (
      <div className="lens-project-integration-reduced lens-projects-board-tab-note" role="status" data-lens-opening-pending="">
        <span>Starting {label}…</span>
      </div>
    );
  }

  const handleSelect = (id: string) => {
    onSelect(id);
    if (!id || !projectLinks.some((link) => link.id === id)) return;
    const result = owned.integration.open({
      projectId,
      selectedId: id,
      runtimeLinks: projectLinks,
    });
    if (result && !("status" in result)) onNavigate(result);
  };

  const view = (
    <owned.integration.Render
      {...(agentLaunch && owned.integration.projectManagerDeclaration ? { agentLaunch } : {})}
      mode="expanded"
      projectId={projectId}
      {...(projectName ? { projectName } : {})}
      runtimeLinks={projectLinks}
      selectedId={selectedId}
      onSelect={handleSelect}
      {...(writer && owned.integration.runtimeLinkWrite ? { runtimeLinkActions: writer } : {})}
    />
  );

  const provider = owned.integration.projectManagerDeclaration
    ? {
        status: "ready" as const,
        pluginId: owned.extension.id,
        version: String(owned.integration.version),
        contract: owned.integration,
      }
    : null;

  return (
    <div className="lens-projects-integration-tab">
      <RegionErrorBoundary label={label} resetKey={projectId}>
        {provider ? (
          <ProjectManagerControl projectId={projectId} links={projectLinks} provider={provider}>
            {view}
          </ProjectManagerControl>
        ) : (
          view
        )}
      </RegionErrorBoundary>
    </div>
  );
}

/**
 * The project page's Action Board tab: the official Action Board
 * contribution's host-only ProjectView (C35 "Project view"), under the same
 * readiness and failure isolation as its Overview panel.
 */
function ProjectActionBoardTab({
  integrations,
  openItemId,
  commentThreadId,
  projectId,
  projectName,
  projectIcon,
  projectColor,
}: {
  integrations: readonly OwnedProjectIntegration[];
  openItemId: string | null;
  commentThreadId?: string;
  projectId: string;
  projectName: string;
  projectIcon?: string | null;
  projectColor?: string | null;
}) {
  const state = useProjectDependency(integrations, "action-board");
  const View = state.status === "ready" ? state.contract.ProjectView : undefined;
  if (!View) {
    return (
      <div className="lens-project-integration-reduced lens-projects-board-tab-note" role="status"
        data-lens-opening-pending={state.status === "activating" ? "" : undefined}>
        <span>The Action Board is not available in this window. Install or enable Action Board to see project tasks.</span>
      </div>
    );
  }
  return (
    <div className="lens-projects-board-tab">
      <RegionErrorBoundary label="Action Board" resetKey={projectId}>
        <View projectId={projectId} projectName={projectName} projectIcon={projectIcon} projectColor={projectColor} openItemId={openItemId} openThreadId={commentThreadId} />
      </RegionErrorBoundary>
    </div>
  );
}

type ProjectVisit = Readonly<{ projectId: string }>;

/**
 * Publishes the shown project visit at COMMIT time, ahead of every other
 * commit-phase callback in this surface's subtree. Runtime link writers and
 * detail reads compare against this ref when they are called.
 *
 * Why an insertion effect in the first child (React 18 commit order):
 * - Mutation phase, updates: a fiber's own insertion effects and layout
 *   cleanups run after its children's, so an effect in the surface itself
 *   would be too late. Siblings are processed in order, so the insertion
 *   effect of this FIRST child runs before any layout cleanup in the later
 *   siblings' subtrees, which hold every integration Render.
 * - Mutation phase, unmount: deletion runs destroy functions parent-first in
 *   tree order, so this child's insertion cleanup runs before the cleanups of
 *   the integration subtree that follows it.
 * - Layout phase: every layout setup runs after the whole mutation phase.
 * - A render that never commits runs no effects, so it retires nothing.
 * Nothing that is not a stable, unconditional child may be placed before it.
 */
function ProjectVisitFence({
  visit,
  current,
}: {
  visit: ProjectVisit;
  current: MutableRefObject<ProjectVisit | null>;
}) {
  useInsertionEffect(() => {
    current.current = visit;
    return () => {
      if (current.current === visit) current.current = null;
    };
  }, [current, visit]);
  return null;
}

/**
 * One reader for every project detail read of the surface (hydration,
 * runtime link readbacks, folder and session refreshes). Reads are numbered
 * when they START; a result is applied only if it is newer than the last
 * applied read and its visit is still the one shown. An older hydration can
 * therefore never replace a newer committed readback, and a read for an
 * earlier visit (including project 1 -> 2 -> 1) applies nothing.
 */
function useSequencedProjectDetail(
  currentVisit: MutableRefObject<ProjectVisit | null>,
  reads: MutableRefObject<{ started: number; applied: number }>,
  setDetailState: (next: {
    visit: ProjectVisit | null;
    detail: ProjectDetail | null;
    sequence: number;
    current: boolean;
  } | ((prev: {
    visit: ProjectVisit | null;
    detail: ProjectDetail | null;
    sequence: number;
    current: boolean;
  }) => {
    visit: ProjectVisit | null;
    detail: ProjectDetail | null;
    sequence: number;
    current: boolean;
  })) => void,
  runtime: LensRuntimeContract,
): (projectId: string, expectedVisit?: ProjectVisit | null) => Promise<ProjectDetail | null> {
  return useCallback(
    async (projectId: string, expectedVisit?: ProjectVisit | null) => {
      const visit = expectedVisit === undefined ? currentVisit.current : expectedVisit;
      if (!visit || currentVisit.current !== visit || visit.projectId !== projectId) return null;
      const sequence = ++reads.current.started;
      setDetailState((prev) => (prev.current ? { ...prev, current: false } : prev));
      const rawDetail = await getProject(projectId);
      const detail = normalizeProjectDetail(rawDetail);
      if (detail?.project?.id === projectId) {
        syncRuntimeAppearancePersistence(runtime);
        seedProjectDetailCache?.(runtime.projects, detail);
        seedProjectAppearance(runtime.projects, projectId, detail.project.metadata?.appearance ?? null);
      } else if (detail === null) {
        evictProjectDetailCache?.(runtime.projects, projectId);
      }
      const current =
        visit !== null &&
        currentVisit.current === visit &&
        visit.projectId === projectId &&
        (detail === null || detail?.project?.id === projectId);
      if (!current || sequence <= reads.current.applied) return null;
      reads.current.applied = sequence;
      setDetailState({
        visit,
        detail,
        sequence,
        current: sequence === reads.current.started,
      });
      return detail;
    },
    [currentVisit, reads, runtime, setDetailState],
  );
}

function normalizeProjectDetail(detail: ProjectDetail | null): ProjectDetail | null {
  if (!detail) return null;
  if (
    Array.isArray(detail.resources) &&
    Array.isArray(detail.resource_relations) &&
    Array.isArray(detail.runtime_links) &&
    Array.isArray(detail.work_links) &&
    Array.isArray(detail.sessions)
  ) {
    return detail;
  }
  return {
    ...detail,
    resources: Array.isArray(detail.resources) ? detail.resources : [],
    resource_relations: Array.isArray(detail.resource_relations) ? detail.resource_relations : [],
    runtime_links: Array.isArray(detail.runtime_links) ? detail.runtime_links : [],
    work_links: Array.isArray(detail.work_links) ? detail.work_links : [],
    sessions: Array.isArray(detail.sessions) ? detail.sessions : [],
  };
}

// The layout IPC hands back <nerve-center>/ui/dashboard.json; the strip wants
// the nerve-center root itself.
function nerveCenterRoot(layoutPath: string): string {
  return layoutPath.replace(/[\\/]ui[\\/]dashboard\.json$/, "");
}

/** The host's words without the transport prefixes Electron and the bridge add. */
function hostRefusalText(error: unknown): string {
  return humanErrorMessage(error, "Something went wrong. Please try again.");
}

type ProjectShortcut = {
  label: string;
  Icon: typeof BookOpen;
  open(): void;
  disabled?: boolean;
  title?: string;
};

/** Documents and Coding mode: beside the hero's title, or in a project menu. */
function projectShortcuts({ codingModeAvailable, onOpenCodingMode, onOpenProjectWiki }: {
  codingModeAvailable: boolean;
  onOpenCodingMode(): void;
  onOpenProjectWiki(): void;
}): ProjectShortcut[] {
  return [
    { label: DOCUMENTS_TITLE, Icon: BookOpen, open: onOpenProjectWiki },
    {
      label: "Coding mode", Icon: Code2, open: onOpenCodingMode,
      disabled: !codingModeAvailable,
      title: codingModeAvailable
        ? "Open Coding Mode for this project"
        : "Link a folder before opening Coding Mode",
    },
  ];
}

/**
 * The project's actions at the tab row's end on every tab but Overview, where
 * the hero's own menu holds them (gate 2, fix 1): New session, Documents and
 * Coding mode, then the administration the hero's menu has.
 */
function ProjectActionsMenu({ className, pages, shortcuts, onNewSession, onHome, onEdit, onOpenConcierge }: {
  className?: string;
  /** Pages of the project that have no tab of their own. */
  pages: readonly { label: string; open(): void }[];
  shortcuts: readonly ProjectShortcut[];
  onNewSession(): void;
  onHome(): void;
  onEdit?: () => void;
  onOpenConcierge(): void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="icon-sm" variant="ghost" className={className} aria-label="More project actions" title="More project actions">
          <MoreHorizontal aria-hidden="true" className="lens-projects-button-icon" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {egregoreChatEnabled && <DropdownMenuItem onSelect={onNewSession}>New session</DropdownMenuItem>}
        {shortcuts.map(({ label, open, disabled, title }) => (
          <DropdownMenuItem key={label} onSelect={open} disabled={disabled} title={title}>
            {label}
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        {pages.map(({ label, open }) => <DropdownMenuItem key={label} onSelect={open}>{label}</DropdownMenuItem>)}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={onHome}>{PROJECTS_CENTER_TITLE}</DropdownMenuItem>
        {onEdit && <DropdownMenuItem onSelect={onEdit}>Edit</DropdownMenuItem>}
        {egregoreChatEnabled && <DropdownMenuItem onSelect={onOpenConcierge}>Concierge</DropdownMenuItem>}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ProjectHero({
  settings,
  glance,
  onOpenActionBoard,
  autoEdit,
  detail,
  fallbackName,
  codingModeAvailable,
  onEditConsumed,
  onHome,
  onNewSession,
  onOpenCodingMode,
  onOpenConcierge,
  onOpenProjectWiki,
  onProjectUpdated,
}: {
  settings: boolean;
  glance?: GlanceHeaderContent;
  onOpenActionBoard(): void;
  autoEdit: boolean;
  detail: ProjectDetail | null;
  fallbackName: string;
  codingModeAvailable: boolean;
  onEditConsumed: () => void;
  onHome: () => void;
  onNewSession: () => void;
  onOpenCodingMode: () => void;
  onOpenConcierge: () => void;
  onOpenProjectWiki: () => void;
  onProjectUpdated: (project: ProjectDetail["project"]) => void;
}) {
  const project = detail?.project;
  const Mark = glance && project?.icon ? projectIconForValue(project.icon) : null;
  const [editing, setEditing] = useState(false);
  const [purpose, setPurpose] = useState("");
  const [instructions, setInstructions] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const secondaryRef = useRef<HTMLDivElement>(null);
  const [compact, setCompact] = useState(false);
  // The menu is portaled outside the header's query container. Read the
  // shortcut group's actual display so the CSS owns the one breakpoint.
  const syncShortcutVisibility = useCallback(() => {
    if (secondaryRef.current) {
      setCompact(getComputedStyle(secondaryRef.current).display === "none");
    }
  }, []);
  useEffect(() => {
    if (!secondaryRef.current || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(syncShortcutVisibility);
    observer.observe(secondaryRef.current);
    return () => observer.disconnect();
  }, [syncShortcutVisibility]);
  const shortcuts = projectShortcuts({ codingModeAvailable, onOpenCodingMode, onOpenProjectWiki });

  const beginEdit = () => {
    setPurpose(project?.purpose ?? "");
    setInstructions(project?.instructions ?? "");
    setSaveError("");
    setEditing(true);
  };

  useEffect(() => {
    if (!autoEdit || !project) return;
    setPurpose(project.purpose ?? "");
    setInstructions(project.instructions ?? "");
    setSaveError("");
    setEditing(true);
    onEditConsumed();
  }, [autoEdit, onEditConsumed, project]);
  const save = () => {
    if (!project) return;
    setSaving(true);
    setSaveError("");
    updateProject(project.id, { purpose, instructions })
      .then((updated) => {
        setSaving(false);
        setEditing(false);
        onProjectUpdated(updated);
      })
      .catch((err) => {
        setSaving(false);
        setSaveError(errorMessage(err, "Could not save project."));
      });
  };

  if (glance && !editing) return null;
  const title = <h1 className="lens-projects-title" title={project?.purpose || project?.description || undefined}>
    {project?.name ?? fallbackName}
  </h1>;
  return (
    <section className="lens-projects-hero" data-project="true" data-glance={glance ? true : undefined}>
      <span
        className="lens-projects-hero-dot"
        style={{ color: project?.color || "var(--lens-accent)" }}
      >
        {Mark ? <Mark size={25} aria-hidden="true" /> : (project?.name ?? fallbackName).slice(0, 2).toLocaleUpperCase()}
        {glance?.working && <i className="lens-glance-working-dot" />}
      </span>
      {settings ? <h2 className="lens-projects-title">{project?.name ?? fallbackName}</h2> : glance ? (
        // hero: a kicker, the project's name, then its purpose in full.
        <div className="lens-glance-heading">
          <div className="lens-glance-kicker">Project Control Center</div>
          {title}
          {project?.purpose ? <p className="lens-glance-purpose">{project.purpose}</p> : null}
        </div>
      ) : title}
      <div className="lens-projects-hero-actions">
        {glance && <>
          {glance.manager}
          <Button size="sm" variant="quiet" className="lens-glance-board" onClick={onOpenActionBoard}>
            <ArrowUpRight size={14} aria-hidden="true" />Action Board
          </Button>
        </>}
        {settings && project && !editing && <Button size="sm" variant="outline" onClick={beginEdit}>Edit project</Button>}
        {!glance && !settings && <div className="lens-projects-hero-secondary" ref={secondaryRef}>
          {shortcuts.map(({ label, Icon, open, disabled, title }) => (
            <Button key={label} size="sm" variant="ghost" disabled={disabled} title={title} onClick={open}>
              <Icon aria-hidden="true" className="lens-projects-button-icon" />
              {label}
            </Button>
          ))}
        </div>}
        {egregoreChatEnabled && !glance && !settings && <Button size="sm" variant="quiet" onClick={onNewSession}>
          <MessageSquarePlus aria-hidden="true" className="lens-projects-button-icon" />
          New session
        </Button>}
        {!settings && <DropdownMenu onOpenChange={(open) => { if (open) syncShortcutVisibility(); }}>
          <DropdownMenuTrigger asChild>
            <Button size="icon-sm" variant="ghost" aria-label="More project actions" title="More project actions">
              <MoreHorizontal aria-hidden="true" className="lens-projects-button-icon" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {egregoreChatEnabled && glance && <DropdownMenuItem onSelect={onNewSession}>New session</DropdownMenuItem>}
            {(compact || glance) && (
              <>
                {shortcuts.map(({ label, open, disabled, title }) => (
                  <DropdownMenuItem key={label} onSelect={open} disabled={disabled} title={title}>
                    {label}
                  </DropdownMenuItem>
                ))}
                <DropdownMenuSeparator />
              </>
            )}
            <DropdownMenuItem onSelect={onHome}>{PROJECTS_CENTER_TITLE}</DropdownMenuItem>
            {project && !editing && <DropdownMenuItem onSelect={beginEdit}>Edit</DropdownMenuItem>}
            {egregoreChatEnabled && <DropdownMenuItem onSelect={onOpenConcierge}>Concierge</DropdownMenuItem>}
          </DropdownMenuContent>
        </DropdownMenu>}
      </div>
      {editing ? (
        <div className="lens-projects-hero-edit">
          <label>
            <span>Purpose</span>
            <Textarea
              value={purpose}
              placeholder="What this project is for..."
              onChange={(event) => setPurpose(event.target.value)}
            />
          </label>
          <label>
            <span>Instructions</span>
            <Textarea
              value={instructions}
              placeholder="Standing instructions for agents on this project..."
              onChange={(event) => setInstructions(event.target.value)}
            />
          </label>
          {saveError ? (
            <div className="lens-projects-hero-edit-error">{saveError}</div>
          ) : null}
          <div className="lens-projects-hero-edit-actions">
            <Button size="sm" disabled={saving} onClick={save}>
              {saving ? "Saving" : "Save"}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={saving}
              onClick={() => setEditing(false)}
            >
              Cancel
            </Button>
          </div>
        </div>
      ) : null}
    </section>
  );
}

function errorMessage(error: unknown, fallback: string) {
  return humanErrorMessage(error, fallback);
}
