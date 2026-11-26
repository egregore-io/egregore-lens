import {
  BoardGestureRefused,
  boardIntentCurrent,
  captureBoardIntent,
  dispatchBoardGesture,
  isDone,
  isOpen as isOpenTicket,
  reportBoardGesture,
  useActionColumnScopes,
  type BoardIntent,
} from "./actionBoardColumns";
import { useFilteredActionItems } from "./useBoardFilter";
import "./action-board.css";
import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { CircleDot, Columns3, CalendarDays, Layers, List, ListTree, Lock, Plus, Search, User } from "lucide-react";
import { cn } from "@/lib/utils";
import { Input } from "@/ui/design/primitives";
import { SectionHeaderCount } from "@/ui/design/patterns";
import type {
  ExtensionHeaderControlsProps,
  ExtensionSurfaceRenderProps,
  ProjectIntegrationProjectViewProps,
} from "@/ports";
import { TASK_DISCUSSION_RESOLVER_ID, taskDiscussionRefs } from "@/ports/extensions/taskDiscussionTarget";
import {
  TaskDiscussionSummaries,
  getMessages,
  listProjects,
  useLayoutMax,
  useOpenTaskTabOptional,
  type ProjectMeta,
  type RestoredMessage,
} from "@/ui/extensions/host";
import { CaptureIncompleteError, createActionPatchesWithAssistant, createAssistantItems } from "./actionBoardAssistant";
import {
  EMPTY_DRAFT,
  countedItems,
  actionDisplayTitle,
  filterTitle,
  getActionBoardRouteState,
  normalizeActionItem,
  taskChildren,
  storyProgress,
  taskPath,
  parseActionText,
  projectTracks,
  type ActionFilter,
  type ActionItem,
  type ActionSource,
  type ActionStatus,
  type ActionTrackTab,
  type ActionView,
  type CaptureMode,
  type DraftAction,
} from "./actionBoardModel";
import {
  backendRefusalText,
  commentThreadsBlockingDelete,
  createMemoryBoardScope,
  deleteActionBoardItem,
  cachedItemScope,
  globalActionBoardSelection,
  hideActionBoardDetail,
  projectTabBoardScope,
  readActionBoardAssistantSessionId,
  createActionBoardItem,
  currentBoardVisit,
  gestureVisit,
  isBoardVisitCurrent,
  saveActionBoardItem,
  updateActionBoardItem,
  usePersistentActionItems,
  useActionBoardTask,
  useActionBoardTracks,
  useRevealActionBoardDetail,
  writeActionBoardAssistantSessionId,
  type ActionBoardInstanceScope,
  type ActionBoardSelection,
  type BoardVisit,
} from "./actionBoardStore";
import type { ActionTrack } from "@/runtime/types/projects";
import type { PersistedActionItem } from "@/ui/extensions/host";
import {
  ActionBoardTrackBar,
  ActionBoardTrackHeader,
  ActionBoardTrackOverview,
} from "./ActionBoardTracks";
import { revealBlock } from "./ActionBoardExpand";
import { ActionBoardAssistantBar } from "./ActionBoardAssistantBar";
import { ActionBoardProjectsView } from "./ActionBoardProjectsView";
import {
  draftConflicts,
  markDraftSaved,
  editDraft,
  beginDraftSave,
  isDraftDirty,
  reconcileDraftEditor,
  settleDraftSave,
  takeOtherDraftValue,
} from "./actionBoardDraft";
import { useActionBoardDraft } from "./useActionBoardDraft";
import { ActionDetail, type ActionDeleteState, type ActionDetailPlacement } from "./ActionBoardDetail";
import {
  CalendarProjection,
  EmptyActionBoard,
  KanbanBoard,
  TickTickActionList,
} from "./ActionBoardViews";
import { ActionBoardList, listGrouping, type ListGrouping } from "./ActionBoardList";
export { listGrouping };
import { ActionBoardTicketPopupHost } from "./ActionBoardTicketPopup";
import { hasTicketPopupHost, isTicketTabKept, keepTicketTabOpen, openTicketPopup, publishTicketOpenCue, useOpenTicket } from "./actionBoardTicketOpen";
import { TicketFrameControls } from "./actionBoardTicketHeader";
import { useSurfaceFramePlacement } from "@/ui/workbench/frame/surfaceHeader";
import { useTicketOpenCue } from "./actionBoardTicketCue";

// Read at call time, so importing this module touches no store export.
const backendText = (error: unknown) => backendRefusalText(error);

/** The tab to show: a track that no longer exists falls back to All tasks. */
/** A control's intent as it opens now: this visit, the ticket's project and the ticket. */
const NOOP = () => undefined;

function openedIntentFor(item: Pick<ActionItem, "id" | "egregoreProjectId">): BoardIntent {
  return captureBoardIntent(item.egregoreProjectId || "", item.id);
}

function resolveTrackTab(tab: ActionTrackTab, tracks: readonly ActionTrack[]): ActionTrackTab {
  if (tab === "overview" || tab === "none" || tab === "all") return tab;
  return tracks.some((track) => track.id === tab) ? tab : "all";
}

/**
 * One board instance's host: where its route lives and how it is written,
 * its own selection, how it shows the detail, and an optional locked project
 * (the project tab). The global surface passes its pane params, the global
 * selection and its companion opener, exactly as before.
 */
type ActionBoardInstance = {
  params: Record<string, unknown>;
  setParams(patch: Record<string, unknown>): void;
  selection: ActionBoardSelection;
  openDetail(): void;
  tabDetail?: { open: boolean; close(): void };
  lockedProject: LockedProject | null;
};

type LockedProject = Readonly<{ id: string; name: string }>;

/**
 * The route a board instance shows. A locked board always shows its project
 * and never the Projects view (which spans every project).
 */
function boardRoute(params: Record<string, unknown>, lockedProject: LockedProject | null) {
  const route = getActionBoardRouteState(params);
  if (lockedProject) {
    return {
      ...route,
      view: route.view === "projects" ? ("list" as ActionView) : route.view,
      routeProjectId: lockedProject.id,
      routeProject: lockedProject.name,
    };
  }
  // The Projects view spans every project: a project left in the route does
  // not scope it.
  return route.view === "projects" ? { ...route, routeProjectId: "", routeProject: "" } : route;
}

/** The global Action Board surface (main region): its pane params, the global selection and its detail companion. */
export function ActionBoardSurface({
  contract,
  pane,
  updateParams,
}: ExtensionSurfaceRenderProps) {
  const revealActionBoardDetail = useRevealActionBoardDetail();
  const { setSlotOpen } = useLayoutMax();
  const initialSidePolicyAppliedRef = useRef(false);
  const surfaceParams = contract.params ?? pane.params ?? {};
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
  const detailRequested = surfaceParams.detail === "1";
  const requestedTaskRef = typeof surfaceParams.taskRef === "string" ? surfaceParams.taskRef : null;

  useEffect(() => {
    if (initialSidePolicyAppliedRef.current) return;
    initialSidePolicyAppliedRef.current = true;
    if (!detailRequested && !requestedTaskRef) setSlotOpen("right", false);
  }, [detailRequested, requestedTaskRef, setSlotOpen]);

  // Deep links (e.g. the dashboard Actions widget) open the board with
  // detail=1: the board mounts first, then reveals its companion — the
  // detail can never appear without the board.
  useEffect(() => {
    if (!detailRequested) return;
    revealActionBoardDetail();
    updateSurfaceParams({ detail: "" });
  }, [detailRequested, revealActionBoardDetail, updateSurfaceParams]);

  return (
    <ActionBoard
      params={surfaceParams}
      setParams={updateSurfaceParams}
      selection={globalActionBoardSelection}
      openDetail={revealActionBoardDetail}
      lockedProject={null}
    />
  );
}

