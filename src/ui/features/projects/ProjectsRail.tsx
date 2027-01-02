import {
  useWorkspaceAgentsCount,
  useWorkspaceJobsCount,
} from "@/plugin/workspaceSectionDoor";
import { WorkspaceRail } from "./rail/WorkspaceRail";
import type { FoldedPlace } from "./rail/FoldedRail";
import { LeftRailHost } from "@/ui/features/left-rail/LeftRailHost";
import { useWholeScreenSurface } from "@/ui/workbench/wholeScreen";
import {
  type ProjectRailSlotContribution,
  paneFromLayoutSurface,
  resolveExtensionRailSlot,
} from "./projectRailSlots";
import { listExtensionRailContributions } from "@/stores/extensions";
import type { WorkbenchPane } from "@/ui/workbench/protocol";
import { egregoreChatEnabled } from "@/lib/buildFeatures";
import { usePhonePreview } from "@/lib/phoneHistory";
import {
  ChatsDrawerEdge,
  PhoneFilesGrip,
} from "@/ui/workbench/layout/PhoneFilesGrip";
import {
  PROJECTS_CENTER_TITLE,
  projectsDashboardViewRef,
} from "@/ui/extensions/projects-dashboard/projectsDashboardNavigation";
import type { DashboardPlace } from "@/ui/extensions/projects-dashboard/projectsDashboardSubView";
import { useNavigationOptional } from "@/stores/workbench/navigation/NavigationProvider";
import { ProjectsNeedsBadge } from "@/ui/extensions/projects-dashboard/ProjectsNeedsBadge";
import {
  useMemo,
  useRef,
  type ReactNode,
  useEffect,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import {
  listFooterRailSections,
  listWorkspaceRailBlocks,
  listInlineRailSections,
} from "./projectRailSlots";
import {
  Button,
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
  Separator,
} from "@/ui/design/primitives";
import {
  BookOpen,
  Bot,
  ClipboardList,
  LayoutGrid,
  FilePenLine,
  FolderKanban,
  FolderOpen,
  Globe,
  MessageSquare,
  Network,
  Plus,
  Puzzle,
  Repeat2,
  Settings,
  Terminal,
} from "lucide-react";
import { PromptDialog } from "@/ui/design/patterns";
import { PhonePlace } from "@/ui/workbench/frame/phonePlaces";
import { PhoneBar, PhoneKey, PhoneMain, PhonePill } from "@/ui/design/patterns/phone";
import { usePhoneLayout } from "@/ui/design/utils/phonePeek";
import type { PhoneWorkspacePlace } from "./rail/PhoneWorkspace";
import { useLayoutPort } from "@/stores/workbench/layout";
import {
  requestNarrowRightRailHide,
  useNarrowRightRailStashed,
} from "@/stores/workbench/layout/narrowRightRail";
import { revealPhoneFiles } from "@/ui/workbench/routing/openWorkspaceFilesPane";
import { openMockupInPane } from "@/ui/workbench/routing/openMockup";
import { FILES_IN_CENTER_TITLE } from "@/ui/features/files/filesSurface";
import {
  resolveRegionExit,
  type RegionExitPorts,
} from "@/ui/workbench/contracts";
import { requestWorkbenchViewDeactivation } from "@/ui/workbench/routing";
import { getExtensionSurface } from "@/stores/extensions";
import {
  registeredExtensionIsDisabled,
  registeredExtensionsRevision,
  subscribeRegisteredExtensions,
} from "@/stores/extensions/extensionHost";
import type { SurfaceInstance } from "@/ui/workbench/protocol/tiling";
import {
  closeRailPeek,
  setRailDomain,
  setRailShellMode,
  useRailShell,
} from "@/stores/workbench/railShell";
import { ProjectsRailSections } from "./rail/ProjectsRailSections";
import { projectDashboardProjectId } from "./rail/projectRailScope";
import { useProjectsRailModel } from "./rail/useProjectsRailModel";
import {
  SessionProjectLinksProvider,
  useProjectLinkIndex,
} from "./rail/projectLinkIndex";

import { AgentsDomainPanel, ExtensionsDomainPanel } from "./RailDomainPanels";
import { PluginRailList, useOnPluginOpened } from "@/ui/features/app-pages/plugin-access/PluginPageList";
import type { PaneContributionRenderProps } from "@/ui/workbench/protocol";
import type { LayoutPort } from "@/ports";
import { useQuietLayout } from "@/lib/lensTheme";
import { ProjectsRoomFigures } from "@/ui/extensions/projects-dashboard/ProjectsRoomList";
import { ProjectsCenterList } from "./rail/ProjectHomeIndex";
import "./projects-rail.css";

type ReplaceableRegionId = Parameters<LayoutPort["replaceRegionSurface"]>[0];
type RailExitLayoutPort = Pick<
  LayoutPort,
  "state" | "closeSurface" | "openSurface" | "replaceRegionSurface"
>;

const EDITOR_RAIL_PIN_KEY = "lens.rail.editor-pinned";

function readEditorRailPin(): boolean {
  try {
    return window.localStorage.getItem(EDITOR_RAIL_PIN_KEY) === "true";
  } catch {
    return false;
  }
}

/** Returns true when the base rail nav should be visible — i.e. when neither
 *  a rail slot nor a project scope is active. */
export function shouldShowBaseRailNav(
  activeRailSlot: unknown,
  activeProjectRailScope: unknown,
): boolean {
  return !activeRailSlot && !activeProjectRailScope;
}

/** A surface presents as a primary chat (presentation contract) when either the
 * materialized instance declares it, or its extension-surface contribution does. */
function surfacePresentsAsChat(surface: SurfaceInstance): boolean {
  if (surface.presentation === "chat") return true;
  if (surface.extensionId && surface.extensionSurfaceId) {
    const match = getExtensionSurface(
      surface.extensionId,
      surface.extensionSurfaceId,
    );
    if (match?.surface.presentation === "chat") return true;
  }
  return false;
}

export function resolveRailExitAction(
  railContract: PaneContributionRenderProps["railContract"] | undefined,
  layout: RailExitLayoutPort,
): (() => void) | undefined {
  const ports: RegionExitPorts = {
    deactivateView: requestWorkbenchViewDeactivation,
    closeSurface: layout.closeSurface,
    replaceRegionSurface: (regionId, base) =>
      layout.replaceRegionSurface(regionId as ReplaceableRegionId, base),
    openSurface: layout.openSurface,
  };
  if (railContract?.exit) return resolveRegionExit(railContract.exit, ports);

  const activeMainSurfaceId = layout.state.regions.main.activeSurfaceId;
  if (!activeMainSurfaceId) return undefined;
  const activeMainSurface = layout.state.surfaces[activeMainSurfaceId];
  if (!activeMainSurface || activeMainSurface.kind === "chat") return undefined;
  if (surfacePresentsAsChat(activeMainSurface)) return undefined;
  if (activeMainSurface.closePolicy === "locked") return undefined;
  if (activeMainSurface.exit) {
    return resolveRegionExit(activeMainSurface.exit, ports);
  }
  return () => layout.closeSurface(activeMainSurface.id);
}

// merged left rail (Iteration 5, B-007..B-070):
//   - Expanded: ONE merged column (project switcher + search + collapse header,
//     primary destinations matching the spine, contextual middle bands OR default
//     Nexus Agents -> Channels -> folded Agent sessions -> Workspace doors, sticky footer
//     with generic footer plugin seat + Settings). No second spine bar beside it!
// - Collapsed: 56px folded rail with pinned Editor and 's other controls.

export function ProjectsRail({
  railContract,
}: Pick<PaneContributionRenderProps, "railContract"> = {}) {
  const deco = useQuietLayout();
  const layout = useLayoutPort();
  const shell = useRailShell();
  const phone = usePhoneLayout();
  const wholeScreenSurface = useWholeScreenSurface(
    layout.state,
    !phone && shell.narrow !== true,
  );
  const rail = useProjectsRailModel(wholeScreenSurface);
  const navigation = useNavigationOptional();
  const [editorPinned, setEditorPinned] = useState(readEditorRailPin);
  // T-33: every project's links and sources (a session in several projects).
  const linkIndex = useProjectLinkIndex(rail.projects, rail.sessions);
  const [phoneWorkspace, setPhoneWorkspace] = useState(false);
  const leftDrawer = phone && shell.peek;
  usePhonePreview(!!leftDrawer, closeRailPeek);
  useEffect(() => {
    if (!shell.peek) setPhoneWorkspace(false);
  }, [shell.peek]);
  // Subscribe to extension registry mutations so enabling/disabling a plugin
  // (e.g. lens.cli-manager or lens.nexus) updates destinations & footer live.
  const registryRevision = useSyncExternalStore(
    subscribeRegisteredExtensions,
    registeredExtensionsRevision,
    registeredExtensionsRevision,
  );
  const [manual, select] = useState("workspace");
  // The rail with a half for the person and one for the open window. The phone and the other themes keep theirs.
  const twoHalves = deco && !phone;
  const inlineRailSections = listInlineRailSections();
  const footerRailSections = listFooterRailSections();
  const workspaceBlocks = useMemo(listWorkspaceRailBlocks, [registryRevision]);
  const chatsSection = useMemo(
    () => listInlineRailSections().find((entry) => entry.extension.id === "lens.nexus") ?? null,
    [registryRevision],
  );

  // A window that has the whole screen is the one the rail speaks of, from whichever side it was made large.
  const activeMainSurfaceId = wholeScreenSurface?.id ?? layout.state.regions.main.activeSurfaceId;
  const activeMainSurface = activeMainSurfaceId
    ? layout.state.surfaces[activeMainSurfaceId]
    : null;

  const projectsConsoleActive =
    activeMainSurface?.kind === "extension" &&
    activeMainSurface.extensionId === "lens.projects" &&
    activeMainSurface.extensionSurfaceId === "projects-dashboard";
  const nexusActive =
    activeMainSurface?.kind === "extension" &&
    activeMainSurface.extensionId === "lens.nexus" &&
    activeMainSurface.extensionSurfaceId === "nexus";
  const nexusConversationActive =
    activeMainSurface?.kind === "extension" &&
    activeMainSurface.extensionId === "lens.nexus" &&
    activeMainSurface.extensionSurfaceId === "nexus-conversation";
  const actionBoardActive =
    activeMainSurface?.kind === "extension" &&
    activeMainSurface.extensionId === "lens.action-board";
  const nexusManagerActive =
    activeMainSurface?.kind === "extension" &&
    activeMainSurface.extensionId === "lens.nexus" &&
    activeMainSurface.extensionSurfaceId === "nexus" &&
    activeMainSurface.params?.view === "manager";
  const newSessionActive =
    activeMainSurface?.kind === "extension" &&
    activeMainSurface.extensionId === "lens.nexus" &&
    activeMainSurface.extensionSurfaceId === "nexus" &&
    activeMainSurface.params?.view === "new-agent";
  const pluginsActive = rail.activePaneContributionId === "extensions";
  // The plugins that have a section in this rail.
  const sections = useRef<ReadonlySet<string>>(new Set());
  useOnPluginOpened((id) => select(sections.current.has(id) ? id : "plugins"));
  // Its page brings its list, also on the way back to it.
  useEffect(() => { if (deco && pluginsActive) select("plugins"); }, [deco, pluginsActive]);
  const chatActive =
    (egregoreChatEnabled && activeMainSurface?.kind === "chat") ||
    nexusConversationActive;
  // One Files pane (files-v5a): the center shortcut is active whenever
  // that pane is the main surface, whichever sub-tab it shows.
  const editorActive = activeMainSurface?.kind === "files";
  const rightStashed = useNarrowRightRailStashed();
  const right = layout.state.regions.right;
  const phoneSurfaceId =
    layout.state.floating?.find(
      (o) => o.ref.surfaceId === layout.state.activeSurfaceId,
    )?.ref.surfaceId ??
    (!rightStashed && right?.mode === "open" && right.tree
      ? right.activeSurfaceId
      : activeMainSurfaceId);
  const phoneFilesActive =
    !!phoneSurfaceId && layout.state.surfaces[phoneSurfaceId]?.kind === "files";

  const projectsShortcut = rail.surfaces.find(
    (entry) =>
      entry.ownerId === "lens.projects" &&
      entry.surfaceId === "projects-dashboard",
  );
  const nexusShortcut = rail.surfaces.find(
    (entry) => entry.ownerId === "lens.nexus" && entry.surfaceId === "nexus",
  );
  const actionBoardShortcut = rail.surfaces.find(
    (entry) =>
      entry.ownerId === "lens.action-board" &&
      entry.surfaceId === "action-board",
  );
  const nexusAvailable =
    !registeredExtensionIsDisabled("lens.nexus") &&
    Boolean(nexusShortcut || getExtensionSurface("lens.nexus", "nexus"));
  // The left drawer of the phone shows the chats; its pill "Workspace" turns it to everything else.
  const phoneChats = nexusAvailable && !phoneWorkspace;
  const projectsAvailable = !registeredExtensionIsDisabled("lens.projects");
  const actionBoardAvailable =
    !registeredExtensionIsDisabled("lens.action-board") &&
    Boolean(
      actionBoardShortcut ||
      getExtensionSurface("lens.action-board", "action-board"),
    );

  const collapseStep = () => {
    setRailShellMode(shell.mode === "expanded" ? "spine" : "expanded");
  };

  const finishNarrowNav = () => {
    if (shell.narrow) closeRailPeek();
  };

  const openProjectsCenter = (projectId?: string | null) => {
    finishNarrowNav();
    rail.openRailSurface(
      "lens.projects",
      "projects-dashboard",
      projectId ? { projectId } : {},
      {
        chrome: "main",
        slot: "main",
        title: projectId ? "Control Center" : PROJECTS_CENTER_TITLE,
      },
    );
  };

  // C-015: a project's own Control Center place (Overview, a Nerve Center page).
  const openProjectPlace = (projectId: string, place: DashboardPlace) => {
    finishNarrowNav();
    navigation?.to(projectsDashboardViewRef(projectId, place));
  };

  const openNexusDashboard = (params?: Record<string, string>) => {
    finishNarrowNav();
    rail.openRailSurface("lens.nexus", "nexus", params ?? {}, {
      chrome: "main",
      slot: "main",
      title: "Nexus",
    });
  };

  const openNewSession = () => {
    finishNarrowNav();
    rail.openRailSurface("lens.nexus", "nexus", { view: "new-agent" }, {
      chrome: "main",
      slot: "main",
      title: "New session",
    });
  };

  const openAgentsPage = () => {
    finishNarrowNav();
    rail.openRailSurface("lens.nexus", "nexus-agents", {}, {
      chrome: "main",
      slot: "main",
      title: "Agents",
    });
  };

  const workspaceAgentsCount = useWorkspaceAgentsCount();
  const agentsPageActive =
    activeMainSurface?.kind === "extension" &&
    activeMainSurface.extensionId === "lens.nexus" &&
    (activeMainSurface.extensionSurfaceId === "nexus-agents" ||
      (activeMainSurface.extensionSurfaceId === "nexus" &&
        (!activeMainSurface.params?.view ||
          activeMainSurface.params.view === "dashboard" ||
          activeMainSurface.params.view === "agents")));

  const openJobsPage = () => {
    finishNarrowNav();
    rail.openRailSurface("lens.nexus", "nexus-jobs", {}, {
      chrome: "main",
      slot: "main",
      title: "Jobs",
    });
  };

  const workspaceJobsCount = useWorkspaceJobsCount();
  const jobsPageActive =
    activeMainSurface?.kind === "extension" &&
    activeMainSurface.extensionId === "lens.nexus" &&
    (activeMainSurface.extensionSurfaceId === "nexus-jobs" ||
      (activeMainSurface.extensionSurfaceId === "nexus" &&
        (activeMainSurface.params?.view === "loops" ||
          activeMainSurface.params?.view === "jobs")));

  const openActionBoard = () => {
    finishNarrowNav();
    rail.openRailSurface(
      "lens.action-board",
      "action-board",
      {},
      {
        chrome: "main",
        slot: "main",
        title: "Action Board",
      },
    );
  };

  const openNexusManager = () => {
    finishNarrowNav();
    rail.openRailSurface(
      "lens.nexus",
      "nexus",
      { view: "manager", section: "accounts" },
      { chrome: "main", slot: "main", title: "Nexus Manager" },
    );
  };

  const openChat = () => {
    finishNarrowNav();
    rail.focusActiveOrLatestChat();
  };

  const openEditor = () => {
    if (!navigation) return;
    finishNarrowNav();
    navigation.to({ kind: "files" });
    const current = layout.getState?.() ?? layout.state;
    const currentId = current.regions.main.activeSurfaceId;
    if (currentId && current.surfaces[currentId]?.kind === "files") {
      requestNarrowRightRailHide();
    }
  };

  const toggleEditorPin = () => {
    const next = !editorPinned;
    setEditorPinned(next);
    try {
      window.localStorage.setItem(EDITOR_RAIL_PIN_KEY, String(next));
    } catch {
      // Leave the preference in memory when storage is unavailable.
    }
  };

  const openPluginsCatalog = () => {
    finishNarrowNav();
    if (deco) select("plugins");
    rail.openAppPane("extensions");
  };

  const openCenter = deco && rail.projectsHomeActive ? activeMainSurfaceId : null;
  const activeProject =
    rail.activeProjectRailScope?.project ??
    (projectsConsoleActive
      ? (rail.projects.find(
          (p) => p.id === projectDashboardProjectId(activeMainSurface),
        ) ?? null)
      : null);

  const renderProjectsSections = (home = false, sessions = false) => (
    <ProjectsRailSections
      bands={["sessions"]}
      homePaneId={rail.projectsHomeActive ? activeMainSurfaceId : null}
      activeAncestorIds={rail.activeAncestorIds}
      windowOwner={activeMainSurface?.extensionId ?? null}
      allSessions={rail.sessions}
      onOpenProjectPlace={openProjectPlace}
      onOpenFiles={() => {
        finishNarrowNav();
        if (phone) revealPhoneFiles(layout);
        else rail.openFilesSurface();
      }}
      activeDashboardProjectId={
        projectsConsoleActive
          ? projectDashboardProjectId(activeMainSurface)
          : null
      }
      deletingSessionIds={rail.deletingSessionIds}
      generatingNameIds={rail.generatingNameIds}
      isPinned={rail.isPinned}
      onAddProjectFolder={rail.handleAddProjectFolder}
      onAddSessionToProject={rail.handleAddSessionToProject}
      onArchiveSession={rail.handleSetSessionArchived}
      onCreateProject={rail.handleOpenCreateProject}
      onDeleteSession={rail.handleDeleteSession}
      onGenerateSessionName={rail.handleGenerateSessionName}
      onMoveSessionToProject={rail.handleMoveSessionToProject}
      onOpenSession={(id) => {
        finishNarrowNav();
        rail.openSession(id);
      }}
      onOpenSessionSearch={rail.openSessionSearch}
      onOpenProjectDashboard={(projectId) => openProjectsCenter(projectId)}
      onRemoveSessionFromProject={rail.handleRemoveSessionFromProject}
      onRenameSession={rail.handleRenameSession}
      onStartNewChat={(project) => {
        finishNarrowNav();
        rail.startNewChat(project);
      }}
      onTogglePin={rail.togglePin}
      pinnedOpen={rail.pinnedOpen}
      pinnedSessions={rail.pinnedSessions}
      projectRailScope={sessions ? null : rail.activeProjectRailScope}
      profileGroups={rail.profileGroups}
      projectGroups={rail.projectGroups}
      projectNameById={rail.projectNameById}
      projects={rail.projects}
      projectsError={rail.projectsError}
      projectsLoading={rail.projectsLoading}
      projectsOpen={rail.projectsOpen}
      projectsHomeActive={!sessions && (home || rail.projectsHomeActive)}
      projectsCenterOpen={rail.projectsHomeActive}
      onProjectChosen={finishNarrowNav}
      runningOpen={rail.runningOpen}
      runningSessions={rail.runningSessions}
      sessionSectionSessions={rail.sessionSectionSessions}
      sessionSectionSummary={rail.sessionSectionSummary}
      sessionSourceById={rail.sessionSourceById}
      sessionTree={rail.sessionTree}
      sessionsError={rail.sessionsError}
      sessionsLoading={rail.sessionsLoading}
      sessionsOpen={rail.sessionsOpen}
      setPinnedOpen={rail.setPinnedOpen}
      setProjectsOpen={rail.setProjectsOpen}
      setRunningOpen={rail.setRunningOpen}
      setSessionsOpen={rail.setSessionsOpen}
      setView={rail.setView}
      shouldHighlightSession={rail.shouldHighlightSession}
      view={rail.view}
    />
  );

  const renderPeekDomain = (
    domain: typeof shell.domain,
    workspaceSection?: string,
    workspaceActive?: Record<string, string>,
  ) => {
    if (domain === "agents") {
      return (
        <AgentsDomainPanel
          profilesActive={rail.activePaneContributionId === "profiles"}
          scaffoldsActive={rail.activePaneContributionId === "scaffolds"}
          onOpenAgents={() => rail.openAppPane("agents")}
          onOpenProfiles={() => rail.openAppPane("profiles")}
          onOpenScaffolds={() => rail.openAppPane("scaffolds")}
        />
      );
    }
    if (domain === "extensions") {
      if (deco) return (
        <PluginRailList
          sees={pluginsActive ? "page" : activeMainSurface?.extensionId && !plugins.has(activeMainSurface.extensionId) ? "plugin" : null}
          stands={shell.mode === "expanded" && !shell.narrow}
          reveal={() => {
            finishNarrowNav();
            if (!pluginsActive) rail.openAppPane("extensions");
          }}
        />
      );
      return (
        <ExtensionsDomainPanel
          phone={phone}
          pinnedSurfaces={rail.pinnedSurfaces}
          groupedSurfaces={rail.groupedSurfaces}
          activeSurfaceKey={rail.activeSurfaceKey}
          onOpenSurface={(ownerId, surfaceId) => {
            if (phone) finishNarrowNav();
            rail.openRailSurface(ownerId, surfaceId);
          }}
          onTogglePin={rail.toggleExtensionPin}
          onOpenCatalog={openPluginsCatalog}
        />
      );
    }
    if (domain.startsWith("ext:")) {
      const ownerId = domain.slice(4);
      const sections = inlineRailSections.filter(
        (entry) => entry.extension.id === ownerId,
      );
      if (sections.length > 0) {
        return (
          <div
            className="lens-rail-domain-panel lens-rail-ext-sections"
            data-rail-domain={`ext:${ownerId}`}
          >
            {sections.map(({ extension, rail: contribution }) => {
              const SectionRender = contribution.Render;
              return (
                <div
                  key={`peek:${extension.id}:${contribution.id}`}
                  className="lens-rail-inline-host"
                  data-rail-inline-section={contribution.id}
                >
                  <SectionRender
                    activePane={
                      workspaceSection
                        ? ({
                            id: contribution.id,
                            slot: "main",
                            chrome: "main",
                            active: false,
                            title: contribution.label,
                            kind: "extension",
                            extensionId: extension.id,
                            surfaceId: contribution.surfaceId,
                            params: { workspaceSection, ...workspaceActive },
                          } as WorkbenchPane)
                        : (null as never)
                    }
                    contribution={contribution}
                    contract={null as never}
                    extension={extension}
                  />
                </div>
              );
            })}
          </div>
        );
      }
    }
    if (domain === "ext:lens.nexus")
      return <div className="lens-rail-meta">Nexus unavailable</div>;
    return (
      <div className="lens-rail-domain-panel" data-rail-domain="sessions">
        {renderProjectsSections()}
      </div>
    );
  };

  const renderWorkspaceDoors = () => {
    const nerveTargetProjectId =
      activeProject?.id ?? rail.projects[0]?.id ?? null;
    const filesActive = activeMainSurface?.kind === "files" && !editorActive;
    const browserActive = activeMainSurface?.kind === "browser";
    const jobsActive = jobsPageActive;

    return (
      <section
        className="lens-rl-workspace"
        aria-label="Workspace"
        data-rail-band="workspace"
      >
        <div className="lens-rl-section-label">Workspace</div>
        <button
          type="button"
          className="lens-rl-row"
          onClick={() => openProjectsCenter(nerveTargetProjectId)}
        >
          <BookOpen className="lens-rail-icon-sm" aria-hidden="true" />
          <span className="lens-rl-row-txt">Nerve Center</span>
        </button>
        <button
          type="button"
          className={`lens-rl-row${filesActive ? " is-active" : ""}`}
          aria-current={filesActive ? "page" : undefined}
          onClick={() => {
            finishNarrowNav();
            rail.openFilesSurface();
          }}
        >
          <FolderOpen className="lens-rail-icon-sm" aria-hidden="true" />
          <span className="lens-rl-row-txt">Files</span>
        </button>
        <button
          type="button"
          className={`lens-rl-row${browserActive ? " is-active" : ""}`}
          aria-current={browserActive ? "page" : undefined}
          onClick={() => {
            finishNarrowNav();
            rail.openBrowserSurface();
          }}
        >
          <Globe className="lens-rail-icon-sm" aria-hidden="true" />
          <span className="lens-rl-row-txt">Browser</span>
        </button>
        {nexusAvailable ? (
          <button
            type="button"
            className={`lens-rl-row${jobsActive ? " is-active" : ""}`}
            aria-current={jobsActive ? "page" : undefined}
            onClick={openJobsPage}
          >
            <Repeat2 className="lens-rail-icon-sm" aria-hidden="true" />
            <span className="lens-rl-row-txt">Jobs</span>
          </button>
        ) : null}
        {nexusAvailable ? (
          <button
            type="button"
            className={`lens-rl-row${nexusManagerActive ? " is-active" : ""}`}
            aria-current={nexusManagerActive ? "page" : undefined}
            onClick={openNexusManager}
          >
            <Terminal className="lens-rail-icon-sm" aria-hidden="true" />
            <span className="lens-rl-row-txt">Nexus Manager</span>
          </button>
        ) : null}
        {egregoreChatEnabled ? (
          <button
            type="button"
            className={`lens-rl-row${
              rail.activePaneContributionId === "agents" ||
              rail.activePaneContributionId === "profiles" ||
              rail.activePaneContributionId === "scaffolds"
                ? " is-active"
                : ""
            }`}
            onClick={() => {
              finishNarrowNav();
              rail.openAppPane("agents");
            }}
          >
            <Bot className="lens-rail-icon-sm" aria-hidden="true" />
            <span className="lens-rl-row-txt">Libraries</span>
          </button>
        ) : null}
      </section>
    );
  };

  /** Every page of Lens, as the left drawer of the phone lists them. */
  const phonePlaces = (): PhoneWorkspacePlace[] => {
    const leave = (open: () => void) => () => { finishNarrowNav(); open(); };
    const libraries = ["agents", "profiles", "scaffolds"].includes(rail.activePaneContributionId ?? "");
    return [
      ...(egregoreChatEnabled ? [{ name: "Chat", Icon: MessageSquare, active: chatActive, open: openChat }] : []),
      ...(nexusAvailable ? [
        { name: "Nexus", Icon: Network, active: nexusActive, open: () => openNexusDashboard() },
        { name: "Jobs", Icon: Repeat2, active: jobsPageActive, open: openJobsPage },
      ] : []),
      { name: "Nerve Center", Icon: BookOpen, open: () => openProjectsCenter(activeProject?.id ?? rail.projects[0]?.id ?? null) },
      { name: "Files", Icon: FolderOpen, active: phoneFilesActive, open: leave(() => revealPhoneFiles(layout)) },
      { name: "Mock-ups", Icon: LayoutGrid, open: leave(() => openMockupInPane(null)) },
      { name: "Browser", Icon: Globe, active: activeMainSurface?.kind === "browser", open: leave(() => rail.openBrowserSurface()) },
      { name: "Plugins", Icon: Puzzle, active: pluginsActive, open: openPluginsCatalog },
      { name: "Libraries", Icon: Bot, active: libraries, open: leave(() => rail.openAppPane("agents")) },
      ...(nexusAvailable ? [{ name: "Nexus Manager", Icon: Terminal, active: nexusManagerActive, open: openNexusManager }] : []),
      { name: "Settings", Icon: Settings, open: leave(() => rail.openSettingsPage()) },
    ];
  };

  const projectTab = () => {
    if (rail.activeProjectRailScope) {
      return (
        <div className="lens-rail-domain-panel" data-rail-domain="sessions">
          {renderProjectsSections()}
          <Separator />
          <div className="u-shrink-0 u-p-2">
            <Button
              variant="ghost"
              size="sm"
              className="lens-rail-settings"
              onClick={() => {
                const projectId = rail.activeProjectRailScope!.project.id;
                finishNarrowNav();
                rail.openRailSurface(
                  "lens.projects",
                  "projects-dashboard",
                  { projectId, edit: "1" },
                  { chrome: "main", slot: "main", title: "Control Center" },
                );
              }}
            >
              <Settings className="lens-rail-icon" />
              Project settings
            </Button>
          </div>
        </div>
      );
    }

    return renderProjectsSections(true);
  };
  const slots = useMemo(() => {
    const entries = listExtensionRailContributions();
    const main = paneFromLayoutSurface(activeMainSurface);
    const result = new Map<string, ProjectRailSlotContribution>();
    for (const { extension, rail: entry } of entries) {
      if (entry.placement === "section" || entry.placement === "footer" || entry.placement === "workspace")
        continue;
      const pane =
        main?.extensionId === extension.id
          ? main
          : ({
              id: entry.id,
              kind: "extension",
              extensionId: extension.id,
              surfaceId: entry.surfaceId,
              params: {},
            } as WorkbenchPane);
      const slot = resolveExtensionRailSlot(pane, entries);
      if (slot) result.set(extension.id, slot);
    }
    return result;
  }, [activeMainSurface, registryRevision]);
  const plugins = new Map<string, { label: string; content: ReactNode; open?: () => void }>();
  if (nexusAvailable)
    plugins.set("lens.nexus", {
      label: "Nexus",
      content: renderPeekDomain("ext:lens.nexus"),
    });
  for (const [id, slot] of slots) {
    const Render = slot.Render;
    plugins.set(id, {
      label: slot.label,
      content: (
        <div
          className="lens-rail-domain-panel"
          data-rail-takeover-slot={slot.id}
        >
          <Render
            addProjectFolder={rail.addRailProjectFolder}
            contract={railContract}
            createProject={rail.handleOpenCreateProject}
            newChatInProject={rail.startNewRailProjectChat}
            openSurface={rail.openRailSurface}
            projects={rail.projects}
          />
        </div>
      ),
    });
  }
  if (projectsAvailable) plugins.set("lens.projects", { label: "Projects", content: projectTab() });
  for (const { extension, rail: section } of inlineRailSections) {
    if (!plugins.has(extension.id))
      plugins.set(extension.id, {
        label: section.label,
        content: renderPeekDomain(`ext:${extension.id}`),
      });
  }
  if (egregoreChatEnabled)
    plugins.set("chat", {
      label: "Sessions",
      content: renderProjectsSections(false, true),
    });
  sections.current = new Set(plugins.keys());
  plugins.set("plugins", {
    label: "Plugins",
    content: renderPeekDomain("extensions"),
    // Laid over the page for a moment, the list comes first.
    open: deco && !shell.narrow ? openPluginsCatalog : undefined,
  });

  const peek = (domain: Parameters<typeof renderPeekDomain>[0]) => (
    <div className="lens-rail-peek">{renderPeekDomain(domain)}</div>
  );
  const foldedPlaces: { places: FoldedPlace[]; pinned: FoldedPlace[] } = {
    places: [
      ...(projectsAvailable ? [{
        id: "lens.projects",
        label: "Projects",
        icon: "projects",
        active: projectsConsoleActive,
        open: () => openProjectsCenter(null),
        withCount: (render) => (
          <ProjectsNeedsBadge
            homePaneId={rail.projectsHomeActive ? activeMainSurfaceId : null}
            projects={rail.projects}
            projectsInventoryWitness={rail.projectsInventoryWitness}
            sessions={
              rail.sessionsLoading || rail.sessionsError ? null : rail.sessions
            }
          >
            {render}
          </ProjectsNeedsBadge>
        ),
      } satisfies FoldedPlace] : []),
      {
        id: "lens.nexus",
        label: "Nexus",
        icon: "nexus",
        active: agentsPageActive,
        open: openAgentsPage,
        peek: peek("ext:lens.nexus"),
      },
      {
        id: "lens.action-board",
        label: "Action Board",
        icon: "board",
        active: actionBoardActive,
        open: openActionBoard,
      },
      {
        id: "chat",
        label: "Chat",
        icon: "chat",
        active: chatActive,
        open: openChat,
        peek: peek("sessions"),
      },
      {
        id: "plugins",
        label: "Plugins",
        icon: "plugins",
        active: pluginsActive,
        open: openPluginsCatalog,
        peek: peek("extensions"),
      },
    ],
    pinned: [
      ...(!phone && editorPinned
        ? [{
            id: "files-in-center",
            label: FILES_IN_CENTER_TITLE,
            icon: "files" as const,
            active: editorActive,
            open: openEditor,
          }]
        : []),
      ...(egregoreChatEnabled
        ? [{
            id: "new-agent-session",
            label: "New agent session",
            icon: "new" as const,
            disabled: !rail.ready,
            open: () => {
              finishNarrowNav();
              rail.startNewChat(null);
            },
          }]
        : []),
      ...rail.pinnedSurfaces
        .filter(
          (entry) =>
            ![projectsShortcut, nexusShortcut, actionBoardShortcut].some(
              (place) => place?.id === entry.id,
            ),
        )
        .map((entry) => ({
          id: entry.id,
          label: entry.label,
          icon: entry.Icon,
          peek: peek(`ext:${entry.ownerId}`),
          open: () => {
            finishNarrowNav();
            setRailDomain(`ext:${entry.ownerId}`);
            select(entry.ownerId);
            setRailShellMode("expanded");
            rail.openRailSurface(entry.ownerId, entry.surfaceId);
          },
        })),
    ],
  };

  return (
    <SessionProjectLinksProvider
      value={{
        index: linkIndex,
        projects: rail.projects,
        currentProjectId: rail.activeProjectRailScope?.project.id ?? null,
      }}
    >
      {document.documentElement.dataset.lensMobile &&
        createPortal(
          <div className="lens-phone-nav">
            <PhoneBar label="Workspace" items={[
              {
                id: "chats", label: "Chats", icon: <MessageSquare />,
                current: shell.peek ? phoneChats : !phoneFilesActive && (chatActive || nexusActive || nexusConversationActive),
                onPress: () => {
                  if (leftDrawer && phoneChats) return closeRailPeek();
                  setPhoneWorkspace(false);
                  setRailShellMode("expanded");
                },
              },
              ...(actionBoardAvailable ? [{
                id: "board", label: "Board", icon: <ClipboardList />,
                current: !shell.peek && !phoneFilesActive && actionBoardActive,
                onPress: () => {
                  requestNarrowRightRailHide();
                  openActionBoard();
                },
              }] : []),
              ...(projectsAvailable ? [{
                id: "projects", label: "Projects", icon: <FolderKanban />,
                current: !shell.peek && !phoneFilesActive && projectsConsoleActive,
                onPress: () => {
                  requestNarrowRightRailHide();
                  openProjectsCenter(null);
                },
              }] : []),
            ]} />
          </div>,
          document.body,
        )}
      {phone && createPortal(<ChatsDrawerEdge opened={!!shell.peek} open={() => setRailShellMode("expanded")} close={closeRailPeek} />, document.body)}
      {leftDrawer &&
        createPortal(
          <div
            className="lens-more-scrim"
            data-narrow-rail-control=""
            onClick={closeRailPeek}
          />,
          document.body,
        )}
      <div
        className="lens-projects-rail lens-rail-root lens-rail-shell"
        data-lens-opening-pending={nexusAvailable && !inlineRailSections.some(e => e.extension.id === "lens.nexus") ? "" : undefined}
        data-phone-more-drawer={leftDrawer || undefined}
        data-rail-mode={shell.mode}
      >
        {leftDrawer && phoneChats ? (
          <>
            <PhoneFilesGrip title="Chats" onClose={closeRailPeek}>
              <strong className="lens-phone-drawer-title">Chats</strong>
              <PhonePlace name="drawer" className="lens-phone-signs lens-phone-part" />
            </PhoneFilesGrip>
            <aside
              className="lens-rail-merged"
              data-testid="merged-rail"
              data-phone-chats
            >
              <div className="lens-ws-body">
                {renderPeekDomain("ext:lens.nexus")}
              </div>
            </aside>
            <PhoneMain beside={<PhonePill title="Workspace" onClick={() => setPhoneWorkspace(true)} />}>
              <PhoneKey large label="New session" onClick={openNewSession}><Plus /></PhoneKey>
            </PhoneMain>
          </>
        ) : twoHalves ? (
          <ProjectsNeedsBadge
            homePaneId={rail.projectsHomeActive ? activeMainSurfaceId : null}
            projects={rail.projects}
            projectsInventoryWitness={rail.projectsInventoryWitness}
            sessions={
              rail.sessionsLoading || rail.sessionsError ? null : rail.sessions
            }
          >
            {(needs) => {
              const railSurface = activeMainSurface;
              return (
              <LeftRailHost
                folded={shell.mode === "spine"}
                toggle={collapseStep}
                search={rail.openCommandPalette}
                newSession={
                  nexusAvailable
                    ? { active: newSessionActive, open: openNewSession }
                    : undefined
                }
                surface={railSurface}
                wholeScreen={Boolean(wholeScreenSurface)}
                conversation={
                  !wholeScreenSurface &&
                  !!railSurface &&
                  (railSurface.kind === "chat" ||
                    surfacePresentsAsChat(railSurface))
                }
                own={{
                  ...(nexusAvailable && {
                    agents: {
                      count: workspaceAgentsCount,
                      current: agentsPageActive,
                      open: openAgentsPage,
                    },
                    jobs: {
                      count: workspaceJobsCount,
                      current: jobsPageActive,
                      open: openJobsPage,
                    },
                  }),
                  ...(actionBoardAvailable && {
                    board: { current: actionBoardActive, open: openActionBoard },
                  }),
                  ...(projectsAvailable && { projects: {
                    count: rail.projects.length,
                    waiting: needs > 0,
                    current: activeMainSurface?.extensionId === "lens.projects",
                    open: () => openProjectsCenter(null),
                  } }),
                  files: { current: editorActive, open: openEditor },
                  browser: {
                    current: activeMainSurface?.kind === "browser",
                    open: () => {
                      finishNarrowNav();
                      rail.openBrowserSurface();
                    },
                  },
                  plugins: { current: pluginsActive, open: openPluginsCatalog },
                  ...(egregoreChatEnabled && {
                    libraries: {
                      current: ["agents", "profiles", "scaffolds"].includes(
                        rail.activePaneContributionId ?? "",
                      ),
                      open: () => {
                        finishNarrowNav();
                        rail.openAppPane("agents");
                      },
                    },
                  }),
                  ...(egregoreChatEnabled && {
                    chat: { current: false, open: openChat },
                  }),
                }}
                surfaces={rail.surfaces}
                openSurface={(ownerId, surfaceId) => {
                  finishNarrowNav();
                  rail.openRailSurface(ownerId, surfaceId);
                }}
                openSettings={() => {
                  finishNarrowNav();
                  rail.openSettingsPage();
                }}
                plugins={plugins}
                pluginsPage={pluginsActive}
                project={
                  activeMainSurface?.extensionId === "lens.projects" ||
                  (activeMainSurface?.extensionId && !plugins.has(activeMainSurface.extensionId))
                    ? (rail.activeProjectRailScope?.project ?? null)
                    : null
                }
                chats={nexusAvailable ? chatsSection : null}
                blocks={workspaceBlocks}
                projects={rail.projects}
                projectsLoading={
                  !rail.projectsInventoryWitness.current && !rail.projectsError
                }
                openProject={(projectId) => openProjectsCenter(projectId)}
                createProject={rail.handleOpenCreateProject}
                limits={footerRailSections.map(
                  ({ extension, rail: contribution }) => {
                    const FooterRender = contribution.Render;
                    return (
                      <FooterRender
                        key={`footer:${extension.id}:${contribution.id}`}
                        activePane={
                          {
                            id: contribution.id,
                            slot: "main",
                            chrome: "main",
                            active: false,
                            title: contribution.label,
                            kind: "extension",
                            extensionId: extension.id,
                            surfaceId: contribution.surfaceId,
                            params: {},
                          } as WorkbenchPane
                        }
                        contribution={contribution}
                        contract={null as never}
                        extension={extension}
                      />
                    );
                  },
                )}
              />
              );
            }}
          </ProjectsNeedsBadge>
        ) : (
          <WorkspaceRail
            drawer={
              leftDrawer
                ? {
                    close: closeRailPeek,
                    chats: () => setPhoneWorkspace(false),
                    search: () => {
                      finishNarrowNav();
                      rail.openCommandPalette();
                    },
                    createProject: rail.handleOpenCreateProject,
                    places: phonePlaces(),
                  }
                : undefined
            }
            head={
              leftDrawer
                ? undefined
                : {
                    search: rail.openCommandPalette,
                    toggle: collapseStep,
                    newSession: nexusAvailable
                      ? { active: newSessionActive, open: openNewSession }
                      : undefined,
                    agentsPage: nexusAvailable
                      ? {
                          active: agentsPageActive,
                          count: workspaceAgentsCount,
                          open: openAgentsPage,
                        }
                      : undefined,
                    jobsPage: nexusAvailable
                      ? {
                          active: jobsPageActive,
                          count: workspaceJobsCount,
                          open: openJobsPage,
                        }
                      : undefined,
                  }
            }
            folded={shell.mode === "spine" ? foldedPlaces : undefined}
            manual={manual}
            select={select}
            layout={layout}
            plugins={plugins}
            board={actionBoardAvailable}
            finish={finishNarrowNav}
            compact={
              inlineRailSections.some((e) => e.extension.id === "lens.nexus")
                ? (section, active) =>
                    renderPeekDomain("ext:lens.nexus", section, active)
                : undefined
            }
            blocks={workspaceBlocks}
            projects={projectsAvailable ? {
              items: rail.projects,
              activeId: activeProject?.id ?? null,
              loading: !rail.projectsInventoryWitness.current && !rail.projectsError,
              open: (projectId) => openProjectsCenter(projectId),
              list: openCenter && !rail.projectsError
                ? <ProjectsCenterList paneId={openCenter} onOpen={(projectId) => openProjectsCenter(projectId)} onChosen={finishNarrowNav} /> : undefined,
              folded: openCenter ? (instead) => <ProjectsRoomFigures paneId={openCenter} instead={instead} /> : undefined,
            } : undefined}
            launcher={
              <>
                <nav
                  className="lens-rl-nav"
                  aria-label="Primary"
                >
                  {projectsAvailable && <ProjectsNeedsBadge
                    homePaneId={
                      rail.projectsHomeActive ? activeMainSurfaceId : null
                    }
                    projects={rail.projects}
                    projectsInventoryWitness={rail.projectsInventoryWitness}
                    sessions={
                      rail.sessionsLoading || rail.sessionsError
                        ? null
                        : rail.sessions
                    }
                  >
                    {(count) => (
                      <button
                        type="button"
                        className={`lens-rl-row lens-rl-nav-row${
                          projectsConsoleActive ? " is-active" : ""
                        }`}
                        aria-current={
                          projectsConsoleActive ? "page" : undefined
                        }
                        aria-description={
                          count
                            ? `${count} need${count === 1 ? "s" : ""} you`
                            : undefined
                        }
                        onClick={() => openProjectsCenter(null)}
                      >
                        <FolderKanban
                          className="lens-rail-icon-sm"
                          aria-hidden="true"
                        />
                        <span className="lens-rl-row-txt">Projects</span>
                        {count > 0 ? (
                          <span className="lens-rl-hot" aria-hidden="true">
                            {count}
                          </span>
                        ) : null}
                      </button>
                    )}
                  </ProjectsNeedsBadge>}
                  {egregoreChatEnabled && (
                    <button
                      type="button"
                      className={`lens-rl-row lens-rl-nav-row${
                        chatActive ? " is-active" : ""
                      }`}
                      aria-current={chatActive ? "page" : undefined}
                      onClick={openChat}
                    >
                      <MessageSquare
                        className="lens-rail-icon-sm"
                        aria-hidden="true"
                      />
                      <span className="lens-rl-row-txt">Chat</span>
                    </button>
                  )}
                    <ContextMenu>
                      <ContextMenuTrigger asChild>
                        <button
                          type="button"
                          className={`lens-rl-row lens-rl-nav-row${editorActive ? " is-active" : ""}`}
                          aria-current={editorActive ? "page" : undefined}
                          onClick={openEditor}
                        >
                          <FilePenLine
                            className="lens-rail-icon-sm"
                            aria-hidden="true"
                          />
                          <span className="lens-rl-row-txt">
                            {FILES_IN_CENTER_TITLE}
                          </span>
                        </button>
                      </ContextMenuTrigger>
                      <ContextMenuContent>
                        <ContextMenuItem onSelect={toggleEditorPin}>
                          {editorPinned
                            ? "Unpin from collapsed rail"
                            : "Pin to collapsed rail"}
                        </ContextMenuItem>
                      </ContextMenuContent>
                    </ContextMenu>
                  {nexusAvailable ? (
                    <button
                      type="button"
                      className={`lens-rl-row lens-rl-nav-row${
                        agentsPageActive ? " is-active" : ""
                      }`}
                      aria-current={agentsPageActive ? "page" : undefined}
                      onClick={openAgentsPage}
                    >
                      <Network
                        className="lens-rail-icon-sm"
                        aria-hidden="true"
                      />
                      <span className="lens-rl-row-txt">Nexus</span>
                    </button>
                  ) : null}
                  {actionBoardAvailable ? (
                    <button
                      type="button"
                      className={`lens-rl-row lens-rl-nav-row${
                        actionBoardActive ? " is-active" : ""
                      }`}
                      aria-current={actionBoardActive ? "page" : undefined}
                      onClick={openActionBoard}
                    >
                      <ClipboardList
                        className="lens-rail-icon-sm"
                        aria-hidden="true"
                      />
                      <span className="lens-rl-row-txt">Action Board</span>
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className={`lens-rl-row lens-rl-nav-row${
                      pluginsActive ? " is-active" : ""
                    }`}
                    aria-current={pluginsActive ? "page" : undefined}
                    onClick={openPluginsCatalog}
                  >
                    <Puzzle className="lens-rail-icon-sm" aria-hidden="true" />
                    <span className="lens-rl-row-txt">Plugins</span>
                  </button>
                </nav>

                {renderWorkspaceDoors()}
                <button
                  className="lens-rl-row"
                  onClick={rail.handleOpenCreateProject}
                >
                  New project…
                </button>
              </>
            }
            bottomAction={
              !leftDrawer && (
                  <button
                    type="button"
                    className="lens-rl-row lens-rl-nav-row"
                    aria-label="Settings"
                    title="Settings (Ctrl+,)"
                    onClick={() => {
                      finishNarrowNav();
                      rail.openSettingsPage();
                    }}
                  >
                    <Settings
                      className="lens-rail-icon-sm"
                      aria-hidden="true"
                    />
                    <span className="lens-rl-row-txt">Settings</span>
                    <kbd className="lens-rl-kbd" aria-hidden="true">
                      Ctrl+,
                    </kbd>
                  </button>
              )
            }
            footer={
              footerRailSections.length > 0 && (
                <div className="lens-rl-foot" data-rail-band="footer">
                  <div
                    className="lens-rl-footer-plugins"
                    data-rail-footer-seat="true"
                  >
                    {footerRailSections.map(
                      ({ extension, rail: contribution }) => {
                        const FooterRender = contribution.Render;
                        return (
                          <div
                            key={`footer:${extension.id}:${contribution.id}`}
                            data-rail-footer-plugin={extension.id}
                            data-rail-footer-id={contribution.id}
                          >
                            <FooterRender
                              activePane={null as never}
                              contribution={contribution}
                              contract={null as never}
                              extension={extension}
                            />
                          </div>
                        );
                      },
                    )}
                  </div>
                </div>
              )
            }
          />
        )}

        <PromptDialog
          open={rail.sessionPrompt !== null}
          title={
            rail.sessionPrompt?.kind === "session-project"
              ? "Add to project"
              : "Rename session"
          }
          label={
            rail.sessionPrompt?.kind === "session-project"
              ? "Project name"
              : "Session title"
          }
          initialValue={
            rail.sessionPrompt?.kind === "session-project"
              ? rail.sessionPrompt.session.project_id
                ? (rail.projectNameById.get(
                    rail.sessionPrompt.session.project_id,
                  ) ?? "")
                : ""
              : (rail.sessionPrompt?.session.title ?? "")
          }
          confirmLabel={
            rail.sessionPrompt?.kind === "session-project" ? "Add" : "Rename"
          }
          onSubmit={rail.submitSessionPrompt}
          onCancel={rail.cancelSessionPrompt}
        />
      </div>
    </SessionProjectLinksProvider>
  );
}
