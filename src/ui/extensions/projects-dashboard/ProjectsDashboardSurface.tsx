import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type MutableRefObject,
  type ReactNode,
} from "react";
import {
  BookOpen,
  Code2,
  FolderKanban,
  FolderOpen,
  GripVertical,
  ListTodo,
  Maximize2,
  MessageSquarePlus,
  Pencil,
} from "lucide-react";
import { Button, Textarea } from "@/ui/design/primitives";
import {
  createExtensionStorage,
  ensureProjectConciergeSession,
  enterProjectCodingMode,
  getProject,
  listActionItems,
  listProjectDashboardWidgets,
  listRegisteredProjectIntegrations,
  listProjects,
  openProjectWorkspaceFolder,
  pickFolderPath,
  projectGitChanges,
  projectStatusDigest,
  readProjectDashboardLayout,
  requestFleetChatWindow,
  PROJECT_CODING_WORKBENCH_VIEW_ID,
  type ExtensionSurfaceRenderProps,
  type PersistedActionItem,
  type ProjectDetail,
  type ProjectDashboardWidgetContribution,
  type ProjectDashboardWidgetRenderProps,
  type ProjectMeta,
  type ProjectIntegrationActivationSnapshot,
  type ProjectIntegrationId,
  type ProjectIntegrationOpenTarget,
  type ProjectStatusDigestResult,
  type RegisteredExtension,
  updateProject,
  useNavigation,
  useOpenExtensionSurface,
  writeProjectDashboardLayout,
} from "@/ui/extensions/host";
import type {
  PaneParams,
  SurfaceOpenInput,
} from "@/ui/workbench/protocol";
import { useLensRuntime } from "@/runtime";
import {
  PROJECT_WIKI_CLOSED_EVENT,
  projectWikiCompositionId,
  type ProjectWikiClosedPayload,
} from "../project-wiki/projectWikiEvents";
import { projectsDashboardViewRef } from "./projectsDashboardNavigation";
import { ProjectIntegrationBento } from "./ProjectIntegrationBento";
import {
  resolveProjectDependency,
  type OwnedProjectIntegration,
  type ProjectDependencyLifecycleState,
} from "./projectDependencyState";
import {
  toggleProjectBento,
  type ExpandedProjectBento,
} from "./projectBentoState";
import {
  projectDashboardTabForScopeChange,
  type ProjectDashboardTab,
} from "./projectDashboardTabs";
import {
  HOME_LAYOUT,
  PROJECT_LAYOUT,
  dashboardLayoutPayload,
  moveDashboardWidgetTo,
  normalizeDashboardLayout,
  setDashboardWidgetHeight,
  toggleDashboardWidgetSpan,
  type DashboardLayoutItem,
  type DashboardWidgetId,
} from "./dashboardLayout";
import "./projects-dashboard.css";

type DashboardScope = { kind: "home" } | { kind: "project"; projectId: string };
type DashboardSessionCapability =
  ExtensionSurfaceRenderProps["contract"]["capabilities"]["session"];
type DashboardWidgetEntry = {
  extension: RegisteredExtension;
  widget: ProjectDashboardWidgetContribution;
};
const dashboardStorage = createExtensionStorage("projects-dashboard");
const HOME_LAYOUT_KEY = "dashboard-layout:home";
const CLOSED_WIKI_PROJECTS_KEY = "project-wiki:closed:v1";
type OpenExtensionSurface = ReturnType<typeof useOpenExtensionSurface>;