function ActionBoard({ params, setParams, selection, openDetail, lockedProject, tabDetail }: ActionBoardInstance) {
  const [items, setItems] = usePersistentActionItems();
  // The items as last rendered, for a write that patches one of them.
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const [selectedId, setSelectedId] = useState<string | null>(() => selection.read());

  const [captureMode, setCaptureMode] = useState<CaptureMode>("idle");
  // The header's New: a fresh token in the route opens the New action chooser once.
  const composeSeen = useRef(params.compose);
  useEffect(() => {
    if (!params.compose || params.compose === composeSeen.current) return;
    composeSeen.current = params.compose;
    setCaptureMode("chooser");
  }, [params.compose]);
  const [assistantError, setAssistantError] = useState<string | null>(null);
  const [assistantRunning, setAssistantRunning] = useState(false);
  const [assistantSessionId, setAssistantSessionId] = useState<string | null>(
    () => readActionBoardAssistantSessionId(),
  );
  const [assistantMessages, setAssistantMessages] = useState<RestoredMessage[]>(
    [],
  );
  const [projects, setProjects] = useState<ProjectMeta[]>([]);
  const updateSurfaceParams = setParams;
  const route = boardRoute(params, lockedProject);
  const { filter, routeProject, routeProjectId, routeTrack, search, view } = route;
  // A project tab is that project's board (its own columns); "No project" is the loose tickets' board; otherwise the global board.
  const boardScope = routeProjectId ? routeProjectId : filter === "noproject" ? "" : null;
  // The Projects view reads every project's tracks (the store's one read).
  const projectsView = view === "projects";
  // Every board the tickets and projects are on: the filters, the counts and the assistant read their columns (C37).
  useActionColumnScopes(useMemo(() => [...items.map((item) => item.egregoreProjectId || ""), ...projects.map((project) => project.id), ""], [items, projects]));
  const tracksApi = useActionBoardTracks(Boolean(routeProjectId) || projectsView);
  const tracksOfProject = useMemo(
    () => (routeProjectId ? projectTracks(tracksApi.tracks, routeProjectId) : []),
    [routeProjectId, tracksApi.tracks],
  );
  const trackTab = resolveTrackTab(routeTrack, tracksOfProject);
  const currentTrack = tracksOfProject.find((track) => track.id === trackTab) ?? null;
  const projectItems = useMemo(
    () => (routeProjectId ? items.filter((item) => item.egregoreProjectId === routeProjectId) : []),
    [items, routeProjectId],
  );
  const [trackNotice, setTrackNotice] = useState<string | null>(null);
  const [trackError, setTrackError] = useState<string | null>(null);
  useEffect(() => {
    setTrackNotice(null);
    setTrackError(null);
  }, [routeProjectId]);
  const selectTrackTab = useCallback(
    (tab: ActionTrackTab) => {
      setTrackError(null);
      updateSurfaceParams({ track: tab });
    },
    [updateSurfaceParams],
  );
  // Track writes answer late. Each callback is bound to the project shown
  // when it was handed out, and is dropped once another project is shown, so
  // a late answer never moves the route or speaks for the wrong project.
  const shownProjectRef = useRef(routeProjectId);
  shownProjectRef.current = routeProjectId;
  const trackCallbacks = useMemo(() => {
    const projectId = routeProjectId;
    const shown = () => shownProjectRef.current === projectId;
    return {
      select: (tab: ActionTrackTab) => {
        if (shown()) selectTrackTab(tab);
      },
      notice: (text: string | null) => {
        if (shown()) setTrackNotice(text);
      },
      error: (text: string | null) => {
        if (shown()) setTrackError(text);
      },
    };
  }, [routeProjectId, selectTrackTab]);

  useEffect(() => {
    let cancelled = false;
    // The projects the assistant names belong to the visit they were read on.
    const readOn = captureBoardIntent("", "").visit;
    listProjects()
      .then((result) => {
        if (cancelled) return;
        setProjects(result.projects);
        projectsVisit.current = readOn;
      })
      .catch((error: unknown) => {
        console.warn("Could not load projects for Action Board", error);
        if (cancelled) return;
        setProjects([]);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const refresh = () => setSelectedId(selection.read());
    refresh();
    return selection.subscribe(refresh);
  }, [selection]);

  const refreshAssistantHistory = useCallback(
    async (sessionId = assistantSessionId) => {
      if (!sessionId) {
        setAssistantMessages([]);
        return;
      }
      const messages = await getMessages(sessionId).catch(
        () => [] as RestoredMessage[],
      );
      setAssistantMessages(messages);
    },
    [assistantSessionId],
  );

  useEffect(() => {
    void refreshAssistantHistory();
  }, [refreshAssistantHistory]);

  // Filters that read kinds run again when the boards' columns land (C37).
  const filteredItems = useFilteredActionItems(items, { filter, routeProject, routeProjectId, search, track: trackTab });

  const selectAction = useCallback(
    (id: string) => {
      setSelectedId(id);
      selection.write(id);
    },
    [selection],
  );

  const openActionDetail = useCallback(
    (id: string) => {
      setSelectedId(id);
      selection.write(id);
      openDetail();
    },
    [openDetail, selection],
  );

  // Resolve a discussion deep link against this board's persisted actions.
  const requestedTaskId = !lockedProject && params.taskRef
    ? items.find((item) => item.ref === params.taskRef)?.id
    : undefined;
  const lastOpenedParams = useRef<Record<string, unknown> | null>(null);
  useEffect(() => {
    if (!requestedTaskId || lastOpenedParams.current === params) return;
    lastOpenedParams.current = params;
    openActionDetail(requestedTaskId);
  }, [requestedTaskId, params, openActionDetail]);

  // A locked board's new tasks belong to its project (otherwise they would
  // vanish from the board they were created on).
  const projectDefaults = useMemo<Partial<DraftAction>>(
    () => (lockedProject ? { egregoreProjectId: lockedProject.id, project: lockedProject.name } : {}),
    [lockedProject],
  );


  // Quick create ("New action", the empty board's create, the capture bar's
  // manual entry): it carries the intent of the board as DISPLAYED (its
  // visit and scope), and the ticket is created through the one dispatch and
  // that visit's create door; the detail opens on what the store accepted. A
  // refusal leaves no row and is said in the bar (board feature successor).
  const createAction = useCallback(
    (intent: BoardIntent, source: ActionSource = "lens", patch: Partial<DraftAction> = {}) => {
      const now = Date.now();
      const action = {
        ...EMPTY_DRAFT,
        ...patch,
        ...projectDefaults,
        id: `action-${now}`,
        title:
          patch.title?.trim() || "",
        source,
        // No literal "todo": an absent status is the board's own start column (the store applies it).
        status: patch.status || "",
        createdAt: now,
        updatedAt: now,
        metadata: {},
      } as PersistedActionItem;
      setCaptureMode("idle");
      setAssistantError(null);
      const pending = dispatchBoardGesture(intent, () => {
        const visit = gestureVisit(intent);
        return createActionBoardItem(action, visit.door, visit);
      }).then((created) => {
        if (boardIntentCurrent(intent)) openActionDetail(created.id);
      });
      reportBoardGesture(intent, pending, setAssistantError, backendRefusalText);
    },
    [openActionDetail, projectDefaults],
  );

  // A subtask under a story: its story's project and board, starting where
  // the store starts new tickets (no status: the store chooses); the story's
  // detail stays as it is. It carries the intent taken when "Add subtask"
  // OPENED, and goes through the dispatch: sent through that visit's create
  // door only while the intent stands, shown once the store accepted it; a
  // refusal rejects (the board says why) and leaves no row.
  const createSubtask = createStorySubtask;

  // The unresolved remainder of a capture that stopped part way (see
  // createAssistantItems), with the visit AND the board scope it belongs to:
  // it is retried only on that same visit and scope (the same project, on the
  // global board too), never sent to another runtime or project.
  const pendingCapture = useRef<{ text: string; scope: string; remaining: Partial<DraftAction>[]; visit: BoardVisit } | null>(null);
  // The assistant's context (session, messages, the projects it names) with
  // the visit it was obtained on: a capture on another visit never carries it.
  const assistantVisit = useRef<number>(captureBoardIntent("", "").visit);
  const projectsVisit = useRef<number>(captureBoardIntent("", "").visit);
  const captureScope = [lockedProject?.id ?? "", routeProjectId ?? "", String(filter)].join("\u0000");
  const createActionsFromAssistant = useCallback(
    async (submittedText: string) => {
      const text = submittedText.trim();
      if (!text) return;
      setAssistantError(null);
      setAssistantRunning(true);
      // An assistant capture STARTS at its submit, for a NEW text-only request
      // (Bob: the same request submitted on B is planned afresh on B): its
      // visit and board scope are taken here, once, and held end to end. It
      // never carries A's session, messages or projects, nor A's remainder,
      // into B, nor a P1 remainder into P2; it never writes, caches or opens
      // anything for another visit (board successor 2, Bob 2026-11-24).
      const visit = currentBoardVisit();
      const scope = captureScope;
      try {
        if (!visit) throw new Error("The Action Board is not available in this window.");
        // A capture that stopped part way retries only its unresolved
        // remainder (same text, same visit, same scope): the committed tickets
        // are never created again, and another visit or scope plans afresh.
        const stopped = pendingCapture.current;
        const unresolved = stopped?.text === text && stopped.scope === scope && isBoardVisitCurrent(stopped.visit)
          ? stopped.remaining
          : null;
        if (stopped && !unresolved) pendingCapture.current = null;
        let actions = unresolved;
        if (!actions) {
          const sameVisit = assistantVisit.current === visit.generation;
          // The projects the plan names are this visit's: re-read once on another visit.
          let planProjects = projects;
          if (projectsVisit.current !== visit.generation) {
            planProjects = (await listProjects().catch(() => ({ projects: [] as ProjectMeta[] }))).projects;
            if (!isBoardVisitCurrent(visit)) throw new Error("Lens switched runtime during the capture; nothing was created.");
          }
          const patches = await createActionPatchesWithAssistant({
            assistantMessages: sameVisit ? assistantMessages : [],
            assistantSessionId: sameVisit ? assistantSessionId : null,
            filter,
            projects: planProjects,
            text,
          });
          if (!isBoardVisitCurrent(visit)) throw new Error("Lens switched runtime during the capture; nothing was created.");
          writeActionBoardAssistantSessionId(patches.sessionId);
          assistantVisit.current = visit.generation;
          setAssistantSessionId(patches.sessionId);
          setAssistantMessages(patches.messages);
          actions = patches.actions;
        }
        // Through the store's create door, not an optimistic row: the store
        // decides the status (an absent one is its project's start column) and
        // a refusal leaves no ticket, keeps the capture open and says why.
        const created = await createAssistantItems(actions, projectDefaults, createActionBoardItem, Date.now(), visit);
        pendingCapture.current = null;
        if (!isBoardVisitCurrent(visit)) return;
        if (created[0]) openActionDetail(created[0].id);
        setCaptureMode("idle");
      } catch (error) {
        if (error instanceof CaptureIncompleteError) {
          pendingCapture.current = error.remaining.length && visit ? { text, scope, remaining: error.remaining, visit } : null;
          const done = error.committed.length ? `${error.committed.length} created; ` : "";
          if (!isBoardVisitCurrent(visit)) return;
          setAssistantError(`${done}${error.message}`);
          setCaptureMode("aided");
          return;
        }
        const message =
          error instanceof Error
            ? error.message
            : "Action Board assistant failed.";
        if (visit && !isBoardVisitCurrent(visit)) return;
        setAssistantError(message);
        setCaptureMode("aided");
      } finally {
        setAssistantRunning(false);
      }
    },
    [
      assistantMessages,
      assistantSessionId,
      captureScope,
      filter,
      openActionDetail,
      projectDefaults,
      projects,
      setItems,
    ],
  );

  // A move to another column (drag and drop, Mark done, Reopen, a card's
  // status chip, the Projects outline) is a status write of the item's own
  // board. It carries the intent of the control DISPLAYED (its visit, scope
  // and item) and goes through the one dispatch: sent through that visit's
  // update door only while the intent stands and the ticket is still on the
  // board; applied once the store accepted it, and never after a later delete
  // of the ticket (the store's tombstone); a refusal leaves the ticket where
  // it was and rejects so the board says why: never a phantom move.
  const moveAction = useCallback(
    (id: string, status: ActionStatus, intent: BoardIntent): Promise<void> =>
      dispatchBoardGesture(intent, () => {
        const visit = gestureVisit(intent);
        const item = itemsRef.current.find((candidate) => candidate.id === id)!;
        const now = Date.now();
        const patch: Partial<PersistedActionItem> = {
          status,
          completedAt:
            isDone({ status, egregoreProjectId: item.egregoreProjectId }) ? (item.completedAt ?? now) : null,
          updatedAt: now,
        };
        return updateActionBoardItem(id, patch, visit).then(() => undefined);
      }, {
        // The ticket is resolved NOW against the opening intent (menu, drag, row): moved or gone: refused.
        currentScope: () => (itemsRef.current.some((candidate) => candidate.id === id) ? cachedItemScope(id) : null),
      }),
    [],
  );

  // The board as DISPLAYED (this render's visit and scope): quick create carries it.
  const captureShown = captureBoardIntent(projectDefaults.egregoreProjectId || "", "");
  const regionId = useId();
  const openItem = tabDetail?.open ? projectItems.find((item) => item.id === selectedId) : null;
  // Rows and cards never expand in place (a click opens the rail or the
  // pop-up); the tab's own detail, where there is no rail, stands above the board.
  const rowOwnsDetail = false;
  const closeTabDetail = () => {
    tabDetail?.close();
    document.getElementById(`${regionId}-row-${selectedId}`)?.focus({ preventScroll: true });
  };
  const revealTabDetail = useCallback((node: HTMLElement | null) => {
    if (!node) return;
    node.focus({ preventScroll: true });
    const header = node.previousElementSibling;
    revealBlock(node, rowOwnsDetail && header instanceof HTMLElement ? header : node, false);
  }, [rowOwnsDetail]);
  const detail = openItem && (
    <section
      key={openItem.id}
      id={regionId}
      ref={revealTabDetail}
      className="lens-project-action-detail"
      aria-label={actionDisplayTitle(openItem)}
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        event.preventDefault();
        closeTabDetail();
      }}
    >
      <ActionBoardDetailPanel
        selection={selection}
        onClose={closeTabDetail}
        placement={rowOwnsDetail ? (view === "kanban" ? "card" : "list-row") : "page"}
      />
    </section>
  );
  const toggleDetail = (id: string) => {
    if (openItem?.id === id) closeTabDetail();
    else openActionDetail(id);
  };

  const summaryTasks = routeProjectId && trackTab === "overview" ? [] : projectsView ? items : filteredItems;

  // A click opens the ticket in the right rail (Ctrl or middle click: the
  // pop-up), never in place: its row or card stays collapsed, outlined as
  // the open one (Earl 2026-11-25). Where there is no rail (no workbench, a
  // ticket with no alias yet), the pop-up, else the board's own detail.
  const openTicket = useOpenTicket({
    items,
    onOpened: selectAction,
    fallback: (id) => {
      const ticket = items.find((item) => item.id === id);
      if (ticket && openTicketPopup(ticket)) return;
      if (tabDetail) toggleDetail(id);
      else openActionDetail(id);
    },
  });
  const grouping = listGrouping(params.group);

  return (
    <div
      className={cn(
        "lens-board-surface",
        "u-row u-min-h-0",
      )}
      style={lockedProject ? undefined : { height: "100%" }}
    >
      <main className="u-stack u-min-w-0 u-flex-1">
        <ActionBoardTicketPopupHost />
        <div className="u-min-h-0 u-flex-1">
          <section className="u-relative u-stack u-min-h-0" style={lockedProject ? undefined : { height: "100%" }}>
            {routeProjectId ? (
              <ActionBoardTrackBar
                key={routeProjectId}
                api={tracksApi}
                activeTab={trackTab}
                onSelectTab={trackCallbacks.select}
                projectId={routeProjectId}
                tracks={tracksOfProject}
                notice={trackNotice}
                error={trackError}
                onNotice={trackCallbacks.notice}
                onError={trackCallbacks.error}
              />
            ) : null}
            <div className={cn("lens-board-scroll", !lockedProject && "u-min-h-0 u-flex-1 u-scroll-y")}>
              {!rowOwnsDetail && detail}
              {routeProjectId && trackTab === "overview" ? (
                <ActionBoardTrackOverview
                  key={routeProjectId}
                  api={tracksApi}
                  items={projectItems}
                  projectId={routeProjectId}
                  projectName={routeProject}
                  tracks={tracksOfProject}
                  onSelectTab={trackCallbacks.select}
                  onNotice={trackCallbacks.notice}
                  onError={trackCallbacks.error}
                />
              ) : null}
              {currentTrack ? (
                <ActionBoardTrackHeader
                  key={currentTrack.id}
                  api={tracksApi}
                  items={projectItems}
                  projectName={routeProject}
                  track={currentTrack}
                  onError={trackCallbacks.error}
                  onDeleted={(text) => {
                    trackCallbacks.notice(text);
                    trackCallbacks.select("overview");
                  }}
                />
              ) : null}
              <TaskDiscussionSummaries tasks={summaryTasks}>
                {routeProjectId && trackTab === "overview" ? null : projectsView ? (
                  <ActionBoardProjectsView
                    items={items}
                    tracks={tracksApi.tracks}
                    tracksStatus={tracksApi.status}
                    filter={filter}
                    search={search}
                    selectedId={selectedId}
                    onMove={moveAction}
                    onSelect={openActionDetail}
                  />
                ) : filteredItems.length === 0 &&
                  routeProjectId &&
                  trackTab !== "all" ? (
                  <p className="lens-board-track-note lens-board-track-empty">
                    {trackTab === "none" ? "Every task in this project has a track." : "No tasks in this track yet."}
                  </p>
                ) : filteredItems.length === 0 ? (
                  <EmptyActionBoard
                    onCreate={() => createAction(captureShown)}
                    onCreateLinear={() => createAction(captureShown, "linear")}
                  />
                ) : view === "list" && !lockedProject ? (
                  // The global board keeps its list (the redesign is the project's tab, Earl 2026-11-25).
                  <TickTickActionList
                    items={filteredItems}
                    projects={projects}
                    selectedId={selectedId}
                    onSelect={openActionDetail}
                    onMove={moveAction}
                    scope={boardScope}
                    allItems={items}
                    onCreateSubtask={createSubtask}
                  />
                ) : view === "list" ? (
                  <ActionBoardList
                    items={filteredItems}
                    allItems={items}
                    scope={boardScope}
                    grouping={grouping}
                    tracks={tracksOfProject}
                    openId={selectedId}
                    onOpen={(id, target, from) => void openTicket(id, target, from)}
                    onMove={moveAction}
                  />
                ) : view === "kanban" ? (
                  <KanbanBoard
                    items={filteredItems}
                    selectedId={selectedId}
                    onOpenTicket={lockedProject ? (id, target, from) => void openTicket(id, target, from) : undefined}
                    onOpenDetail={toggleDetail}
                    onSelect={selectAction}
                    onMove={moveAction}
                    scope={boardScope}
                    onCreateSubtask={createSubtask}
                    allItems={items}
                  />
                ) : (
                  <CalendarProjection
                    items={filteredItems}
                    selectedId={selectedId}
                    onSelect={openActionDetail}
                  />
                )}
              </TaskDiscussionSummaries>
            </div>
            <ActionBoardAssistantBar
              assistantMessages={assistantMessages}
              assistantSessionId={assistantSessionId}
              error={assistantError}
              mode={captureMode}
              onModeChange={setCaptureMode}
              onManual={() =>
                createAction(captureShown, "lens", parseActionText("", filter, projects))
              }
              onRefreshHistory={refreshAssistantHistory}
              onSubmit={createActionsFromAssistant}
              running={assistantRunning}
            />
          </section>
        </div>
      </main>
    </div>
  );
}

export type ActionBoardViewToggle = Readonly<{
  id: ActionView;
  Icon: typeof List;
  label: string;
}>;

export const VIEW_TOGGLES: readonly ActionBoardViewToggle[] = [
  { id: "list", Icon: List, label: "List" },
  { id: "kanban", Icon: Columns3, label: "Board" },
  { id: "calendar", Icon: CalendarDays, label: "Calendar" },
  { id: "projects", Icon: ListTree, label: "Projects" },
];

/**
 * The board's view switch (the pane header, the project tab's toolbar and,
 * `compact`, the Overview panel's header: icons only, named "<label> view").
 */
export function ActionBoardViewToggles({
  toggles,
  view,
  onChoose,
  compact = false,
  disabledReasons,
  className,
}: {
  toggles: readonly ActionBoardViewToggle[];
  view: ActionView;
  onChoose(id: ActionView): void;
  compact?: boolean;
  disabledReasons?: Partial<Record<ActionView, string>>;
  className?: string;
}) {
  return (
    <div className={cn("lens-board-view-toggle-group u-row u-shrink-0", className)}>
      {toggles.map(({ id, Icon, label }) => {
        const reason = disabledReasons?.[id];
        const name = `${label} view`;
        const button = (
          <button
            key={id}
            type="button"
            disabled={Boolean(reason)}
            aria-pressed={view === id}
            {...(compact ? { "aria-label": name, title: reason ?? name } : {})}
            className="lens-board-view-btn"
            data-active={view === id ? "true" : "false"}
            onClick={() => onChoose(id)}
          >
            <Icon className="lens-board-rail-heading-glyph" {...(compact ? { "aria-hidden": true } : {})} />
            {compact ? null : label}
          </button>
        );
        return compact ? <span key={id} title={reason}>{button}</span> : button;
      })}
    </div>
  );
}