export function ProjectsDashboardSurface({
  contract,
  extension,
  pane,
  updateParams,
}: ExtensionSurfaceRenderProps) {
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
  const openDashboardScope = useCallback(
    (nextProjectId: string | null | undefined) => {
      navigation.to(projectsDashboardViewRef(nextProjectId));
    },
    [navigation],
  );
  const scope: DashboardScope = projectId
    ? { kind: "project", projectId }
    : { kind: "home" };
  // "Project settings" (rail) opens the dashboard with edit=1 to drop the
  // hero straight into its purpose/instructions editor.
  const editRequested = surfaceParams.edit === "1";
  const [projects, setProjects] = useState<ProjectMeta[]>([]);
  const [projectDetail, setProjectDetail] = useState<ProjectDetail | null>(null);
  const [statusDigest, setStatusDigest] =
    useState<ProjectStatusDigestResult | null>(null);
  const [actions, setActions] = useState<PersistedActionItem[]>([]);
  const [actionsUnavailable, setActionsUnavailable] = useState(false);
  const [error, setError] = useState<string>("");
  const [layout, setLayout] = useState<DashboardLayoutItem[]>(() => HOME_LAYOUT);
  const [layoutReady, setLayoutReady] = useState(false);
  const [layoutStatus, setLayoutStatus] = useState("");
  const [nerveRoot, setNerveRoot] = useState("");
  const autoOpenedWikiProjects = useRef<Set<string>>(new Set());
  const sessionId = sessionCapability?.sessionId ?? null;
  const openExtensionSurface = useOpenExtensionSurface();
  const defaultLayout = scope.kind === "home" ? HOME_LAYOUT : PROJECT_LAYOUT;
  const dashboardWidgets = useMemo(() => listProjectDashboardWidgets(), []);
  const projectIntegrations = useMemo(
    () => listRegisteredProjectIntegrations(),
    [],
  );
  const [dashboardTab, setDashboardTab] =
    useState<ProjectDashboardTab>("overview");
  const [expandedBento, setExpandedBento] =
    useState<ExpandedProjectBento>(null);
  const [selectedActionId, setSelectedActionId] = useState<string | null>(null);
  const [selectedThreadId, setSelectedThreadId] = useState<string | null>(null);

  useEffect(() => {
    setDashboardTab(projectDashboardTabForScopeChange());
    setExpandedBento(null);
    setSelectedActionId(null);
    setSelectedThreadId(null);
  }, [projectId]);

  useEffect(() => {
    let cancelled = false;
    listProjects()
      .then((result) => {
        if (!cancelled) setProjects(result.projects);
      })
      .catch((err) => {
        if (!cancelled) setError(errorMessage(err, "Could not load projects."));
      });
    listActionItems()
      .then((result) => {
        if (!cancelled) {
          setActions(result.items);
          setActionsUnavailable(false);
        }
      })
      .catch(() => {
        if (!cancelled) setActionsUnavailable(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (scope.kind !== "project") {
      setProjectDetail(null);
      setStatusDigest(null);
      return;
    }
    let cancelled = false;
    getProject(scope.projectId)
      .then((detail) => {
        if (!cancelled) setProjectDetail(detail);
      })
      .catch((err) => {
        if (!cancelled) setError(errorMessage(err, "Could not load project."));
      });
    return () => {
      cancelled = true;
    };
  }, [scope.kind, scope.kind === "project" ? scope.projectId : ""]);

  useEffect(() => {
    if (scope.kind !== "project") {
      setStatusDigest(null);
      return;
    }
    let cancelled = false;
    projectStatusDigest(scope.projectId)
      .then((digest) => {
        if (!cancelled) setStatusDigest(digest);
      })
      .catch(() => {
        if (!cancelled) setStatusDigest(null);
      });
    return () => {
      cancelled = true;
    };
  }, [scope.kind, scope.kind === "project" ? scope.projectId : ""]);

  useEffect(() => {
    let cancelled = false;
    setLayoutReady(false);
    setLayoutStatus("");
    if (scope.kind === "home") {
      const stored = dashboardStorage.readJson<unknown>(HOME_LAYOUT_KEY, null);
      setLayout(normalizeDashboardLayout(stored, HOME_LAYOUT));
      setLayoutReady(true);
      setNerveRoot("");
      return () => {
        cancelled = true;
      };
    }
    readProjectDashboardLayout(scope.projectId)
      .then((result) => {
        if (!cancelled) {
          setLayout(normalizeDashboardLayout(result.content, PROJECT_LAYOUT));
          setLayoutReady(true);
          setNerveRoot(nerveCenterRoot(result.path));
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setLayout(PROJECT_LAYOUT);
          setLayoutReady(true);
          setLayoutStatus(errorMessage(err, "Using default project layout."));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [scope.kind, scope.kind === "project" ? scope.projectId : ""]);

  useEffect(() => {
    if (!layoutReady) return;
    const payload = dashboardLayoutPayload(layout);
    if (scope.kind === "home") {
      dashboardStorage.writeJson(HOME_LAYOUT_KEY, payload);
      setLayoutStatus("Layout saved locally.");
      return;
    }
    let cancelled = false;
    writeProjectDashboardLayout(scope.projectId, payload)
      .then(() => {
        if (!cancelled) setLayoutStatus("Layout saved to project nerve center.");
      })
      .catch((err) => {
        if (!cancelled) setLayoutStatus(errorMessage(err, "Layout save failed."));
      });
    return () => {
      cancelled = true;
    };
  }, [layout, layoutReady, scope.kind, scope.kind === "project" ? scope.projectId : ""]);

  useEffect(() => {
    if (scope.kind !== "project") return;
    const projectId = scope.projectId;
    if (autoOpenedWikiProjects.current.has(projectId)) return;
    if (readClosedWikiProjects()[projectId]) return;
    autoOpenedWikiProjects.current.add(projectId);
    openProjectWikiSurface({
      contract,
      extensionId: extension.id,
      fallbackOpenSurface: openExtensionSurface,
      projectId,
    });
  }, [
    contract,
    extension.id,
    openExtensionSurface,
    scope.kind,
    scope.kind === "project" ? scope.projectId : "",
  ]);

  useEffect(() => {
    if (scope.kind !== "project") return;
    const projectId = scope.projectId;
    return contract.bus.subscribe<ProjectWikiClosedPayload>(
      PROJECT_WIKI_CLOSED_EVENT,
      (event) => {
        if (event.compositionId !== projectWikiCompositionId(projectId)) return;
        const eventProjectId = event.projectId ?? event.payload.projectId;
        if (eventProjectId !== projectId) return;
        const closed = readClosedWikiProjects();
        dashboardStorage.writeJson(CLOSED_WIKI_PROJECTS_KEY, {
          ...closed,
          [projectId]: true,
        });
      },
    );
  }, [contract.bus, scope.kind, scope.kind === "project" ? scope.projectId : ""]);

  const updateLayout = useCallback(
    (updater: (current: DashboardLayoutItem[]) => DashboardLayoutItem[]) => {
      setLayout((current) => normalizeDashboardLayout(updater(current), defaultLayout));
    },
    [defaultLayout],
  );

  const selectedProject =
    projectDetail?.project ?? projects.find((project) => project.id === projectId);
  const scopedActions = useMemo(() => {
    if (scope.kind === "home") return actions;
    return actions.filter((item) => item.egregoreProjectId === scope.projectId);
  }, [actions, scope]);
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
  const openProjectWiki = useCallback(() => {
    if (scope.kind !== "project") return;
    const projectId = scope.projectId;
    clearClosedWikiProject(projectId);
    autoOpenedWikiProjects.current.add(projectId);
    openProjectWikiSurface({
      contract,
      extensionId: extension.id,
      fallbackOpenSurface: openExtensionSurface,
      projectId,
    });
  }, [contract, extension.id, openExtensionSurface, scope]);
  const openCodingMode = useCallback(async () => {
    if (scope.kind !== "project" || !projectDetail) return;
    const existing =
      projectDetail.sessions.find((session) => session.id === sessionId) ??
      [...projectDetail.sessions].sort((a, b) => b.updated_at - a.updated_at)[0];
    let targetId: string | null = existing?.id ?? null;
    if (!targetId) {
      // No session linked yet — coding mode binds to one, so mint it under
      // the project on the way in.
      try {
        targetId =
          (await sessionCapability?.newProjectSession?.(scope.projectId)) ?? null;
      } catch (err) {
        setError(errorMessage(err, "Could not start a coding session."));
        return;
      }
      if (!targetId) return;
      getProject(scope.projectId)
        .then((refreshed) => setProjectDetail(refreshed))
        .catch(() => {});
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
  }, [navigation, projectDetail, scope, sessionCapability, sessionId]);
  // Coding mode needs something to code on: a workspace resource or, failing
  // that, an existing session whose repo it can adopt.
  const codingModeAvailable =
    scope.kind === "project" &&
    Boolean(
      projectDetail &&
        (projectDetail.resources.some(isWorkspaceResource) ||
          projectDetail.sessions.length),
    );
  const runtime = useLensRuntime();
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const detachFolder = useCallback(
    async (resourceId: string) => {
      if (scope.kind !== "project") return;
      try {
        await runtime.projects.removeResource(resourceId);
        const refreshed = await getProject(scope.projectId);
        setProjectDetail(refreshed);
      } catch (err) {
        setError(errorMessage(err, "Could not detach the folder."));
      }
    },
    [runtime, scope],
  );
  const attachFolder = useCallback(async () => {
    if (scope.kind !== "project") return;
    let folder: string | null = null;
    try {
      folder = await pickFolderPath(
        runtime.windows.pickFolderPath,
        folderInputRef.current,
      );
    } catch {
      folder = null;
    }
    const normalized = (folder ?? "").trim().replace(/\/+$/, "");
    if (!normalized) return;
    // Attach the folder; whether it's a git repo is DETECTED, not declared.
    let isRepo = false;
    try {
      const git = await projectGitChanges({ repo_path: normalized });
      isRepo = !git.error;
    } catch {
      isRepo = false;
    }
    try {
      await runtime.projects.addResource(scope.projectId, {
        kind: isRepo ? "repo" : "folder",
        label: normalized.split("/").filter(Boolean).pop() ?? "folder",
        uri: normalized.startsWith("/") ? `file://${normalized}` : normalized,
        path: normalized,
        external_source: null,
        external_id: null,
        role: "",
        trust_level:
          projectDetail?.project.trust_policy.default_resource_trust || "trusted",
        metadata: {},
      });
      const refreshed = await getProject(scope.projectId);
      setProjectDetail(refreshed);
    } catch (err) {
      setError(errorMessage(err, "Could not attach the folder."));
    }
  }, [projectDetail, runtime, scope]);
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
    sessionCapability
      .newProjectSession(scope.projectId)
      .then((newSessionId) => {
        if (!newSessionId) return;
        navigation.to({ kind: "session", sessionId: newSessionId });
        getProject(scope.projectId)
          .then((refreshed) => setProjectDetail(refreshed))
          .catch(() => {});
      })
      .catch((err) => setError(errorMessage(err, "Could not start a session.")));
  }, [navigation, scope, sessionCapability]);

  return (
    <div className="lens-projects-dashboard">
      <div className="lens-projects-dashboard-inner">
        {scope.kind === "home" ? (
          <HomeHero projects={projects} actions={actions} />
        ) : (
          <ProjectHero
            autoEdit={editRequested}
            detail={projectDetail}
            fallbackName={selectedProject?.name ?? "Project"}
            statusDigest={statusDigest}
            onEditConsumed={() => updateSurfaceParams({ edit: "" })}
            onHome={() => openDashboardScope(null)}
            onNewSession={startNewSession}
            onOpenCodingMode={openCodingMode}
            onOpenConcierge={openConcierge}
            onOpenProjectWiki={openProjectWiki}
            codingModeAvailable={codingModeAvailable}
            onProjectUpdated={(project) =>
              setProjectDetail((current) =>
                current ? { ...current, project } : current,
              )
            }
          />
        )}

        {error ? <div className="lens-projects-error">{error}</div> : null}

        {scope.kind === "home" ? (
          <HomeCommandCenter
            actions={actions}
            actionsUnavailable={actionsUnavailable}
            dashboardWidgets={dashboardWidgets}
            onOpenProject={openDashboardScope}
            onOpenSession={openSession}
            projects={projects}
            session={contract.capabilities.session}
          />
        ) : null}

        {scope.kind === "project" && projectDetail ? (
          <RepoStrip
            folderInputRef={folderInputRef}
            resources={projectDetail.resources}
            onAttachFolder={() => void attachFolder()}
            onDetachFolder={(resourceId) => void detachFolder(resourceId)}
          />
        ) : null}

        {scope.kind === "project" ? (
          <ProjectDashboardTabs active={dashboardTab} onChange={setDashboardTab} />
        ) : null}

        {scope.kind === "project" && dashboardTab === "overview" ? (
          <>
            <section className="lens-projects-now" aria-labelledby="project-now-title">
              <div>
                <span className="lens-projects-kicker">NOW</span>
                <h2 id="project-now-title">
                  {statusDigest?.summary || "Project workspace"}
                </h2>
              </div>
              <span className="lens-projects-muted">
                {projectDetail?.sessions.length ?? 0} sessions · {scopedActions.length} actions
              </span>
            </section>
            <ProjectIntegrationArea
              integrations={projectIntegrations}
              projectId={scope.projectId}
              expanded={expandedBento}
              selectedActionId={selectedActionId}
              selectedThreadId={selectedThreadId}
              onSelectAction={setSelectedActionId}
              onSelectThread={setSelectedThreadId}
              onToggle={(id) =>
                setExpandedBento((current) => toggleProjectBento(current, id))
              }
              onNavigate={(target) =>
                navigation.to({
                  kind: "extension-surface",
                  extensionId: target.extensionId,
                  extensionSurfaceId: target.surfaceId,
                  params: target.params,
                })
              }
            />
            <section className="lens-projects-reference-grid">
              <article>
                <span className="lens-projects-kicker">TRACKERS</span>
                <h3>Project signals</h3>
                <p>Plan, issue, and external tracker links stay scoped to this project.</p>
              </article>
              <article>
                <span className="lens-projects-kicker">REPOS</span>
                <h3>
                  {projectDetail?.resources.filter(isWorkspaceResource).length ?? 0} linked workspaces
                </h3>
                <p>Repository and folder trust remains controlled by Projects.</p>
              </article>
            </section>
          </>
        ) : null}

        {scope.kind === "project" && dashboardTab === "overview" ? (
          <WidgetHost
          actions={scopedActions}
          dashboardWidgets={dashboardWidgets}
          detail={projectDetail}
          layout={layout.filter((item) => item.widgetId === "activity")}
          layoutStatus={layoutStatus}
          onHeight={(widgetId, height) =>
            updateLayout((current) => setDashboardWidgetHeight(current, widgetId, height))
          }
          onOpenProject={openDashboardScope}
          onOpenSession={openSession}
          onReorder={(widgetId, targetId) =>
            updateLayout((current) => moveDashboardWidgetTo(current, widgetId, targetId))
          }
          onToggleSpan={(widgetId) =>
            updateLayout((current) => toggleDashboardWidgetSpan(current, widgetId))
          }
          projects={projects}
          scope={scope}
          session={contract.capabilities.session}
          />
        ) : null}

        {scope.kind === "project" && dashboardTab === "metrics" ? (
          <ProjectMetrics detail={projectDetail} />
        ) : null}

        {scope.kind === "project" && nerveRoot ? (
          <NerveCenterStrip
            nerveRoot={nerveRoot}
            onOpenFolder={() => {
              openProjectWorkspaceFolder(scope.projectId).catch((err) =>
                setError(errorMessage(err, "Could not open the nerve center folder.")),
              );
            }}
          />
        ) : null}
      </div>
    </div>
  );
}

function HomeCommandCenter({
  actions,
  actionsUnavailable,
  dashboardWidgets,
  onOpenProject,
  onOpenSession,
  projects,
  session,
}: {
  actions: PersistedActionItem[];
  actionsUnavailable: boolean;
  dashboardWidgets: DashboardWidgetEntry[];
  onOpenProject(projectId: string): void;
  onOpenSession(sessionId: string, title?: string): void;
  projects: ProjectMeta[];
  session: DashboardSessionCapability;
}) {
  const [query, setQuery] = useState("");
  const filteredProjects = projects.filter((project) =>
    project.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()),
  );
  const attention = actions
    .filter((item) => item.status !== "done" && item.status !== "cancelled")
    .filter(
      (item) =>
        item.status === "blocked" ||
        `${item.metadata?.waiting_on ?? ""}` === "user" ||
        !item.assignee?.id,
    )
    .sort((left, right) => right.updatedAt - left.updatedAt)
    .slice(0, 5);
  const fleet = dashboardWidgets.find((entry) => entry.widget.id === "fleet");
  const activity = dashboardWidgets.find((entry) => entry.widget.id === "activity");

  return (
    <div className="lens-projects-home-console">
      <label className="lens-projects-home-search">
        <span>Search projects</span>
        <input
          type="search"
          aria-label="Search projects"
          value={query}
          placeholder="Filter projects"
          onChange={(event) => setQuery(event.target.value)}
        />
      </label>

      <HomeConsolePanel title="Projects" meta={`${filteredProjects.length} shown`}>
        <div className="lens-projects-home-projects">
          {filteredProjects.map((project) => (
            <button
              key={project.id}
              type="button"
              data-testid="project-tile"
              onClick={() => onOpenProject(project.id)}
            >
              <span
                className="lens-projects-home-monogram"
                style={{ color: project.color || "var(--lens-text-secondary)" }}
              >
                {project.name.slice(0, 2).toLocaleUpperCase()}
              </span>
              <span className="lens-projects-home-project-name">{project.name}</span>
              <span>{project.session_count} sessions</span>
            </button>
          ))}
          {filteredProjects.length === 0 ? (
            <div className="lens-projects-home-empty">
              {projects.length === 0 ? "No projects yet." : "No projects match this filter."}
            </div>
          ) : null}
        </div>
      </HomeConsolePanel>

      <HomeConsolePanel
        title="Needs attention"
        meta="unassigned actions · blocked steps"
        tone="warning"
      >
        {actionsUnavailable ? (
          <div className="lens-projects-home-empty">
            Action status is unavailable without the desktop bridge.
          </div>
        ) : attention.length === 0 ? (
          <div className="lens-projects-home-empty">Nothing currently needs attention.</div>
        ) : (
          <div className="lens-projects-home-rows">
            {attention.map((item) => (
              <div key={item.id}>
                <span data-tone={item.status === "blocked" ? "warning" : "muted"}>
                  {item.status === "blocked" ? "Blocked" : "Unassigned"}
                </span>
                <strong>{item.title || item.description || "Untitled action"}</strong>
                <small>{item.project || "No project"}</small>
              </div>
            ))}
          </div>
        )}
      </HomeConsolePanel>

      <HomeConsolePanel title="Fleet status" meta="all projects · live projection">
        {fleet ? (
          <HomeWidgetProjection
            entry={fleet}
            actions={actions}
            onOpenProject={onOpenProject}
            onOpenSession={onOpenSession}
            projects={projects}
            session={session}
          />
        ) : (
          <div className="lens-projects-home-empty">Fleet projection unavailable.</div>
        )}
      </HomeConsolePanel>

      <HomeConsolePanel title="Aggregate metrics" meta="runtime-derived only">
        <div className="lens-projects-home-metrics">
          <div><span>Tokens · 24h</span><strong>—</strong><small>Not reported</small></div>
          <div><span>Tool calls</span><strong>—</strong><small>Not reported</small></div>
          <div><span>Context budget</span><strong>—</strong><small>No active budget feed</small></div>
        </div>
      </HomeConsolePanel>

      <HomeConsolePanel title="Recent activity" meta="across projects">
        {activity ? (
          <HomeWidgetProjection
            entry={activity}
            actions={actions}
            onOpenProject={onOpenProject}
            onOpenSession={onOpenSession}
            projects={projects}
            session={session}
          />
        ) : (
          <div className="lens-projects-home-empty">Activity projection unavailable.</div>
        )}
      </HomeConsolePanel>
    </div>
  );
}

function HomeConsolePanel({
  children,
  title,
  meta,
  tone = "default",
}: {
  children: ReactNode;
  title: string;
  meta: string;
  tone?: "default" | "warning";
}) {
  return (
    <section className="lens-projects-home-panel" data-tone={tone}>
      <header>
        <h2>{title}</h2>
        <span>{meta}</span>
      </header>
      {children}
    </section>
  );
}

function HomeWidgetProjection({
  entry,
  actions,
  onOpenProject,
  onOpenSession,
  projects,
  session,
}: {
  entry: DashboardWidgetEntry;
  actions: PersistedActionItem[];
  onOpenProject(projectId: string): void;
  onOpenSession(sessionId: string, title?: string): void;
  projects: ProjectMeta[];
  session: DashboardSessionCapability;
}) {
  const Render = entry.widget.Render;
  return (
    <Render
      actions={actions}
      detail={null}
      extension={entry.extension}
      onOpenProject={onOpenProject}
      onOpenSession={onOpenSession}
      projects={projects}
      scope={{ kind: "home" }}
      session={session}
      widget={entry.widget}
    />
  );
}

function ProjectDashboardTabs({
  active,
  onChange,
}: {
  active: ProjectDashboardTab;
  onChange(tab: ProjectDashboardTab): void;
}) {
  return (
    <div className="lens-projects-tabs" role="tablist" aria-label="Project dashboard">
      {(["overview", "metrics"] as const).map((tab) => (
        <button
          key={tab}
          type="button"
          role="tab"
          aria-selected={active === tab}
          onClick={() => onChange(tab)}
        >
          {tab === "overview" ? "Overview" : "Metrics"}
        </button>
      ))}
    </div>
  );
}

function ProjectMetrics({ detail }: { detail: ProjectDetail | null }) {
  const sessions = detail?.sessions ?? [];
  const totalTokens = sessions.reduce(
    (sum, session) => sum + (session.total_tokens ?? 0),
    0,
  );
  return (
    <section className="lens-projects-metrics" aria-label="Project metrics">
      <article>
        <span>Tokens</span>
        <strong>{totalTokens.toLocaleString()}</strong>
        <small>Across {sessions.length} project sessions</small>
      </article>
      <article>
        <span>Tool calls</span>
        <strong>—</strong>
        <small>Not reported by the current session projection</small>
      </article>
      <article>
        <span>Context budget</span>
        <strong>—</strong>
        <small>Shown when the active provider reports a budget</small>
      </article>
    </section>
  );
}

function ProjectIntegrationArea({
  integrations,
  projectId,
  expanded,
  selectedActionId,
  selectedThreadId,
  onSelectAction,
  onSelectThread,
  onToggle,
  onNavigate,
}: {
  integrations: readonly OwnedProjectIntegration[];
  projectId: string;
  expanded: ExpandedProjectBento;
  selectedActionId: string | null;
  selectedThreadId: string | null;
  onSelectAction(id: string): void;
  onSelectThread(id: string): void;
  onToggle(id: ProjectIntegrationId): void;
  onNavigate(target: ProjectIntegrationOpenTarget): void;
}) {
  const actionBoard = useProjectDependency(integrations, "action-board");
  const nexus = useProjectDependency(integrations, "nexus");
  return (
    <section className="lens-projects-integration-grid" aria-label="Project integrations">
      <ProjectIntegrationBento
        state={actionBoard}
        expanded={expanded === "action-board"}
        projectId={projectId}
        selectedId={selectedActionId}
        onSelect={onSelectAction}
        onToggle={() => onToggle("action-board")}
        onNavigate={onNavigate}
      />
      <ProjectIntegrationBento
        state={nexus}
        expanded={expanded === "nexus"}
        projectId={projectId}
        selectedId={selectedThreadId}
        onSelect={onSelectThread}
        onToggle={() => onToggle("nexus")}
        onNavigate={onNavigate}
      />
    </section>
  );
}

const READY_ACTIVATION: ProjectIntegrationActivationSnapshot = { status: "ready" };
const subscribeNever = () => () => undefined;
const readReadyActivation = () => READY_ACTIVATION;

function useProjectDependency(
  integrations: readonly OwnedProjectIntegration[],
  id: ProjectIntegrationId,
) {
  const owned = integrations.find(({ integration }) => integration.id === id);
  const activation = owned?.integration.activation;
  const snapshot = useSyncExternalStore(
    activation?.subscribe ?? subscribeNever,
    activation?.getSnapshot ?? readReadyActivation,
    activation?.getSnapshot ?? readReadyActivation,
  );
  useEffect(() => {
    if (snapshot.status === "idle") activation?.activate();
  }, [activation, snapshot.status]);
  const lifecycle: ProjectDependencyLifecycleState =
    snapshot.status === "error"
      ? {
          status: "error",
          message: snapshot.message,
          retry: () => activation?.retry(),
        }
      : { status: snapshot.status };
  return resolveProjectDependency(integrations, id, lifecycle);
}

function openProjectWikiSurface({
  contract,
  extensionId,
  fallbackOpenSurface,
  projectId,
}: {
  contract: ExtensionSurfaceRenderProps["contract"];
  extensionId: string;
  fallbackOpenSurface: OpenExtensionSurface;
  projectId: string;
}): string | null {
  const params: PaneParams = { projectId, kind: "plans" };
  const input: SurfaceOpenInput = {
    kind: "extension",
    extensionId,
    extensionSurfaceId: "project-wiki",
    params,
    placement: "tab",
    regionAffinity: "right",
    title: "Project Wiki",
  };
  if (contract.capabilities.layout.available) {
    return contract.capabilities.layout.openSurface(input);
  }
  return fallbackOpenSurface(extensionId, "project-wiki", params, {
    chrome: "inspector",
    slot: "right",
    title: "Project Wiki",
  });
}

function NerveCenterStrip({
  nerveRoot,
  onOpenFolder,
}: {
  nerveRoot: string;
  onOpenFolder: () => void;
}) {
  return (
    <section className="lens-projects-nerve">
      <span>Nerve center</span>
      <span className="lens-projects-nerve-path">{nerveRoot}</span>
      <span className="lens-projects-muted">
        shared by the fleet and every session's .internal
      </span>
      <Button size="sm" variant="ghost" onClick={onOpenFolder}>
        <FolderOpen className="lens-projects-button-icon" />
        Open folder
      </Button>
    </section>
  );
}

// The layout IPC hands back <nerve-center>/ui/dashboard.json; the strip wants
// the nerve-center root itself.
function nerveCenterRoot(layoutPath: string): string {
  return layoutPath.replace(/[\\/]ui[\\/]dashboard\.json$/, "");
}

// User-attached workspaces only. The backend also registers bookkeeping
// folders (the project nerve center, every session's .internal) as resources;
// same exclusion rule the backend uses in part_05.
function isWorkspaceResource(resource: ProjectDetail["resources"][number]): boolean {
  if (resource.kind !== "repo" && resource.kind !== "folder") return false;
  if (resource.role === "internal" || resource.role === "session_internal") {
    return false;
  }
  return resource.metadata?.lens_internal !== true;
}

function HomeHero({
  actions,
  projects,
}: {
  actions: PersistedActionItem[];
  projects: ProjectMeta[];
}) {
  const open = actions.filter(
    (item) => item.status !== "done" && item.status !== "cancelled",
  );
  const working = open.filter((item) => item.status === "in_progress").length;
  const waitingOnYou = open.filter(
    (item) => `${item.metadata?.waiting_on ?? ""}` === "user",
  ).length;
  const digest = [
    `${projects.length} ${projects.length === 1 ? "project" : "projects"}`,
    `${working} in progress`,
    `${open.length} open ${open.length === 1 ? "action" : "actions"}`,
    ...(waitingOnYou ? [`${waitingOnYou} waiting on you`] : []),
  ].join(" · ");
  return (
    <section className="lens-projects-greeting">
      <div className="lens-projects-kicker">Projects</div>
      <h1 className="lens-projects-title">Projects</h1>
      <p className="lens-projects-subtitle">{digest}</p>
    </section>
  );
}

function ProjectHero({
  autoEdit,
  detail,
  fallbackName,
  statusDigest,
  codingModeAvailable,
  onEditConsumed,
  onHome,
  onNewSession,
  onOpenCodingMode,
  onOpenConcierge,
  onOpenProjectWiki,
  onProjectUpdated,
}: {
  autoEdit: boolean;
  detail: ProjectDetail | null;
  fallbackName: string;
  statusDigest: ProjectStatusDigestResult | null;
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
  const [editing, setEditing] = useState(false);
  const [purpose, setPurpose] = useState("");
  const [instructions, setInstructions] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");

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

  return (
    <section className="lens-projects-hero" data-project="true">
      <span
        className="lens-projects-hero-dot"
        style={{ background: project?.color || "var(--lens-accent)" }}
      />
      <div className="u-min-w-0 u-flex-1">
        <h1 className="lens-projects-title">{project?.name ?? fallbackName}</h1>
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
        ) : (
          <p className="lens-projects-subtitle">
            {statusDigest?.summary ||
              project?.purpose ||
              project?.description ||
              "No project purpose recorded yet."}
          </p>
        )}
      </div>
      <div className="lens-projects-hero-actions">
        <Button size="sm" variant="outline" onClick={onHome}>
          All projects
        </Button>
        {project && !editing ? (
          <Button size="sm" variant="outline" onClick={beginEdit}>
            <Pencil className="lens-projects-button-icon" />
            Edit
          </Button>
        ) : null}
        <Button size="sm" variant="outline" onClick={onOpenConcierge}>
          <MessageSquarePlus className="lens-projects-button-icon" />
          Concierge
        </Button>
        <Button size="sm" variant="outline" onClick={onOpenProjectWiki}>
          <BookOpen className="lens-projects-button-icon" />
          Project Wiki
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={!codingModeAvailable}
          title={
            codingModeAvailable
              ? "Open Coding Mode for this project"
              : "Attach a repo or folder before opening Coding Mode"
          }
          onClick={onOpenCodingMode}
        >
          <Code2 className="lens-projects-button-icon" />
          Coding mode
        </Button>
        <Button size="sm" onClick={onNewSession}>
          <MessageSquarePlus className="lens-projects-button-icon" />
          New session
        </Button>
      </div>
    </section>
  );
}

function RepoStrip({
  folderInputRef,
  onAttachFolder,
  onDetachFolder,
  resources,
}: {
  folderInputRef: MutableRefObject<HTMLInputElement | null>;
  onAttachFolder: () => void;
  onDetachFolder: (resourceId: string) => void;
  resources: ProjectDetail["resources"];
}) {
  const workspaces = resources.filter(isWorkspaceResource);
  return (
    <section className="lens-projects-repo-strip">
      {workspaces.length ? (
        workspaces.map((workspace) => {
          const readOnly = /^(read[-_ ]?only|ro)$/i.test(
            workspace.trust_level || "",
          );
          return (
            <span key={workspace.id} className="lens-projects-repo-chip">
              <span className="lens-projects-repo-glyph">
                {workspace.kind === "repo" ? "⌥" : "▤"}
              </span>
              <span className="lens-projects-repo-name">
                {workspace.label || workspace.path || workspace.uri}
              </span>
              <span className="lens-projects-repo-role">
                {workspace.role || (workspace.kind === "repo" ? "repo" : "folder")}
              </span>
              <span
                className="lens-projects-trust"
                data-trust={readOnly ? "read-only" : "trusted"}
              >
                {readOnly ? "read-only" : "trusted"}
              </span>
              <button
                type="button"
                className="lens-projects-repo-remove"
                title={`Detach ${workspace.label || "folder"}`}
                aria-label={`Detach ${workspace.label || "folder"} from the project`}
                onClick={() => onDetachFolder(workspace.id)}
              >
                ×
              </button>
            </span>
          );
        })
      ) : (
        <span className="lens-projects-muted">No folders linked yet.</span>
      )}
      <button
        type="button"
        className="lens-projects-repo-chip lens-projects-repo-attach"
        onClick={onAttachFolder}
      >
        + attach folder
      </button>
      {/* Fallback picker when the native folder dialog is unavailable. */}
      <input
        ref={folderInputRef}
        type="file"
        className="u-hidden"
        // @ts-expect-error non-standard directory-picker attribute
        webkitdirectory=""
        aria-hidden="true"
        tabIndex={-1}
      />
    </section>
  );
}

function WidgetHost({
  actions,
  dashboardWidgets,
  detail,
  layout,
  layoutStatus,
  onHeight,
  onOpenProject,
  onOpenSession,
  onReorder,
  onToggleSpan,
  projects,
  scope,
  session,
}: {
  actions: PersistedActionItem[];
  dashboardWidgets: DashboardWidgetEntry[];
  detail: ProjectDetail | null;
  layout: DashboardLayoutItem[];
  layoutStatus: string;
  onHeight: (widgetId: DashboardWidgetId, height: number) => void;
  onOpenProject: (projectId: string) => void;
  onOpenSession: (sessionId: string, title?: string) => void;
  onReorder: (widgetId: DashboardWidgetId, targetId: DashboardWidgetId) => void;
  onToggleSpan: (widgetId: DashboardWidgetId) => void;
  projects: ProjectMeta[];
  scope: DashboardScope;
  session: DashboardSessionCapability;
}) {
  const [draggedWidget, setDraggedWidget] = useState<DashboardWidgetId | null>(null);
  const [dragOverWidget, setDragOverWidget] = useState<DashboardWidgetId | null>(null);
  const widgetsById = useMemo(
    () => new Map(dashboardWidgets.map((entry) => [entry.widget.id, entry])),
    [dashboardWidgets],
  );
  return (
    <div className="lens-projects-widget-host">
      {layoutStatus ? (
        <div className="lens-projects-layout-status">{layoutStatus}</div>
      ) : null}
      <section className="lens-projects-widget-grid">
        {layout.map((item) => {
          const widgetEntry = widgetsById.get(item.widgetId) ?? null;
          const widget = widgetEntry?.widget ?? fallbackWidget(item.widgetId);
          return (
            <article
              key={item.widgetId}
              className="lens-projects-widget"
              data-drag-over={dragOverWidget === item.widgetId ? "true" : "false"}
              data-dragging={draggedWidget === item.widgetId ? "true" : "false"}
              data-span={item.span}
              draggable
              onDragOver={(event) => {
                event.preventDefault();
                event.dataTransfer.dropEffect = "move";
              }}
              onDragEnter={() => {
                if (draggedWidget && draggedWidget !== item.widgetId) {
                  setDragOverWidget(item.widgetId);
                }
              }}
              onDragStart={(event) => {
                const target = event.target as HTMLElement | null;
                if (!target?.closest("[data-dashboard-drag-handle='true']")) {
                  event.preventDefault();
                  return;
                }
                setDraggedWidget(item.widgetId);
                event.dataTransfer.effectAllowed = "move";
                event.dataTransfer.setData("text/plain", item.widgetId);
              }}
              onDrop={(event) => {
                event.preventDefault();
                const dropped = event.dataTransfer.getData("text/plain") as DashboardWidgetId;
                if (dropped) onReorder(dropped, item.widgetId);
                setDraggedWidget(null);
                setDragOverWidget(null);
              }}
              onDragEnd={() => {
                setDraggedWidget(null);
                setDragOverWidget(null);
              }}
              onPointerUp={(event) => {
                // The widget resizes via native CSS `resize: vertical`; the
                // browser writes an inline height while dragging the corner.
                // Persist it into the layout once the pointer lifts.
                const inline = Number.parseInt(
                  event.currentTarget.style.height || "",
                  10,
                );
                if (Number.isFinite(inline) && inline !== (item.height ?? 0)) {
                  onHeight(item.widgetId, inline);
                }
              }}
              style={item.height ? { height: `${item.height}px` } : undefined}
            >
              <WidgetHeader
                item={item}
                widget={widget}
                onToggleSpan={onToggleSpan}
              />
              <WidgetBody
                actions={actions}
                detail={detail}
                entry={widgetEntry}
                fallbackWidget={widget}
                onOpenProject={onOpenProject}
                onOpenSession={onOpenSession}
                projects={projects}
                scope={scope}
                session={session}
              />
            </article>
          );
        })}
      </section>
    </div>
  );
}

function WidgetHeader({
  item,
  onToggleSpan,
  widget,
}: {
  item: DashboardLayoutItem;
  onToggleSpan: (widgetId: DashboardWidgetId) => void;
  widget: ProjectDashboardWidgetContribution;
}) {
  const Icon = widget.Icon ?? FolderKanban;
  return (
    <div className="lens-projects-widget-header">
      <span
        className="lens-projects-grip-handle"
        data-dashboard-drag-handle="true"
        title="Drag to reorder"
      >
        <GripVertical className="lens-projects-grip" />
      </span>
      <Icon className="lens-projects-widget-icon" />
      <h2 className="lens-projects-widget-title">{widget.title}</h2>
      <div className="lens-projects-widget-controls">
        <Button
          type="button"
          variant="ghost"
          size="xs"
          title="Toggle half / full width"
          onClick={() => onToggleSpan(item.widgetId)}
        >
          <Maximize2 className="lens-projects-button-icon" />
          {item.span === "full" ? "Half" : "Full"}
        </Button>
      </div>
    </div>
  );
}

function WidgetBody({
  actions,
  detail,
  entry,
  fallbackWidget,
  onOpenProject,
  onOpenSession,
  projects,
  scope,
  session,
}: {
  actions: PersistedActionItem[];
  detail: ProjectDetail | null;
  entry: DashboardWidgetEntry | null;
  fallbackWidget: ProjectDashboardWidgetContribution;
  onOpenProject: (projectId: string) => void;
  onOpenSession: (sessionId: string, title?: string) => void;
  projects: ProjectMeta[];
  scope: DashboardScope;
  session: DashboardSessionCapability;
}) {
  const widget = entry?.widget ?? fallbackWidget;
  const Render =
    entry && entry.extension.status !== "installed" && widget.DisabledRender
      ? widget.DisabledRender
      : widget.Render;
  const extension = entry?.extension ?? unavailableWidgetExtension;
  return (
    <Render
      actions={actions}
      detail={detail}
      extension={extension}
      onOpenProject={onOpenProject}
      onOpenSession={onOpenSession}
      projects={projects}
      scope={scope}
      session={session}
      widget={widget}
    />
  );
}

const unavailableWidgetExtension: RegisteredExtension = {
  id: "lens.unavailable-widget",
  name: "Unavailable widget",
  description: "Fallback extension record for unavailable dashboard widgets.",
  status: "planned",
  Icon: FolderKanban,
  chips: [],
  commands: [],
  dashboardWidgets: [],
  dockItems: [],
  modals: [],
  projectIntegrations: [],
  rail: [],
  surfaces: [],
  toasts: [],
  views: [],
  async dispose() {},
};

function fallbackWidget(widgetId: DashboardWidgetId): ProjectDashboardWidgetContribution {
  const title = widgetId === "actions" ? "Actions" : "Unavailable widget";
  const Icon = widgetId === "actions" ? ListTodo : FolderKanban;
  return {
    id: widgetId,
    title,
    defaultSpan: "half",
    Icon,
    Render: UnavailableDashboardWidget,
  };
}

function UnavailableDashboardWidget({
  widget,
}: ProjectDashboardWidgetRenderProps) {
  const message =
    widget.id === "actions"
      ? "Enable the Action Board extension to show tickets in this dashboard."
      : "This dashboard widget is not available.";
  return <div className="lens-projects-empty">{message}</div>;
}

function errorMessage(error: unknown, fallback: string) {
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}

function readClosedWikiProjects(): Record<string, boolean> {
  const raw = dashboardStorage.readJson<unknown>(CLOSED_WIKI_PROJECTS_KEY, {});
  const record = surfaceRecord(raw);
  const closed: Record<string, boolean> = {};
  for (const [projectId, value] of Object.entries(record ?? {})) {
    if (typeof value === "boolean") closed[projectId] = value;
  }
  return closed;
}

function clearClosedWikiProject(projectId: string): void {
  const closed = readClosedWikiProjects();
  if (!closed[projectId]) return;
  const next = { ...closed };
  delete next[projectId];
  dashboardStorage.writeJson(CLOSED_WIKI_PROJECTS_KEY, next);
}

function surfaceRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}