export function ActionBoardHeaderControls({
  contract,
  pane,
  updateParams,
}: ExtensionHeaderControlsProps) {
  const surfaceParams = contract?.params ?? pane.params ?? {};
  const writeParams = useCallback(
    (nextParams: Record<string, unknown>) => {
      if (contract?.capabilities.layout.available) {
        contract.actions.updateParams(nextParams);
      } else {
        updateParams(nextParams);
      }
    },
    [contract, updateParams],
  );
  return <ActionBoardControls params={surfaceParams} writeParams={writeParams} lockedProject={null} />;
}

const GROUPINGS: readonly { id: ListGrouping; Icon: typeof List; label: string }[] = [
  { id: "status", Icon: CircleDot, label: "Status" },
  { id: "assignee", Icon: User, label: "Assignee" },
  { id: "story", Icon: Layers, label: "Story" },
];

/** Title, count, search and view switcher of one board instance (the pane header, or the project tab's toolbar). */
function ActionBoardControls({
  params,
  writeParams,
  lockedProject,
}: {
  params: Record<string, unknown>;
  writeParams(nextParams: Record<string, unknown>): void;
  lockedProject: LockedProject | null;
}) {
  const [items] = usePersistentActionItems();
  const route = boardRoute(params, lockedProject);
  const { filter, routeProject, routeProjectId, routeTrack, search, view } = route;
  const { tracks } = useActionBoardTracks(Boolean(routeProjectId));
  const trackTab = resolveTrackTab(
    routeTrack,
    routeProjectId ? projectTracks(tracks, routeProjectId) : [],
  );
  // Filters that read kinds run again when the boards' columns land (C37).
  const filteredItems = useFilteredActionItems(items, { filter, routeProject, routeProjectId, search, track: trackTab });
  const grouping = listGrouping(params.group);
  const openCount = countedItems(filteredItems, items).filter((item) => isOpenTicket(item)).length;

  const setActionRoute = useCallback(
    (
      patch: Partial<{
        filter: ActionFilter;
        project: string;
        projectId: string;
        q: string;
        view: ActionView;
        group: ListGrouping;
      }>,
    ) => {
      // A locked board's route never carries its project: the lock does.
      const nextParams = lockedProject
        ? { filter, q: search, view, group: grouping, ...patch }
        : {
            filter,
            project: routeProject,
            projectId: routeProjectId,
            q: search,
            view,
            group: grouping,
            ...patch,
          };
      writeParams(nextParams);
    },
    [filter, grouping, lockedProject, routeProject, routeProjectId, search, view, writeParams],
  );
  const toggles = lockedProject ? VIEW_TOGGLES.filter((toggle) => toggle.id !== "projects") : VIEW_TOGGLES;

  return (
    <SectionHeaderCount
      className="lens-board-header-controls u-row u-flex-1 u-min-w-0 u-gap-3"
      style={lockedProject ? undefined : { height: "100%" }}
      leading={
        lockedProject ? (
          <Lock
            role="img"
            aria-label={`Scoped to ${lockedProject.name}`}
            className="lens-board-rail-heading-glyph u-shrink-0"
          />
        ) : (
          <List className="lens-board-rail-heading-glyph u-shrink-0" />
        )
      }
      title={routeProject || filterTitle(filter)}
      titleAs={lockedProject ? "h2" : "h1"}
      titleClassName="lens-board-header-title u-min-w-0 u-truncate"
      count={lockedProject ? `${openCount} open` : countedItems(filteredItems, items).length}
      countClassName="lens-board-header-count"
    >
      <div className="lens-board-search-wrap u-relative">
        <Search className="lens-board-search-icon" />
        <Input
          className="lens-board-search-input"
          placeholder="Search actions..."
          value={search}
          onChange={(event) => setActionRoute({ q: event.target.value })}
        />
      </div>
      {/* Grouping is the List's (Status, Assignee, Story). The Board is its columns:
          screen 10 draws the switch above the Board, but no mock-up draws swimlanes,
          so the Board deliberately has no Group switch rather than one that does nothing. */}
      {view === "list" && lockedProject ? (
        <div className="lens-board-group-seg u-row" role="group" aria-label="Group by">
          <span className="lens-board-group-seg-label">Group</span>
          {GROUPINGS.map(({ id, Icon, label }) => (
            <button key={id} type="button" className="lens-board-group-btn" aria-pressed={grouping === id}
              data-active={grouping === id ? "true" : "false"} title={`Group by ${label.toLowerCase()}`}
              onClick={() => setActionRoute({ group: id })}>
              <Icon aria-hidden="true" className="lens-board-rail-heading-glyph" />
              <span>{label}</span>
            </button>
          ))}
        </div>
      ) : null}
      <ActionBoardViewToggles
        toggles={toggles}
        view={view}
        onChoose={(id) =>
          // Projects spans every project, so choosing it leaves the project.
          setActionRoute(id === "projects" ? { view: id, project: "", projectId: "" } : { view: id })
        }
      />
      {lockedProject ? (
        // New (the mock-ups' header): the same chooser as the board's New action button.
        <button type="button" className="lens-board-new-btn" title="New ticket" aria-label="New ticket"
          onClick={() => writeParams({ ...params, compose: String(Date.now()) })}>
          <Plus aria-hidden="true" className="lens-board-rail-heading-glyph" />
          <span>New</span>
        </button>
      ) : null}
    </SectionHeaderCount>
  );
}


/** The global detail companion: the global selection; closing closes its pane. */
export function ActionBoardDetailSurface({ contract }: ExtensionSurfaceRenderProps) {
  const close = useCallback(() => hideActionBoardDetail(contract.actions.close), [contract.actions.close]);
  return <ActionBoardDetailPanel selection={globalActionBoardSelection} onClose={close} />;
}

/** A right-panel tab has its own task and draft, including when the board is closed. */
export function ActionBoardTaskSurface({ contract, pane }: ExtensionSurfaceRenderProps) {
  const binding = pane.chatBinding;
  const target = taskDiscussionRefs(binding?.target);
  // A task opened from a reference has no thread; params and binding agree on that too.
  const paramsThread = contract.params.threadRef || undefined;
  if (binding?.resolverId !== TASK_DISCUSSION_RESOLVER_ID || !target ||
      target.taskRef !== contract.params.taskRef || target.threadRef !== paramsThread) {
    return <p role="alert">Task discussion unavailable.</p>;
  }
  return <BoundTaskDetail key={target.taskRef + "/" + (target.threadRef ?? "")} {...target} contract={contract} />;
}

function BoundTaskDetail({ taskRef, threadRef, contract }: {
  taskRef: string;
  /** The comment thread to select; none when the task was opened by reference. */
  threadRef?: string;
  contract: ExtensionSurfaceRenderProps["contract"];
}) {
  const { task, loaded } = useActionBoardTask(taskRef);
  const taskId = task?.id ?? null;
  const selection = useMemo(() => createMemoryBoardScope(taskId).selection, [taskId]);
  // The ticket's own rail tab: its number and a short title (the hand check of 2026-11-25);
  // while the ticket loads or is not on this board, its number: never a previous ticket's.
  const title = task ? railTabTitle(task) : (contract.title === taskRef ? null : taskRef);
  const { updateParams, close } = contract.actions;
  useEffect(() => {
    if (title && title !== contract.title) updateParams({}, { title });
  }, [title, contract.title, updateParams]);
  useTicketOpenCue();
  const panel = useRef<HTMLDivElement>(null);
  // Retain the originating tile and its draft while the modal is open.
  const surfaceId = contract.identity?.surfaceId ?? "";
  const focus = contract.actions.focus;
  const canPopOut = Boolean(surfaceId && task && hasTicketPopupHost());
  const popOut = useMemo(() => (canPopOut && task ? () => {
    if (!openTicketPopup(task, { surfaceId, threadRef, focus })) return;
    publishTicketOpenCue({ taskId: task.id, taskRef: task.ref ?? null, target: "popup", from: panel.current, surfaceId: null });
  } : undefined), [canPopOut, task, surfaceId, threadRef, focus]);
  const [kept, setKept] = useState(() => isTicketTabKept(surfaceId));
  const keepOpen = useMemo(() => (surfaceId ? {
    kept: kept && isTicketTabKept(surfaceId),
    onToggle: () => { keepTicketTabOpen(surfaceId); setKept(true); },
  } : undefined), [kept, surfaceId]);
  const framed = useSurfaceFramePlacement() !== null;

  if (!task) {
    return <p role="status">{loaded ? `Task ${taskRef} is unavailable.` : "Loading task"}</p>;
  }
  return (
    <div ref={panel} className="lens-board-task-tab u-stack u-min-h-0" data-frame-owns-identity={framed ? "true" : undefined}>
      <TicketFrameControls.Provider value={framed ? { taskId: task.id, popOut, keepOpen } : null}>
        <ActionBoardItemDetail
          selected={task}
          selectedId={task.id}
          selection={selection}
          initialThreadRef={threadRef}
          threadOpenRequest={typeof contract.params.threadOpenRequest === "string" ? contract.params.threadOpenRequest : undefined}
          onClose={close}
        />
      </TicketFrameControls.Provider>
    </div>
  );
}

/**
 * The task detail editor of one board instance, bound to that instance's
 * selection: the global companion, the project tab's inline detail and the
 * Overview panel's expanded task.
 */
type DetailPanelProps = {
  placement?: ActionDetailPlacement;
  selection: ActionBoardSelection;
  onClose(): void;
};

export function ActionBoardDetailPanel({ selection, onClose, placement }: DetailPanelProps) {
  const [items] = usePersistentActionItems();
  const selectedId = useSyncExternalStore(selection.subscribe, selection.read, selection.read);
  const selected = items.find((item) => item.id === selectedId) ?? null;
  useEffect(() => {
    if (selectedId === null) onClose();
  }, [onClose, selectedId]);
  return (
    <ActionBoardItemDetail
      placement={placement} selected={selected} selectedId={selectedId} selection={selection} onClose={onClose}
    />
  );
}

/** A ticket's rail tab title: "T-7 · Short title", the title cut at a word near 40 characters. */
export function railTabTitle(task: Pick<ActionItem, "ref" | "title" | "description" | "linearKey" | "linkedFile" | "repo">): string {
  const full = actionDisplayTitle(task);
  const short = full.length <= 40 ? full : `${full.slice(0, 40).replace(/\s+\S*$/, "")}…`;
  return task.ref ? `${task.ref} · ${short}` : short;
}

/**
 * One ticket, by id, as the rail shows it (the same component), with its own
 * selection and draft: the pop-up's content (v4: "both places use the same
 * ticket component; headers differ only in controls").
 */
export function ActionBoardTicketDetail({ taskId, initialThreadRef, headerActions, showBack = true, onClose }: {
  taskId: string;
  initialThreadRef?: string;
  headerActions?: ReactNode;
  showBack?: boolean;
  onClose(): void;
}) {
  const [items] = usePersistentActionItems();
  const task = items.find((item) => item.id === taskId) ?? null;
  const selection = useMemo(() => createMemoryBoardScope(taskId).selection, [taskId]);
  if (!task) return <p role="status" className="lens-ticket-popup-status">This ticket is no longer on the board.</p>;
  return (
    <ActionBoardItemDetail selected={task} selectedId={task.id} selection={selection} onClose={onClose}
      headerActions={headerActions} showBack={showBack} initialThreadRef={initialThreadRef} />
  );
}

/**
 * A subtask under a story: its story's project and board, starting where
 * the store starts new tickets (no status: the store chooses); the story's
 * detail stays as it is. It carries the intent taken when "Add subtask"
 * OPENED, and goes through the dispatch: sent through that visit's create
 * door only while the intent stands, shown once the store accepted it; a
 * refusal rejects (the board says why) and leaves no row.
 */
export function createStorySubtask(story: ActionItem, title: string, intent: BoardIntent): Promise<void> {
  return dispatchBoardGesture(intent, () => {
    const visit = gestureVisit(intent);
    const now = Date.now();
    const subtask = {
      ...EMPTY_DRAFT,
      id: `action-${now}`,
      title: title.trim(),
      parent_id: story.id,
      egregoreProjectId: story.egregoreProjectId,
      project: story.project,
      status: "",
      createdAt: now,
      updatedAt: now,
      metadata: {},
    } as PersistedActionItem;
    return createActionBoardItem(subtask, visit.door, visit).then(() => undefined);
  }, {
    // The story is resolved NOW against the field's opening intent: moved to another project since, or gone: refused.
    currentScope: () => cachedItemScope(story.id),
  });
}

/**
 * The selection a card opened inside another card reads: always its own
 * ticket. It is never the board's selection (the outer card stays the open
 * task), so a write is ignored and a clear only folds it (its `onClose`).
 * One per ticket, so its unsaved draft is kept while it is folded.
 */
const nestedSelections = new Map<string, ActionBoardSelection>();

function nestedSelection(taskId: string): ActionBoardSelection {
  let pinned = nestedSelections.get(taskId);
  if (!pinned) {
    pinned = Object.freeze({
      read: () => taskId,
      write: () => undefined,
      clear: () => undefined,
      subscribe: () => () => undefined,
    });
    nestedSelections.set(taskId, pinned);
  }
  return pinned;
}

const NO_ANCESTORS: ReadonlySet<string> = new Set();

function ActionBoardItemDetail({
  placement = "companion", selection, selected, selectedId, initialThreadRef, threadOpenRequest, onClose, depth = 0, ancestors = NO_ANCESTORS,
  headerActions = null, showBack = true,
}: DetailPanelProps & {
  headerActions?: ReactNode;
  showBack?: boolean;
  selected: ActionItem | null;
  selectedId: string | null;
  initialThreadRef?: string;
  threadOpenRequest?: string;
  /** How many open cards this one is inside. */
  depth?: number;
  /** The tickets open above this one: never drawn again below it (a stored cycle cannot loop). */
  ancestors?: ReadonlySet<string>;
}) {
  // The whole board: this ticket's subtasks and parents are read from it.
  const [items] = usePersistentActionItems();
  const openTaskTab = useOpenTaskTabOptional();
  const [changingOwner, setChangingOwner] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [changingStatus, setChangingStatus] = useState(false);
  const editRevision = useRef(0);
  const [projects, setProjects] = useState<ProjectMeta[]>([]);
  const editing = editingId !== null && editingId === selectedId;
  const { tracks, status: tracksStatus } = useActionBoardTracks(editing);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [deleteState, setDeleteState] = useState<ActionDeleteState>({ phase: "idle", error: null });

  const { editor, session } = useActionBoardDraft(selection, selected);
  const draft = editor.draft;
  const dirty = isDraftDirty(editor);
  const conflicts = useMemo(() => draftConflicts(editor), [editor]);
  const projectNameById = useMemo(
    () => new Map(projects.map((project) => [project.id, project.name])),
    [projects],
  );

  const closeDetail = onClose;

  // A save can settle its own retained draft after navigation. Only the
  // originating visit may display its error or close the visible editor.
  const visitRef = useRef(0);
  const saveRequestRef = useRef(0);
  // The edit form's opening intent (its visit, project and ticket), held while it is open.
  const editOpened = useRef<BoardIntent | null>(null);
  useEffect(() => {
    setEditingId(null);
    setChangingStatus(false);
    // An owner change still in flight belongs to the task it was made on.
    setChangingOwner(false);
    setSaveError(null);
    setDeleteState({ phase: "idle", error: null });
    editOpened.current = null;
    return () => { visitRef.current += 1; };
  }, [selectedId]);

  useEffect(() => {
    if (!editing) return;
    let cancelled = false;
    listProjects()
      .then((result) => {
        if (!cancelled) setProjects(result.projects);
      })
      .catch(() => {
        if (!cancelled) setProjects([]);
      });
    return () => {
      cancelled = true;
    };
  }, [editing]);

  // Save goes through the store writer: it resolves with the backend's item
  // (which replaces the row in the one cache) or rejects with the backend's
  // refusal, which is shown while the user's values stay theirs and unsaved.
  const saveSelected = useCallback(() => {
    if (!selected) return;
    const now = Date.now();
    const saved: DraftAction = {
      ...draft,
      title: draft.title.trim() || "Untitled action",
    };
    const visit = visitRef.current;
    const submittedEdit = editRevision.current;
    const request = session.nextRevision();
    saveRequestRef.current = request;
    const itemId = selected.id;
    session.update((current) => beginDraftSave(current, saved, request));
    setSaveError(null);
    const inVisit = () => visitRef.current === visit && selection.read() === itemId;
    // Settle exactly this request's revision. An accepted save settles from
    // its own result: the item cache may be stale (a cache write can fail
    // after the backend accepted), so it is never read here; later cache
    // changes reach the editor through the store as usual.
    // The edit form's intent, taken when it OPENED: the ticket is resolved
    // now against it (moved to another project since: refused).
    const intent = editOpened.current ?? openedIntentFor(selected);
    dispatchBoardGesture(intent, () =>
      saveActionBoardItem({ ...selected, ...saved, updatedAt: now }, gestureVisit(intent)),
    { currentScope: () => cachedItemScope(itemId) }).then(
      (result) => {
        session.update((current) => settleDraftSave(current, request, "accepted", normalizeActionItem(result)));
        if (inVisit() && saveRequestRef.current === request && submittedEdit === editRevision.current) {
          setEditingId(null);
        }
      },
      (error: unknown) => {
        session.update((current) => settleDraftSave(current, request, "refused"));
        if (!boardIntentCurrent(intent) || (error instanceof BoardGestureRefused && error.silent)) return;
        if (inVisit() && saveRequestRef.current === request) setSaveError("Not saved: " + backendText(error));
      },
    );
  }, [draft, selected, selection, session]);

  // A pick from the status menu carries the intent taken when THAT menu
  // opened (held through rerenders): resolved now against the ticket.
  const changeStatus = async (status: ActionStatus, opened: BoardIntent) => {
    if (!selected || changingStatus || status === editor.base.status) return;
    const visit = visitRef.current;
    const inVisit = () => visitRef.current === visit && selection.read() === selected.id;
    const itemId = opened.target || selected.id;
    setSaveError(null);
    setChangingStatus(true);
    try {
      const saved = normalizeActionItem(
        await dispatchBoardGesture(opened, () => updateActionBoardItem(itemId, { status }, gestureVisit(opened)), {
          currentScope: () => cachedItemScope(itemId),
        }),
      );
      if (saved) session.update((current) => reconcileDraftEditor(current, saved));
    } catch (error) {
      if (!boardIntentCurrent(opened) || (error instanceof BoardGestureRefused && error.silent)) return;
      if (inVisit()) setSaveError("Not saved: " + backendText(error));
    } finally {
      if (inVisit()) setChangingStatus(false);
    }
  };

  const finishDelete = useCallback(() => {
    selection.clear();
    closeDetail();
  }, [closeDetail, selection]);

  // A task with comment threads is refused unless delete_threads is passed.
  // The task is captured at the click; every answer is applied only while
  // that task is still the selection (read from the selection store), and
  // the flag is sent only from the confirmation, for the captured task.
  // Nothing retries on its own. Delete (in the edit form) carries the edit
  // form's opening intent, and its confirmation carries that same intent:
  // at each dispatch the ticket is resolved against it, so a ticket moved
  // to another project since is never deleted from here.
  const deleteSelected = useCallback(() => {
    if (!selected) return;
    const taskId = selected.id;
    const alias = selected.ref ?? null;
    const visit = visitRef.current;
    const intent = editOpened.current ?? openedIntentFor(selected);
    const inVisit = () => visitRef.current === visit && selection.read() === taskId && boardIntentCurrent(intent);
    setDeleteState({ phase: "busy", taskId });
    dispatchBoardGesture(intent, () => deleteActionBoardItem(taskId, {}, gestureVisit(intent)), {
      currentScope: () => cachedItemScope(taskId),
    }).then(
      () => {
        if (inVisit()) finishDelete();
      },
      (error: unknown) => {
        if (!inVisit() || (error instanceof BoardGestureRefused && error.silent)) return;
        const blocking = commentThreadsBlockingDelete(error, taskId);
        setDeleteState(
          blocking
            ? { phase: "confirm-threads", taskId, intent, alias, count: blocking.count, busy: false, error: null }
            : { phase: "idle", error: `Not deleted: ${backendText(error)}` },
        );
      },
    );
  }, [finishDelete, selected, selection]);

  // The confirmation carries the intent of the delete it answers, never the
  // visit or project current at the second click. A stale confirmation (the
  // ticket moved to another project, or Lens moved on) closes and says why.
  const deleteSelectedWithThreads = useCallback(() => {
    if (deleteState.phase !== "confirm-threads" || deleteState.busy) return;
    const confirmed = deleteState;
    const visit = visitRef.current;
    const intent = confirmed.intent;
    const inVisit = () => visitRef.current === visit && selection.read() === confirmed.taskId && boardIntentCurrent(intent);
    if (!inVisit()) {
      setDeleteState({ phase: "idle", error: null });
      return;
    }
    setDeleteState({ ...confirmed, busy: true, error: null });
    dispatchBoardGesture(intent, () => deleteActionBoardItem(confirmed.taskId, { delete_threads: true }, gestureVisit(intent)), {
      currentScope: () => cachedItemScope(confirmed.taskId),
    }).then(
      () => {
        if (inVisit()) finishDelete();
      },
      (error: unknown) => {
        if (!inVisit() || (error instanceof BoardGestureRefused && error.silent)) return;
        setDeleteState(error instanceof BoardGestureRefused
          ? { phase: "idle", error: `Not deleted: ${error.message}` }
          : { ...confirmed, busy: false, error: backendText(error) });
      },
    );
  }, [deleteState, finishDelete, selection]);

  // The owner changes through the board's own item update, as the status does.
  const assign = (id: string) => {
    if (!selected || changingOwner || id === editor.base.assignee.id) return;
    const opened = openedIntentFor(selected);
    const visit = visitRef.current;
    const itemId = selected.id;
    const inVisit = () => visitRef.current === visit && selection.read() === itemId;
    setSaveError(null);
    setChangingOwner(true);
    dispatchBoardGesture(opened, () => updateActionBoardItem(itemId, { assignee: { type: "user", id } }, gestureVisit(opened)), {
      currentScope: () => cachedItemScope(itemId),
    }).then(
      (result) => {
        const saved = normalizeActionItem(result);
        if (saved) session.update((current) => reconcileDraftEditor(current, saved));
      },
      (error: unknown) => {
        if (!boardIntentCurrent(opened) || (error instanceof BoardGestureRefused && error.silent)) return;
        if (inVisit()) setSaveError("Not saved: " + backendText(error));
      },
    ).finally(() => {
      if (inVisit()) setChangingOwner(false);
    });
  };

  const below = useMemo(() => new Set([...ancestors, ...(selectedId ? [selectedId] : [])]), [ancestors, selectedId]);
  const subtasks = useMemo(
    () => (selectedId ? taskChildren(items, selectedId, ancestors) : []),
    [ancestors, items, selectedId],
  );
  const path = useMemo(() => (selected && depth === 0 ? taskPath(items, selected) : []), [depth, items, selected]);
  const story = path.at(-1);
  const pathProgress = useMemo(() => (story ? storyProgress(taskChildren(items, story.id, NO_ANCESTORS)) : null), [items, story]);

  return (
    <ActionDetail
      headerActions={headerActions}
      showBack={showBack}
      initialThreadRef={initialThreadRef}
      threadOpenRequest={threadOpenRequest}
      placement={placement}
      depth={depth}
      path={path}
      subtasks={subtasks}
      renderSubtask={(item) => (
        <ActionBoardItemDetail
          key={item.id}
          placement="nested"
          selection={nestedSelection(item.id)}
          selected={item}
          selectedId={item.id}
          depth={depth + 1}
          ancestors={below}
          onClose={NOOP}
        />
      )}
      onOpenOwn={openTaskTab ? (item) => { if (item.ref) openTaskTab(item.ref); } : null}
      onOpenTask={(item) => {
        if (openTaskTab && item.ref) openTaskTab(item.ref);
        else selection.write(item.id);
      }}
      changingOwner={changingOwner}
      onAssign={assign}
      pathProgress={pathProgress}
      // The board adds subtasks to stories only (one level is stored today).
      onAddSubtask={selected && !selected.parent_id ? (title, intent) => createStorySubtask(selected, title, intent) : null}
      editing={editing}
      pendingSave={editor.saves.length > 0}
      changingStatus={changingStatus}
      stored={editor.saves.length && selected ? selected : editor.base}
      onEdit={() => {
        editRevision.current += 1;
        // The edit form's opening intent: held until it closes, never rebuilt on render.
        editOpened.current = selected ? openedIntentFor(selected) : null;
        setEditingId(selectedId);
      }}
      onCancel={() => {
        editRevision.current += 1;
        session.update((current) => markDraftSaved(current, current.base));
        setSaveError(null);
        setEditingId(null);
      }}
      onStatusChange={changeStatus}
      conflicts={conflicts}
      deleteState={deleteState}
      dirty={dirty}
      draft={draft}
      projects={projects}
      projectNameById={projectNameById}
      saveError={saveError}
      selected={selected}
      tracks={tracks}
      tracksUnavailable={tracksStatus.state === "unavailable"}
      onChange={(patch) => {
        editRevision.current += 1;
        session.update((current) => editDraft(current, patch));
      }}
      onUseOtherVersion={(field) => {
        editRevision.current += 1;
        session.update((current) => takeOtherDraftValue(current, field));
      }}
      onDelete={deleteSelected}
      onCancelDelete={() => setDeleteState({ phase: "idle", error: null })}
      onConfirmDeleteThreads={deleteSelectedWithThreads}
      onClose={closeDetail}
      onSave={saveSelected}
    />
  );
}

/**
 * The Action Board in a project page's tab (C35 "Project view"): the SAME
 * board, controls and detail as the surface, locked to `projectId`, with its
 * own in-memory scope per project (route and selection; see
 * `projectTabBoardScope`). It never touches the global selection or params,
 * never opens the detail companion, never navigates and never changes the
 * right slot. List rows and board cards expand in place.
 */
export function ActionBoardProjectView({ projectId, projectName, openItemId = null }: ProjectIntegrationProjectViewProps) {
  const scope = useMemo(() => projectTabBoardScope(projectId), [projectId]);
  // A project switch is another tab: its detail starts closed.
  return (
    <ProjectTabBoard
      key={projectId}
      scope={scope}
      projectId={projectId}
      projectName={projectName}
      openItemId={openItemId}
    />
  );
}

function ProjectTabBoard({
  scope,
  projectId,
  projectName,
  openItemId,
}: {
  scope: ActionBoardInstanceScope;
  projectId: string;
  projectName: string;
  openItemId: string | null;
}) {
  const params = useSyncExternalStore(scope.subscribeParams, scope.readParams, scope.readParams);
  const [detailOpen, setDetailOpen] = useState(false);
  const lockedProject = useMemo<LockedProject>(() => ({ id: projectId, name: projectName }), [projectId, projectName]);
  const openDetail = useCallback(() => setDetailOpen(true), []);
  const closeDetail = useCallback(() => setDetailOpen(false), []);

  // The Overview panel's selection, handed over when the tab is opened with it.
  useEffect(() => {
    if (!openItemId) return;
    scope.selection.write(openItemId);
    setDetailOpen(true);
  }, [openItemId, scope]);

  return (
    <div className="lens-board-project-view u-stack u-min-h-0">
      <div className="lens-board-project-view-toolbar u-row">
        <ActionBoardControls params={params} writeParams={scope.writeParams} lockedProject={lockedProject} />
      </div>
      <ActionBoard
        params={params}
        setParams={scope.writeParams}
        selection={scope.selection}
        openDetail={openDetail}
        tabDetail={{ open: detailOpen, close: closeDetail }}
        lockedProject={lockedProject}
      />
    </div>
  );
}
