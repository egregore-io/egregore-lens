import { ThemeScope, useThemeScopeProps } from "@/ui/design/ThemeScope";
import { said, wordOf } from "@/lib/boardWord";
import { BoardBar } from "./BoardBar";
import { FlowingBoard } from "./FlowingBoard";
import { TicketComing } from "./TicketComing";
import { useDecoTicket } from "./useDecoTicket";
import { BoardPlace, type BoardParts } from "./BoardPlace";
import { ProjectThemeScope, useProjectTheme } from "@/ui/extensions/host";
import { useActionBoardProjects } from "./actionBoardProjectsSource";
import { checkMove } from "./manualMove";
import { FilterChips, useSavedFilters } from "./SavedFilters";
import {
  BoardGestureRefused,
  boardIntentCurrent,
  captureBoardIntent,
  columnsState,
  countedActionItems,
  dispatchBoardGesture,
  onBoard,
  reportBoardGesture,
  useActionColumnScopes,
  useActionColumnsRevision,
  type BoardIntent,
} from "./actionBoardColumns";
import { useFilteredActionItems } from "./useBoardFilter";
import "./action-board-rail.css";
import "./action-board.css";
import "./projectBoard.css";
import "./boardLibrary.css";
import "./boardDeco.css";
import { inLibraryStage, libraryCounts, libraryLanes, libraryScopes, type LibraryStage } from "./boardLibraryModel";
import { usePhoneBoard } from "./usePhoneBoard";
import { ProjectLandscape } from "@/ui/design/ProjectLandscape";
import { usePhonePage } from "@/lib/phoneHistory";
import { usePhoneLoading } from "@/lib/phoneLoading";
import { startTransition, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Archive, ArrowDownWideNarrow, Check, ChevronDown, Columns3, CalendarDays, Layers, Lightbulb, List, Plus, Search, Filter, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button, Input } from "@/ui/design/primitives";
import { SectionHeaderCount } from "@/ui/design/patterns";
import type {
  ExtensionHeaderControlsProps,
  ExtensionSurfaceRenderProps,
  ProjectIntegrationProjectViewProps,
} from "@/ports";
import { TASK_DISCUSSION_RESOLVER_ID, taskDiscussionRefs } from "@/ports/extensions/taskDiscussionTarget";
import { humanErrorMessage } from "@/lib/humanErrors";
import { LENS_ACTION_ITEMS_REFRESH_EVENT } from "@/lib/protocol";
import {
  TaskDiscussionSummaries,
  useRuntimeCommentsPort,
  getMessages,
  isSlotStateAllowed,
  listProjects,
  useLayoutPortOptional,
  useOpenTiledExtensionSurface,
  useOpenTaskTabOptional,
  type ProjectMeta,
  type RestoredMessage,
} from "@/ui/extensions/host";
import { CaptureIncompleteError, createActionPatchesWithAssistant, createAssistantItems } from "./actionBoardAssistant";
import {
  EMPTY_DRAFT,
  actionDisplayTitle,
  filterTitle,
  getActionBoardRouteState,
  normalizeActionItem,
  normalizeAssignee,
  taskChildren,
  storyProgress,
  taskPath,
  projectTracks,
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
  boardKeepsDeleted,
  deleteActionBoardItem,
  deleteActionBoardItemWithUndo,
  undoUnavailable,
  cachedItemScope,
  globalActionBoardSelection,
  hideActionBoardDetail,
  projectTabBoardScope,
  readActionBoardAssistantSessionId,
  readActionBoardAuthoritativeReadVersion,
  refreshActionBoardItems,
  subscribeActionBoardAuthoritativeRead,
  createActionBoardItem,
  currentBoardVisit,
  gestureVisit,
  isBoardVisitCurrent,
  saveActionBoardItem,
  updateActionBoardItem,
  useActionBoardItemsForDetail,
  useCachedActionBoardItems,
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
import { useLensRuntimeOptional } from "@/runtime";
import { BoardSearchResults } from "./BoardSearchResults";
import {
  useBoardTicketEntity,
  useWholeTicket,
  type PersistedActionItem,
  type TicketUpdateFn,
} from "@/ui/extensions/host";
import {
  ActionBoardTrackBar,
  ActionBoardTrackHeader,
  ActionBoardTrackOverview,
} from "./ActionBoardTracks";
import { QuickAddButton, QuickAddForm, type QuickCreate, createBoardTicket } from "./ActionBoardCreation";
import { ActionBoardAssistantBar } from "./ActionBoardAssistantBar";
import { ActionBoardIdeas, ideasOf, moveToIdeas } from "./ActionBoardIdeas";
import { ActionBoardArchived } from "./ActionBoardArchived";
import {
  draftConflicts,
  markDraftSaved,
  editDraft,
  beginDraftSave,
  isDraftDirty,
  reconcileDraftEditor,
  settleDraftSave,
  takeOtherDraftValue,
  unacceptedEditedFields,
} from "./actionBoardDraft";
import { useActionBoardDraft } from "./useActionBoardDraft";
import { ActionDetail, type ActionDeleteState, type ActionDetailPlacement } from "./ActionBoardDetail";
import {
  CalendarProjection,
  EmptyActionBoard,
  KanbanBoard,
  TickTickActionList,
} from "./ActionBoardViews";
import { ActionBoardList, SummaryAndFilters, useListContext, listGrouping, type ListGrouping } from "./ActionBoardList";
import { readTicketViewPrefs, useTicketViewPrefs, type DefaultGrouping } from "./settings/ticketViewPrefs";
import { EMPTY_LIST_FILTER, decisionScope, filterListItems, LIST_SORTS, listFilterActive, statusGroups, summaryCounts, type ListFilter, type ListSort } from "./actionBoardListModel";
import { isTicketTabKept, keepTicketTabOpen, openLinkedTicketPopup, openTicketPopup, openTicket as openTicketAnywhere, publishTicketOpenCue, readTicketPopup, useHasTicketPopupHost, useOpenTicket } from "./actionBoardTicketOpen";
import { countComments, offerTicketUndo } from "./ticketUndo";
import { TicketFrameControls } from "./actionBoardTicketHeader";
import { useSurfaceFramePlacement } from "@/ui/workbench/frame/surfaceHeader";
import { useTicketOpenCue } from "./actionBoardTicketCue";
import { useJiraPullOnBoardOpen } from "./jira/jiraBoard";

export { listGrouping };

// Read at call time, so importing this module touches no store export.
const backendText = (error: unknown) => backendRefusalText(error);

/** A control's intent as it opens now: this visit, the ticket's project and the ticket. */
const NOOP = () => undefined;

function openedIntentFor(item: Pick<ActionItem, "id" | "egregoreProjectId">): BoardIntent {
  return captureBoardIntent(item.egregoreProjectId || "", item.id);
}

/** A deleted track falls back to All tasks. */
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
  historyOwner: string;
  active?: boolean;
  params: Record<string, unknown>;
  setParams(patch: Record<string, unknown>): void;
  selection: ActionBoardSelection;
  openDetail?(): void;
  openItemId?: string | null;
  openThreadId?: string;
  lockedProject: LockedProject | null;
  inMain?: boolean;
};

type LockedProject = Readonly<{ id: string; name: string; icon?: string | null; color?: string | null }>;

/**
 * The route a board instance shows. A locked board always shows its project.
 * The retired Projects view (C-094) reads as the List (getActionBoardRouteState).
 */
function boardRoute(params: Record<string, unknown>, lockedProject: LockedProject | null) {
  const route = getActionBoardRouteState(params);
  // a board with no view of its own opens on Settings > Action Board's
  // default view (a project's board has no Calendar view).
  if (typeof params.view !== "string") {
    const preferred = readTicketViewPrefs().defaultView;
    if (!lockedProject || preferred !== "calendar") route.view = preferred;
  }
  return lockedProject ? { ...route, routeProjectId: lockedProject.id, routeProject: lockedProject.name } : route;
}

/** the grouping a board with no choice of its own starts on. */
function defaultGrouping(lockedProject: LockedProject | null, routeProjectId: string, preferred: DefaultGrouping): ListGrouping {
  const automatic = !lockedProject && routeProjectId ? "status" : "flat";
  if (preferred === "auto") return automatic;
  // Boards without a project group by Status only.
  if (!lockedProject && preferred !== "status" && preferred !== "flat") return automatic;
  return preferred;
}

/** The global Action Board surface (main region): its pane params, the global selection and its detail companion. */
export function ActionBoardSurface({
  contract,
  pane,
  updateParams,
}: ExtensionSurfaceRenderProps) {
  const revealActionBoardDetail = useRevealActionBoardDetail();
  const layout = useLayoutPortOptional();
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
  const surfaceRegionId = contract.chrome?.regionId ?? pane?.slot ?? "main";
  const inMain =
    surfaceRegionId === "main" &&
    contract.chrome?.frame !== "floating" &&
    contract.chrome?.frame !== "native";
  const detailRequested = surfaceParams.detail === "1";
  const requestedTaskRef = typeof surfaceParams.taskRef === "string" ? surfaceParams.taskRef : null;

  useEffect(() => {
    if (initialSidePolicyAppliedRef.current) return;
    initialSidePolicyAppliedRef.current = true;
    if (inMain && !detailRequested && !requestedTaskRef && isSlotStateAllowed("right", false)) {
      layout?.closeRegion("right");
    }
  }, [detailRequested, inMain, layout, requestedTaskRef]);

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
      historyOwner={pane.surfaceId ?? pane.id}
      active={pane.active && (!layout || layout.state.activeSurfaceId === (pane.surfaceId ?? pane.id))}
      params={surfaceParams}
      setParams={updateSurfaceParams}
      selection={globalActionBoardSelection}
      openDetail={revealActionBoardDetail}
      lockedProject={null}
      inMain={inMain}
    />
  );
}

function ActionBoard({ historyOwner, active = true, params, setParams, selection, openDetail, lockedProject, openItemId, openThreadId }: ActionBoardInstance) {
  const [storeItems, setItems, itemsPending] = usePersistentActionItems();
  usePhoneLoading(active && itemsPending && storeItems.length === 0);
  // Ideas are on no board view (ruling 3): the board's items are the rest.
  const items = useMemo(() => storeItems.filter(onBoard), [storeItems]);
  // The items as last rendered, for a write that patches one of them.
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const [selectedId, setSelectedId] = useState<string | null>(() => selection.read());

  const [captureMode, setCaptureMode] = useState<CaptureMode>("idle");
  const [assistantError, setAssistantError] = useState<string | null>(null);
  const [assistantRunning, setAssistantRunning] = useState(false);
  const [assistantSessionId, setAssistantSessionId] = useState<string | null>(
    () => readActionBoardAssistantSessionId(),
  );
  const [assistantMessages, setAssistantMessages] = useState<RestoredMessage[]>(
    [],
  );
  const [projectsPending, setProjectsPending] = useState(true);
  const [projects, setProjects] = useState<ProjectMeta[]>([]);
  const updateSurfaceParams = setParams;
  const route = boardRoute(params, lockedProject);
  const { filter, routeProject, routeProjectId, routeTrack, search } = route;
  // Embedded boards already inherit the dashboard's live preview.
  const theme = useProjectTheme(!lockedProject && projects.some(p => p.id === routeProjectId)
    ? routeProjectId : null, "board");
  const phone = usePhoneBoard();
  const deco = useDecoTicket(theme) && !phone;
  // Deco has a list and a kanban; a remembered calendar opens the list.
  const view = deco && route.view === "calendar" ? "list" : route.view;
  // Immediate pull-only Jira refresh when Operator opens the board (compensates for 60s fallback poll).
  useJiraPullOnBoardOpen(active, lockedProject?.id ?? routeProjectId);
  // Only navigable route fields belong in the in-memory stack, never
  // transient search text, drafts, or one-shot task-opening requests.
  const design = useThemeScopeProps();
  const stackedLanes = lockedProject && design["data-pc-design"] === "deco"
    && (design["data-pc-layout"] ?? "comfortable") === "comfortable";
  const phoneKanbanList = phone && view === "kanban" && !stackedLanes;
  const viewPrefs = useTicketViewPrefs();
  const grouping = listGrouping(params.group ?? (!deco ? defaultGrouping(lockedProject, routeProjectId, viewPrefs.groupBy)
    : viewPrefs.groupBy === "auto" ? "status" : viewPrefs.groupBy));
  usePhonePage(`board:${historyOwner}`, phone && active ? JSON.stringify({
    filter, view, group: grouping, track: routeTrack,
    ...(lockedProject ? {} : { project: routeProject, projectId: routeProjectId }),
  }) : null, (key) => setParams(JSON.parse(key)));
  // A project tab is that project's board (its own columns); "No project" is the loose tickets' board; otherwise the global board.
  const boardScope = routeProjectId ? routeProjectId : filter === "noproject" ? "" : null;
  // Every board the tickets and projects are on: the filters, the counts and the assistant read their columns (C37).
  const scopes = useMemo(() => [...new Set([
    ...items.map((item) => item.egregoreProjectId || ""), ...projects.map((project) => project.id), "",
  ])], [items, projects]);
  useActionColumnScopes(scopes);
  const columnsPending = scopes.some(scope => columnsState(scope) === "pending");
  const tracksApi = useActionBoardTracks(Boolean(routeProjectId));
  const tracksOfProject = useMemo(
    () => (routeProjectId ? projectTracks(tracksApi.tracks, routeProjectId) : []),
    [routeProjectId, tracksApi.tracks],
  );
  const trackTab = resolveTrackTab(routeTrack, tracksOfProject);
  const currentTrack = tracksOfProject.find((track) => track.id === trackTab) ?? null;
  const quickCreate = lockedProject ? (title: string, intent: BoardIntent) =>
    createBoardTicket(intent, lockedProject.name, {
      title, status: intent.target, trackId: currentTrack?.id ?? null,
      labels: ["type:issue"], metadata: { ticketType: "issue" },
    }) : undefined;
  const quickCreateView = lockedProject && (view === "list" || view === "kanban");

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
      })
      .finally(() => { if (!cancelled) setProjectsPending(false); });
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
  // Defer filtering on the search query so keystrokes commit immediately even
  // when route updates arrive through an external layout/param store.
  const deferredSearch = useDeferredValue(search);
  const searchBoardItems = useLensRuntimeOptional()?.actionItems?.searchBoardItems;
  const ranked = search.trim() && (view === "list" || view === "kanban") && trackTab !== "overview" ? searchBoardItems : undefined;
  // A passage can match without any of the query words appearing on the ticket.
  const filteredItems = useFilteredActionItems(items, { filter, routeProject, routeProjectId, search: ranked ? "" : deferredSearch, track: trackTab });

  const selectAction = useCallback(
    (id: string) => {
      setSelectedId(id);
      selection.write(id);
    },
    [selection],
  );

  const openTicket = useOpenTicket({ items, onOpened: selectAction, fallback: openDetail });
  // Persisted board links may arrive before the ticket cache hydrates.
  const requestedTask = lockedProject
    ? items.find((item) => item.id === openItemId && item.egregoreProjectId === lockedProject.id)
    : params.taskRef ? items.find((item) => item.ref === params.taskRef) : undefined;
  const requestedId = requestedTask?.id;
  const lastLanding = useRef<{ id: string; threadId?: string } | null>(null);
  useEffect(() => {
    if (!requestedId) {
      lastLanding.current = null;
      return;
    }
    if (lastLanding.current?.id === requestedId && lastLanding.current.threadId === openThreadId) return;
    lastLanding.current = { id: requestedId, threadId: openThreadId };
    openTicket(requestedId, "rail", null, openThreadId);
  }, [openThreadId, openTicket, requestedId]);

  // A locked board's new tasks belong to its project (otherwise they would
  // vanish from the board they were created on).
  const projectDefaults = useMemo<Partial<DraftAction>>(
    () => (lockedProject ? { egregoreProjectId: lockedProject.id, project: lockedProject.name } : {}),
    [lockedProject],
  );


  const openNewItem = useOpenTiledExtensionSurface();
  const createAction = (source: ActionSource = "lens") => {
    if (!openNewItem) {
      setAssistantError(said(routeProjectId, "The new ticket form is unavailable."));
      return;
    }
    setCaptureMode("idle");
    setAssistantError(null);
    openNewItem("lens.action-board", "action-board-new", {
      projectId: routeProjectId, project: routeProject, trackId: currentTrack?.id ?? "", source,
    });
  };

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
      // (Reviewer: the same request submitted on B is planned afresh on B): its
      // visit and board scope are taken here, once, and held end to end. It
      // never carries A's session, messages or projects, nor A's remainder,
      // into B, nor a P1 remainder into P2; it never writes, caches or opens
      // anything for another visit (board successor 2).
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
        if (created[0]) openTicket(created[0].id);
        setCaptureMode("idle");
      } catch (error) {
        if (error instanceof CaptureIncompleteError) {
          pendingCapture.current = error.remaining.length && visit ? { text, scope, remaining: error.remaining, visit } : null;
          const done = error.committed.length ? `${error.committed.length} created; ` : "";
          if (!isBoardVisitCurrent(visit)) return;
          setAssistantError(`${done}${humanErrorMessage(error, "Some items could not be created.")}`);
          setCaptureMode("aided");
          return;
        }
        const message = humanErrorMessage(error, "Action Board assistant failed.");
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
      openTicket,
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
        checkMove(item, status, itemsRef.current);
        return updateActionBoardItem(id, { status }, visit).then(() => undefined);
      }, {
        // The ticket is resolved NOW against the opening intent (menu, drag, row): moved or gone: refused.
        currentScope: () => (itemsRef.current.some((candidate) => candidate.id === id) ? cachedItemScope(id) : null),
      }),
    [],
  );

  const trackItems = useMemo(() => {
    if (!lockedProject || trackTab === "all" || trackTab === "overview") return projectItems;
    return projectItems.filter((item) => trackTab === "none" ? !item.trackId : item.trackId === trackTab);
  }, [projectItems, lockedProject, trackTab]);
  const summaryTasks = routeProjectId && trackTab === "overview" ? [] : lockedProject ? trackItems : filteredItems;
  // The project toolbar's quick pills and filter (C-095, C-097), shared by List and Board.
  const [listFilter, setListFilter] = useSavedFilters(boardScope, view);
  const [sort, setSort] = useState<ListSort>("updated");
  const sortControl = view === "list" && trackTab !== "overview" ? (
    <label className="lens-board-group-select lens-board-list-sort" title={`Sort by: ${LIST_SORTS[sort]}`}>
      <ArrowDownWideNarrow aria-hidden="true" />
      <select aria-label={said(boardScope, "Sort tickets")} value={sort} onChange={event => setSort(event.currentTarget.value as ListSort)}>
        {Object.entries(LIST_SORTS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select>
    </label>
  ) : null;
  // A filtered subtask may reveal its parent, but never an out-of-scope decision.
  const listItems = useMemo(() => decisionScope(lockedProject ? projectItems : items, listFilter),
    [lockedProject, projectItems, items, listFilter]);
  // Ideas of the board shown: its project's, the loose tickets' on "No project", else every project's.
  const ideaScope = lockedProject?.id ?? (routeProjectId || (filter === "noproject" ? "" : null));
  const phoneList = phone && !lockedProject && (view === "list" || view === "kanban");
  const results = ranked ? (visible: ActionItem[]) => (
    <BoardSearchResults key={captureScope} search={ranked} query={search.trim()}
      scope={boardScope} projectName={routeProject} visible={visible} items={listItems} onOpen={openTicket} />
  ) : undefined;

  const projectNames = useMemo(() => new Map(projects.map(project => [project.id, project.name])), [projects]);
  const [stageChoice, setStageChoice] = useState<{ scope: string; stage: LibraryStage }>();
  const stageScope = JSON.stringify([boardScope, filter, routeProject, trackTab]);
  // Grouped views keep their folded terminal sections. A routed ticket or search
  // must also be able to reach completed work.
  const showAll = grouping !== "flat" || view !== "list" || search.trim() || openItemId || params.taskRef;
  const stage: LibraryStage = stageChoice?.scope === stageScope ? stageChoice.stage
    : filter === "done" ? "done" : (deco ? view === "kanban" : showAll) ? "all" : "open";

  useTicketOpenCue();
  const chooseStage = (next: LibraryStage) => setStageChoice({ scope: stageScope, stage: next });
  const word = wordOf(boardScope);
  const scroll = cn("lens-board-scroll", !lockedProject && !deco && "u-min-h-0 u-flex-1 u-scroll-y");
  const parts: BoardParts = {
    Toolbar: <>
            {deco ? <DecoBoardBar key={stageScope} project={lockedProject} projects={projects} params={params} writeParams={setParams} view={view}
              items={lockedProject ? trackItems : filteredItems} matching={filteredItems} whole={listItems} grouping={grouping}
              stage={stage} chooseStage={chooseStage} sort={sort} setSort={setSort} filter={listFilter} setFilter={setListFilter}
              ideaCount={ideasOf(storeItems, ideaScope).length} onNew={() => createAction()} onAssist={() => setCaptureMode("aided")} />
            : <BoardToolbar phone={phone} key={stageScope} project={lockedProject} projects={projects} params={params} writeParams={setParams}
              items={lockedProject ? trackItems : filteredItems} matching={filteredItems} whole={listItems}
              grouping={grouping} stage={stage} chooseStage={chooseStage}
              sortControl={sortControl} filter={listFilter} setFilter={setListFilter}
              ideaCount={ideasOf(storeItems, ideaScope).length} trackId={currentTrack?.id ?? ""}
              quickCreate={quickCreate} onNewAction={() => setCaptureMode("chooser")} />}
            {phone && storeItems.some(item => item.lean) &&
              <p className="lens-board-phone-lean">Texts and linked files load when you open a ticket.</p>}
            {!deco && (view === "list" || view === "kanban") && listFilterActive(listFilter) &&
              <FilterChips filter={listFilter} change={setListFilter} />}
    </>,
    Tracks: <>
            {routeProjectId && (!deco || tracksOfProject.length > 0) ? (
              <ActionBoardTrackBar
                allTasksFirst={Boolean(lockedProject)}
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
              {routeProjectId && trackTab === "overview" ? (
                <ActionBoardTrackOverview
                  key={`overview:${routeProjectId}`}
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
    </>,
    Tickets: (
              <div className={deco ? "board-deco-page" : cn(view === "kanban" && "ab-library-board",
                (view === "list" || phoneKanbanList) && "ab-library-list")}>
              <ProjectBoardFilters scope={boardScope} items={filteredItems} filter={listFilter} stage={stage}>
              {(visible, filtering) => <>
                {routeProjectId && trackTab === "overview" ? null : view === "ideas" ? (
                  <ActionBoardIdeas
                    ideas={ideasOf(storeItems, ideaScope).filter(item =>
                      [item.ref, item.title, item.description].join(" ").toLowerCase().includes(deferredSearch.trim().toLowerCase()))}
                    scope={ideaScope}
                    projectName={lockedProject?.name ?? routeProject}
                    projectLabel={(id) => projects.find((project) => project.id === id)?.name ?? ""}
                  />
                ) : view === "archived" ? (
                  <ActionBoardArchived
                    scope={ideaScope}
                    projectName={lockedProject?.name ?? routeProject}
                  />
                ) : results && !phoneList ? results(visible) : deco && view === "list" ? (
                  <ActionBoardList
                    falling
                    key={trackTab}
                    emptyText={search.trim() || filtering ? `No ${word}s match these filters.`
                      : currentTrack ? `No ${word}s in this track yet.`
                      : routeProjectId && trackTab === "none" ? `Every ${word} in this project has a track.` : `No ${word}s yet.`}
                    projectLabel={id => projectNames.get(id) ?? ""}
                    trackLabel={id => tracksOfProject.find(t => t.id === id)?.name ?? ""}
                    onQuickCreate={quickCreate}
                    hideSummary
                    hideEmptyGroups={Boolean(search.trim()) || filtering}
                    items={visible}
                    allItems={listItems}
                    sort={sort}
                    scope={boardScope}
                    grouping={grouping}
                    rowCap={search.trim() || filtering || stage !== "open" ? undefined : 5}
                    openId={selectedId}
                    onOpen={openTicket}
                    onMove={moveAction}
                    onCreateSubtask={createSubtask}
                  />
                ) : deco && view === "kanban" ? (
                  <FlowingBoard
                    key={trackTab}
                    items={visible}
                    allItems={listItems}
                    scope={boardScope}
                    finished={boardScope !== null || stageChoice?.scope === stageScope}
                    projectNames={projectNames}
                    selectedId={selectedId}
                    onOpen={openTicket}
                    onMove={moveAction}
                    onQuickCreate={quickCreate}
                  />
                ) : quickCreateView && !phoneKanbanList ? (
                    view === "list" ? (
                      <ActionBoardList
                        library
                        projectLabel={id => projectNames.get(id) ?? ""}
                        trackLabel={id => tracksOfProject.find(t => t.id === id)?.name ?? ""}
                        key={trackTab}
                        onQuickCreate={quickCreate}
                        hideSummary
                        hideEmptyGroups={Boolean(search.trim()) || filtering}
                        items={visible}
                        allItems={listItems}
                        sort={sort}
                        scope={boardScope}
                        grouping={grouping}
                        openId={selectedId}
                        onOpen={openTicket}
                        onMove={moveAction}
                        onCreateSubtask={createSubtask}
                      />
                    ) : (
                      <KanbanBoard
                        projectNames={projectNames}
                        key={trackTab}
                        onQuickCreate={quickCreate}
                        items={visible}
                        selectedId={selectedId}
                        onOpenTicket={openTicket}
                        onOpenDetail={openTicket}
                        onSelect={selectAction}
                        onMove={moveAction}
                        scope={boardScope}
                        onCreateSubtask={createSubtask}
                        allItems={listItems}
                      />
                    )
                ) : filtering && !visible.length && !phoneList ? (
                  <p className="lens-abl-empty">{said(boardScope, "No tickets match these filters.")}</p>
                ) : !phoneList && !visible.length &&
                  routeProjectId &&
                  trackTab !== "all" ? (
                  <p className="lens-board-track-note lens-board-track-empty">
                    {trackTab === "none" ? said(boardScope, "Every ticket in this project has a track.") : said(boardScope, "No tickets in this track yet.")}
                  </p>
                ) : !phoneList && !visible.length ? (
                  <EmptyActionBoard
                    projectId={boardScope}
                    onCreate={() => createAction()}
                    onCreateLinear={() => createAction("linear")}
                  />
                ) : view === "list" || phoneKanbanList ? (
                  // Preserve the global list’s inline subtasks and detail companion.
                  <TickTickActionList
                    flat={grouping === "flat" && view === "list"}
                    projectNames={projectNames}
                    sort={view === "list" ? sort : "triage"}
                    singleStatus={view === "kanban"}
                    phoneToolbar={phoneList ? {
                      searching: !!deferredSearch.trim(),
                      results,
                      render: statuses => <div className="lens-board-phone-toolbar">
                        {statuses && <div className="lens-board-phone-options">{statuses}</div>}
                      </div>,
                    } : undefined}
                    items={visible}
                    projects={projects}
                    selectedId={selectedId}
                    onSelect={openTicket}
                    onMove={moveAction}
                    scope={boardScope}
                    allItems={listItems}
                    onCreateSubtask={createSubtask}
                  />
                ) : view === "kanban" ? (
                  <KanbanBoard
                    projectNames={projectNames}
                    items={visible}
                    selectedId={selectedId}
                    onOpenDetail={openTicket}
                    onSelect={selectAction}
                    onMove={moveAction}
                    scope={boardScope}
                    onCreateSubtask={createSubtask}
                    allItems={listItems}
                  />
                ) : (
                  <CalendarProjection
                    items={visible}
                    selectedId={selectedId}
                    onSelect={openTicket}
                  />
                )}
              </>}
              </ProjectBoardFilters>
              </div>
    ),
    // In Ideas the only way in is the jot box (gate 2, fix 5): no New action there.
    NewTicket: <>
            {view === "ideas" || view === "archived" || (deco && captureMode === "idle") ? null : <ActionBoardAssistantBar
              projectId={boardScope}
              assistantMessages={assistantMessages}
              assistantSessionId={assistantSessionId}
              error={assistantError}
              mode={captureMode}
              onModeChange={setCaptureMode}
              onManual={() => createAction()}
              onRefreshHistory={refreshAssistantHistory}
              onSubmit={createActionsFromAssistant}
              running={assistantRunning}
            />}
    </>,
  };
  const board = (
    <div
      {...(theme && { ...theme, "data-lens-theme-scope": "" })}
      data-lens-opening-pending={
        itemsPending || projectsPending || columnsPending || tracksApi.initialPending ? "" : undefined
      }
      className={cn(
        "lens-board-surface", deco ? "board-deco lens-set" : "ab-library",
        !lockedProject && !deco && "ab-standalone",
        "u-row u-min-h-0",
      )}
      style={lockedProject ? undefined : { height: "100%" }}
    >
      <main className="u-stack u-min-w-0 u-flex-1">
        <div className="u-min-h-0 u-flex-1">
          <section className="u-relative u-stack u-min-h-0" style={lockedProject ? undefined : { height: "100%" }}>
            <TaskDiscussionSummaries tasks={summaryTasks}>
              <BoardPlace shown={{ scroll, items: filteredItems, scope: boardScope, filter: listFilter, stage, project: lockedProject?.name ?? (routeProject || null), projectNames,
                open: openTicket, move: moveAction, create: () => createAction() }} parts={parts}>
                <div className={scroll}>{parts.Toolbar}{parts.Tracks}{parts.Tickets}</div>
                {parts.NewTicket}
              </BoardPlace>
            </TaskDiscussionSummaries>
          </section>
        </div>
      </main>
    </div>
  );
  return lockedProject ? board : <ThemeScope value={theme}>{board}</ThemeScope>;
}

/** Both projections read the toolbar's filters and the same discussion summary snapshot. */
function ProjectBoardFilters({ scope, items, filter, stage, children }: {
  scope: string | null;
  items: ActionItem[];
  filter: ListFilter;
  stage: LibraryStage;
  children(items: ActionItem[], filtering: boolean): ReactNode;
}) {
  const ctx = useListContext(scope);
  const revision = useActionColumnsRevision();
  const visible = useMemo(() => filterListItems(items, filter, ctx).filter(item => inLibraryStage(item, stage)),
    [items, filter, ctx, revision, stage]);
  return <>{children(visible, listFilterActive(filter) || (stage !== "open" && stage !== "all"))}</>;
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
];
const PROJECT_BOARD_VIEWS = VIEW_TOGGLES.filter(toggle => toggle.id !== "calendar");
const PROJECT_CALENDAR = VIEW_TOGGLES.filter(toggle => toggle.id === "calendar");

/**
 * The board’s view switch (the shared toolbar and,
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
}: ExtensionHeaderControlsProps) {
  const surfaceParams = contract?.params ?? pane.params ?? {};
  const phone = usePhoneBoard();
  const route = boardRoute(surfaceParams, null);
  if (phone && (route.view === "list" || route.view === "kanban") && route.routeTrack !== "overview") return null;
  return <ActionBoardControls params={surfaceParams} />;
}

/**
 * Echo search keystrokes immediately in local input state while committing the
 * board route/filter update inside a non-blocking React transition.
 * External route changes still resync the input without clobbering in-flight
 * typing.
 */
export function useDeferredSearchInput(externalValue: string, onCommit: (next: string) => void) {
  const [value, setValue] = useState(externalValue);
  const externalRef = useRef(externalValue);
  externalRef.current = externalValue;
  const pendingRef = useRef<string[]>([]);

  useEffect(() => {
    const queue = pendingRef.current;
    const idx = queue.indexOf(externalValue);
    if (idx !== -1) {
      queue.splice(0, idx + 1);
      return;
    }
    queue.length = 0;
    setValue(externalValue);
  }, [externalValue]);

  const onChange = useCallback(
    (next: string) => {
      if (next !== externalRef.current) {
        pendingRef.current.push(next);
        if (pendingRef.current.length > 64) {
          pendingRef.current.splice(0, pendingRef.current.length - 64);
        }
      }
      setValue(next);
      startTransition(() => {
        onCommit(next);
      });
    },
    [onCommit],
  );

  return [value, onChange] as const;
}

/** The host owns the pane title and count. Both board surfaces share the in-page controls. */
function ActionBoardControls({ params }: { params: Record<string, unknown> }) {
  const [storeItems] = usePersistentActionItems();
  const items = useMemo(() => storeItems.filter(onBoard), [storeItems]);
  const route = boardRoute(params, null);
  const { filter, routeProject, routeProjectId, routeTrack, search, view } = route;
  const [listFilter] = useSavedFilters(routeProjectId || (filter === "noproject" ? "" : null), view);
  const { tracks } = useActionBoardTracks(Boolean(routeProjectId));
  const trackTab = resolveTrackTab(
    routeTrack,
    routeProjectId ? projectTracks(tracks, routeProjectId) : [],
  );
  // Filters that read kinds run again when the boards' columns land (C37).
  // Defer filtering on the search query so keystrokes commit immediately even
  // when route updates arrive through an external layout/param store.
  const deferredSearch = useDeferredValue(search);
  const filteredItems = useFilteredActionItems(items, { filter, routeProject, routeProjectId, search: deferredSearch, track: trackTab });
  const overview = Boolean(routeProjectId) && trackTab === "overview";
  const searchBoardItems = useLensRuntimeOptional()?.actionItems?.searchBoardItems;
  const ranked = search.trim() && (view === "list" || view === "kanban") && !overview && searchBoardItems;
  return (
    <SectionHeaderCount
      className="lens-board-header-controls u-row u-flex-1 u-min-w-0 u-gap-3"
      style={{ height: "100%" }}
      leading={<List className="lens-board-rail-heading-glyph u-shrink-0" />}
      title={routeProject || filterTitle(filter)}
      titleAs="h1"
      titleClassName="lens-board-header-title u-min-w-0 u-truncate"
      count={ranked ? null : countedActionItems(decisionScope(filteredItems, listFilter), decisionScope(items, listFilter)).length}
      countClassName="lens-board-header-count"
    />
  );
}

/** The Ideas door: its count; pressed, the board shows Ideas; again, the List. */
function IdeasDoor({ projectId, view, count, onChoose }: { projectId: string; view: ActionView; count: number; onChoose(view: ActionView): void }) {
  return (
    <button type="button" className="lens-board-ideas-door" aria-pressed={view === "ideas"}
      aria-label={`Ideas: ${count}`} title={said(projectId, "Not yet tickets. Never counted anywhere.")}
      onClick={() => onChoose(view === "ideas" ? "list" : "ideas")}>
      <Lightbulb aria-hidden="true" />
      <span>Ideas</span>
      <b>{count}</b>
    </button>
  );
}

/** Dedicated Archived view toggle (D-112a): hidden from active columns & counts. */
function ArchivedDoor({ projectId, view, onChoose }: { projectId: string; view: ActionView; onChoose(view: ActionView): void }) {
  return (
    <button type="button" className="lens-board-ideas-door" aria-pressed={view === "archived"}
      aria-label={said(projectId, "Archived tickets")} title={said(projectId, "Archived duplicate or superseded tickets (history preserved, restorable).")}
      onClick={() => onChoose(view === "archived" ? "list" : "archived")}>
      <Archive aria-hidden="true" />
      <span>Archived</span>
    </button>
  );
}

export const GROUPINGS: ReadonlyArray<{ id: ListGrouping; label: string }> = [
  { id: "status", label: "Status" },
  { id: "story", label: "Stories" },
  { id: "assignee", label: "Owner" },
  { id: "priority", label: "Priority" },
  { id: "type", label: "Type" },
];

/** Joins the board's own numbers, route and filter to the one line Deco shows over it. */
function DecoBoardBar({ project, projects, params, writeParams, view, items, matching, whole, filter, setFilter, grouping, stage, chooseStage,
  sort, setSort, ideaCount, onNew, onAssist }: {
  project: LockedProject | null;
  projects: ProjectMeta[];
  params: Record<string, unknown>;
  writeParams(next: Record<string, unknown>): void;
  view: ActionView;
  items: ActionItem[];
  matching: ActionItem[];
  whole: ActionItem[];
  filter: ListFilter;
  setFilter(next: ListFilter): void;
  grouping: ListGrouping;
  stage: LibraryStage;
  chooseStage(next: LibraryStage): void;
  sort: ListSort;
  setSort(next: ListSort): void;
  ideaCount: number;
  onNew(): void;
  onAssist(): void;
}) {
  const route = boardRoute(params, project);
  const ctx = useListContext(route.routeProjectId || (route.filter === "noproject" ? "" : null));
  const revision = useActionColumnsRevision();
  const counts = useMemo(() => summaryCounts(items, ctx, filter), [items, ctx, filter, revision]);
  const totals = useMemo(() => libraryCounts(filterListItems(matching, filter, ctx), whole), [matching, whole, filter, ctx, revision]);
  const write = (patch: Record<string, unknown>) =>
    writeParams({ filter: route.filter, q: route.search, view, group: grouping,
      ...(!project && { project: route.routeProject, projectId: route.routeProjectId }), ...patch });
  const offBoard = view === "ideas" || view === "archived";
  const chooseProject = (id: string) => write({ projectId: id, project: projects.find(p => p.id === id)?.name ?? "", track: "all", filter: "all" });
  return <BoardBar word={wordOf(route.routeProjectId)} view={view} onView={next => write(route.routeTrack === "overview" ? { view: next, track: "all" } : { view: next })}
    query={route.search} onQuery={q => write({ q })}
    filter={offBoard ? null : <SummaryAndFilters projectId={route.routeProjectId} counts={counts} items={items} filter={filter} setFilter={setFilter} variant="button" />}
    chips={!offBoard && listFilterActive(filter) ? <FilterChips filter={filter} change={setFilter} /> : null}
    projects={project ? undefined : projects} project={route.routeProjectId} onProject={chooseProject}
    scopeName={project ? null : route.routeProject || (route.filter === "all" ? null : filterTitle(route.filter))} onClearScope={() => chooseProject("")}
    stage={stage} onStage={next => { chooseStage(next); if (offBoard) write({ view: "list" }); }} totals={totals}
    sort={sort} onSort={setSort} grouping={grouping} onGroup={group => write({ group })}
    ideas={ideaCount} archived={readTicketViewPrefs().showArchived || view === "archived"}
    onNew={offBoard ? undefined : onNew} onAssist={offBoard ? undefined : onAssist} />;
}

/** Both boards use the same visual frame. Opening stays with the host of each action. */
function BoardToolbar({ phone, project, projects, params, writeParams, items, matching, whole, filter, setFilter,
  grouping, stage, chooseStage, ideaCount, trackId, sortControl, quickCreate, onNewAction }: {
  phone: boolean;
  sortControl: ReactNode;
  project: LockedProject | null;
  projects: ProjectMeta[];
  params: Record<string, unknown>;
  writeParams(next: Record<string, unknown>): void;
  items: ActionItem[];
  matching: ActionItem[];
  whole: ActionItem[];
  filter: ListFilter;
  setFilter(next: ListFilter): void;
  stage: LibraryStage;
  grouping: ListGrouping;
  chooseStage(next: LibraryStage): void;
  ideaCount: number;
  trackId: string;
  quickCreate?: QuickCreate;
  onNewAction(): void;
}) {
  const openSurface = useOpenTiledExtensionSurface();
  const [expanded, setExpanded] = useState(false);
  const route = boardRoute(params, project);
  const ctx = useListContext(route.routeProjectId || (route.filter === "noproject" ? "" : null));
  const revision = useActionColumnsRevision();
  const [adding, setAdding] = useState<BoardIntent | null>(null);
  const quickColumns = project && quickCreate && route.view === "list" && grouping === "flat"
    ? statusGroups([], ctx, true) : [];
  const counts = useMemo(() => summaryCounts(items, ctx, filter), [items, ctx, filter, revision]);
  const totals = useMemo(() => libraryCounts(filterListItems(matching, filter, ctx), whole),
    [matching, whole, filter, ctx, revision]);
  const write = (patch: Record<string, unknown>) =>
    writeParams({ filter: route.filter, q: route.search, view: route.view, group: grouping,
      ...(!project && { project: route.routeProject, projectId: route.routeProjectId }), ...patch });
  const overview = route.routeTrack === "overview";
  const ideas = route.view === "ideas" && !overview;
  const archived = route.view === "archived" && !overview;
  const offBoard = ideas || archived;
  const chooseView = (view: ActionView) => write(overview ? { view, track: "all" } : { view });
  const select = (key: LibraryStage) => {
    chooseStage(stage === key && !offBoard && key !== "open" ? "open" : key);
    if (offBoard) chooseView("list");
  };
  const clear = () => {
    chooseStage(route.filter === "done" ? "done" : "open");
    setFilter(EMPTY_LIST_FILTER);
    write({ q: "", ...(offBoard && { view: "list" }) });
  };
  const lanes = Object.keys(libraryLanes) as (keyof typeof libraryLanes)[];
  const quickAdd = (key: keyof typeof libraryLanes) => {
    const column = quickColumns.find(group => (key === "todo" || key === "backlog") && group.status === key);
    return column && project && <QuickAddButton key={key} name={column.label} label={phone ? libraryLanes[key] : undefined}
      open={adding?.target === key} onToggle={() => setAdding(adding?.target === key ? null : captureBoardIntent(project.id, key))} />;
  };
  return <div className="ab-frame" role="toolbar" aria-label={project ? project.name + " board" : "Action Board"}>
    {!project && <div className="ab-workspace">
      <Layers aria-hidden="true" size={18} />Workspace <span>/</span>
      <label><select aria-label="Board project" value={route.routeProjectId} onChange={event => {
        const id = event.target.value;
        write({ projectId: id, project: projects.find(p => p.id === id)?.name ?? "", track: "all", filter: "all" });
      }}>
        <option value="">All projects</option>
        {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select><ChevronDown size={14} /></label>
    </div>}
    <div className="ab-cover">
      <div><h2 className="lens-board-project-heading">Action Board</h2>
        <p>{totals.open} open {said(route.routeProjectId, totals.open === 1 ? "ticket" : "tickets")} · {project?.name || route.routeProject || (route.filter === "all" ? projects.length + " projects" : filterTitle(route.filter))}</p>
      </div>
      <div className="ab-actions">
        <IdeasDoor projectId={route.routeProjectId} view={overview ? "list" : route.view} count={ideaCount} onChoose={chooseView} />
        {(readTicketViewPrefs().showArchived || archived) &&
          <ArchivedDoor projectId={route.routeProjectId} view={overview ? "list" : route.view} onChoose={chooseView} />}
        {!offBoard && <button type="button" className="lens-board-new-btn" title={said(route.routeProjectId, "New ticket")} aria-label={said(route.routeProjectId, "New ticket")}
          disabled={!!project && !openSurface}
          onClick={() => project ? openSurface?.("lens.action-board", "action-board-new", { projectId: project.id, project: project.name, trackId }) : onNewAction()}>
          <Plus aria-hidden="true" size={16} />{said(route.routeProjectId, "New ticket")}
        </button>}
      </div>
    </div>
    {!overview && <div className="ab-mast" data-phone={phone || undefined} role="group" aria-label="Filter by stage">
      {phone && <div className="ab-strip" data-stage={ideas ? "ideas" : stage}>
        {(ideas || !(stage in libraryLanes)) && <ProjectLandscape index={0} />}
        {lanes.map(quickAdd)}
      </div>}
      {lanes.map(key => (
        <div className="ab-lane" key={key}>
          <button type="button" data-stage={key} aria-label={`${libraryLanes[key]} ${totals[key]}`}
            aria-pressed={!ideas && stage === key} onClick={() => select(key)}>
            <span>{libraryLanes[key]}</span><b>{totals[key]}</b>
            {!phone && !ideas && stage === key && <i><Check size={15} aria-hidden="true" /></i>}
          </button>
          {!phone && quickAdd(key)}
        </div>
      ))}
    </div>}
    {!overview && adding && quickCreate && quickColumns.some(c => c.status === adding.target) &&
      <QuickAddForm key={adding.target} intent={adding} create={quickCreate} onClose={() => setAdding(null)} />}
    <div className="ab-command">
      <div className="ab-views">
        <ActionBoardViewToggles toggles={PROJECT_BOARD_VIEWS} view={route.view} onChoose={chooseView} />
        <ActionBoardViewToggles compact={!!project} className="ab-calendar" toggles={PROJECT_CALENDAR} view={route.view} onChoose={chooseView} />
      </div>
      <ToolbarSearch projectId={route.routeProjectId} query={route.search} onChange={q => write({ q })} />
      <button className="ab-options" type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <Filter size={16} aria-hidden="true" />Filters
      </button>
    </div>
    <div className="ab-tray lens-board-project-toolbar" data-expanded={expanded}>
      <SummaryAndFilters projectId={route.routeProjectId} counts={counts} items={items} filter={filter} setFilter={setFilter} variant="toolbar" />
      {sortControl}
      {route.view === "list" &&
        <div className="lens-board-segment" role="group" aria-label="Group by">
          {GROUPINGS.filter(group => project || group.id === "status").map(({ id, label }) => (
            <button key={id} type="button" className="lens-board-view-btn" aria-pressed={grouping === id}
              data-active={grouping === id ? "true" : "false"} onClick={() => write({ group: grouping === id ? "flat" : id })}>{label}</button>
          ))}
        </div>}
    </div>
    {!overview && <div className="ab-scopes">
      {(Object.keys(libraryScopes) as (keyof typeof libraryScopes)[]).map(key =>
        <button key={key} type="button" data-stage={key} aria-label={`${libraryScopes[key]} ${totals[key]}`} aria-pressed={!ideas && stage === key}
          onClick={() => select(key)}>{libraryScopes[key]} <span>{totals[key]}</span></button>)}
      {((stage !== "open" && stage !== "all" && route.filter !== "done") || route.search || listFilterActive(filter)) &&
        <button type="button" className="ab-reset" aria-label="Reset board filters" onClick={clear}>Clear <X size={13} /></button>}
      <span aria-live="polite">{ideas ? ideaCount + " ideas" : totals[stage] + said(route.routeProjectId, totals[stage] === 1 ? " ticket" : " tickets")}</span>
    </div>}
  </div>;
}

/**
 * The project toolbar's search. On a narrow toolbar it is the search icon,
 * opening into the field only while focused (Reviewer's R2 hold: an open field
 * left over the pills after blur took their clicks). A query left behind
 * shows as a marked icon named "Search: <query>"; clicking it reopens the
 * field with the query; Escape empties it.
 */
function ToolbarSearch({ projectId, query, onChange }: { projectId: string; query: string; onChange(next: string): void }) {
  const [open, setOpen] = useState(false);
  const [value, handleChange] = useDeferredSearchInput(query, onChange);
  const label = value ? `Search: ${value}` : said(projectId, "Search tickets");
  return (
    <div className="lens-board-search-wrap u-relative" data-open={open || undefined} data-query={value ? "true" : undefined} title={value ? label : undefined}>
      <Search className="lens-board-search-icon" />
      <Input className="lens-board-search-input" aria-label={label} placeholder={said(projectId, "Search tickets…")}
        value={value} onChange={(event) => handleChange(event.target.value)}
        onFocus={() => setOpen(true)} onBlur={() => setOpen(false)}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || !value) return;
          event.preventDefault();
          event.stopPropagation();
          handleChange("");
        }} />
    </div>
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
  // The ticket's own rail tab: its number and a short title (the hand check in the earlier design);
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
  const hasPopupHost = useHasTicketPopupHost();
  const canPopOut = Boolean(surfaceId && task && hasPopupHost);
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
    return loaded ? <p role="status">{`Task ${taskRef} is unavailable.`}</p> : <TicketComing item={null} alias={taskRef} />;
  }
  const threadId = contract.params.openThreadId;
  return (
    <div ref={panel} data-lens-opening-pending={loaded ? undefined : ""} className="lens-board-task-tab u-stack u-min-h-0" data-frame-owns-identity={framed ? "true" : undefined}>
      <TicketFrameControls.Provider value={framed ? { taskId: task.id, popOut, keepOpen } : null}>
        <TaskDiscussionSummaries tasks={[]} initialCommentThread={typeof threadId === "string" ? { taskId: task.id, threadId } : undefined}>
          <ActionBoardItemDetail
            selected={task}
            selectedId={task.id}
            selection={selection}
            outsideBoard
            initialThreadRef={threadRef}
            threadOpenRequest={typeof contract.params.threadOpenRequest === "string" ? contract.params.threadOpenRequest : undefined}
            onClose={close}
          />
        </TaskDiscussionSummaries>
      </TicketFrameControls.Provider>
    </div>
  );
}

/** The global board companion follows its board instance’s selection. */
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
 * selection and the ticket's one draft: the pop-up's content (revision 4: "both places use the same
 * ticket component; headers differ only in controls").
 */
export function ActionBoardTicketDetail({ taskId, initialTask, initialThreadRef, headerActions, showBack = true, outsideBoard = false, onClose }: {
  taskId: string;
  initialTask?: PersistedActionItem | ActionItem;
  initialThreadRef?: string;
  headerActions?: ReactNode;
  showBack?: boolean;
  outsideBoard?: boolean;
  onClose(): void;
}) {
  const runtime = useLensRuntimeOptional();
  const entityDoor = runtime?.actionItems ?? null;
  const items = useCachedActionBoardItems();
  const authoritativeReadVersion = useSyncExternalStore(
    subscribeActionBoardAuthoritativeRead,
    readActionBoardAuthoritativeReadVersion,
    readActionBoardAuthoritativeReadVersion,
  );
  const { ticket: liveEntity, missing: entityMissing } = useBoardTicketEntity(taskId, entityDoor, {
    enabled: Boolean(entityDoor && (entityDoor.getBatch || entityDoor.get)),
    revalidateOnMount: true,
  });
  const cachedFromBoard = items.find((item) => item.id === taskId) ?? null;
  const liveTask = useMemo(
    () => (liveEntity ? normalizeActionItem(liveEntity) : null),
    [liveEntity],
  );
  const cachedTask = liveTask ?? cachedFromBoard;
  const baselineRef = useRef<{ taskId: string; readVersion: number; observedInCache: boolean }>({
    taskId,
    readVersion: authoritativeReadVersion,
    observedInCache: cachedTask !== null,
  });
  if (baselineRef.current.taskId !== taskId) {
    baselineRef.current = {
      taskId,
      readVersion: authoritativeReadVersion,
      observedInCache: cachedTask !== null,
    };
  } else if (cachedTask !== null) {
    baselineRef.current.observedInCache = true;
  }
  useEffect(() => {
    // Only fall back to full board list on legacy runtimes without single-ticket get/getBatch.
    if (!cachedTask && !entityDoor?.getBatch && !entityDoor?.get) {
      void refreshActionBoardItems();
    }
  }, [cachedTask, entityDoor, taskId]);
  const fallbackTask = useMemo(
    () => (initialTask && initialTask.id === taskId ? normalizeActionItem(initialTask) : null),
    [initialTask, taskId],
  );
  const initialRetired =
    entityMissing ||
    baselineRef.current.observedInCache ||
    authoritativeReadVersion > baselineRef.current.readVersion;
  const task = cachedTask ?? (initialRetired ? null : fallbackTask);
  const selection = useMemo(() => createMemoryBoardScope(taskId).selection, [taskId]);
  if (!task) return <p role="status" className="lens-ticket-popup-status">This ticket is no longer on the board.</p>;
  return (
    <ActionBoardItemDetail selected={task} selectedId={task.id} selection={selection} onClose={onClose}
      headerActions={headerActions} showBack={showBack} outsideBoard={outsideBoard} initialThreadRef={initialThreadRef} />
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
    if (story.metadata?.workShape === "general") throw new Error(said(story.egregoreProjectId, "Only tickets can have subtasks."));
    if (!story.egregoreProjectId) throw new Error("Set the parent task’s project before adding a subtask.");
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
      metadata: { ticketType: "issue" },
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
 * One per ticket, the same through every render.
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

type ItemDetailProps = DetailPanelProps & {
  headerActions?: ReactNode;
  showBack?: boolean;
  outsideBoard?: boolean;
  selected: ActionItem | null;
  selectedId: string | null;
  initialThreadRef?: string;
  threadOpenRequest?: string;
  /** How many open cards this one is inside. */
  depth?: number;
  /** The tickets open above this one: never drawn again below it (a stored cycle cannot loop). */
  ancestors?: ReadonlySet<string>;
};

/** The ticket as a whole, or that it is still being loaded: a lean ticket is never drawn, nor edited, as an empty one. */
function ActionBoardItemDetail(props: ItemDetailProps) {
  const { state, ticket, again } = useWholeTicket(props.selected, normalizeActionItem);
  if (state === "whole") return <WholeItemDetail {...props} selected={ticket} />;
  if (state === "loading") return <TicketComing item={props.selected} />;
  return (
    <p role="status" className="lens-ticket-popup-status">
      This ticket could not be loaded. <Button size="sm" variant="outline" onClick={again}>Try again</Button>
    </p>
  );
}

function WholeItemDetail({
  placement = "companion", selection, selected, selectedId, initialThreadRef, threadOpenRequest, onClose, depth = 0, ancestors = NO_ANCESTORS,
  headerActions = null, showBack = true, outsideBoard = false,
}: ItemDetailProps) {
  // When opened outside the board (e.g. from a chip on the phone), read already-cached
  // items for parent/subtask context without triggering a 1.8 MB `board.items_list` read.
  const items = useActionBoardItemsForDetail(!outsideBoard);
  const openTaskTab = useOpenTaskTabOptional();
  const [changingOwner, setChangingOwner] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [changingStatus, setChangingStatus] = useState(false);
  // A Move to Ideas in flight: shares the status control's busy state.
  const [movingToIdeas, setMovingToIdeas] = useState(false);
  const editRevision = useRef(0);
  const editing = editingId !== null && editingId === selectedId;
  const fullTicket = placement === "page" || placement === "companion";
  // The page in halves changes every field where it stands, so it needs what can be chosen.
  const inHalves = useDecoTicket() && fullTicket;
  const { projects } = useActionBoardProjects(editing || inHalves || (fullTicket && Boolean(selected?.egregoreProjectId)));
  const { tracks, status: tracksStatus } = useActionBoardTracks(editing || inHalves || Boolean(selected?.trackId));
  const [saveError, setSaveError] = useState<string | null>(null);
  // A quiet outcome shown on the ticket (Move to Ideas landed).
  const [notice, setNotice] = useState<string | null>(null);
  const [deleteState, setDeleteState] = useState<ActionDeleteState>({ phase: "idle", error: null });

  const { editor, session } = useActionBoardDraft(selected);
  const draft = editor.draft;
  const dirty = isDraftDirty(editor);
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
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
    setMovingToIdeas(false);
    setNotice(null);
    // An owner change still in flight belongs to the task it was made on.
    setChangingOwner(false);
    setSaveError(null);
    setDeleteState({ phase: "idle", error: null });
    editOpened.current = null;
    return () => { visitRef.current += 1; };
  }, [selectedId]);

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
    const currentEditor = session.read();
    const editedFields = new Set<string>(unacceptedEditedFields(currentEditor));
    if (saved.title !== currentEditor.base.title) editedFields.add("title");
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
    dispatchBoardGesture(intent, () => {
      if (saved.status !== selected.status) throw new Error(said(selected.egregoreProjectId, "Move the ticket separately from editing."));
      return saveActionBoardItem(
        { ...selected, ...saved, updatedAt: now },
        gestureVisit(intent),
        {
          editedFields,
          expectedUpdatedAt: selected.updatedAt,
          expectedProjectId: selected.egregoreProjectId || "",
        },
      );
    }, { currentScope: () => cachedItemScope(itemId) }).then(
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
  }, [draft, selected, selection, session, items]);

  // A pick from the status menu carries the intent taken when THAT menu
  // opened (held through rerenders): resolved now against the ticket.
  const changeStatus = async (status: ActionStatus, opened: BoardIntent) => {
    if (!selected || changingStatus || movingToIdeas || status === editor.base.status) return;
    const visit = visitRef.current;
    const inVisit = () => visitRef.current === visit && selection.read() === selected.id;
    const itemId = opened.target || selected.id;
    setSaveError(null);
    setChangingStatus(true);
    try {
      const saved = normalizeActionItem(
        await dispatchBoardGesture(opened, () => {
          checkMove(selected, status, items);
          return updateActionBoardItem(itemId, { status }, gestureVisit(opened));
        }, {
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

  // Move to Ideas from the ticket's own status menu: the row and card menus'
  // store call (idea: true), sent with the intent taken when THAT menu opened
  // (its runtime visit, project and ticket). It is refused if the ticket is
  // not the open one, moved to another project since (checked against the
  // cache here and inside the store's write by expectedProjectId), or has
  // unsaved edits or an unsent Discussion reply. It shares the status
  // control's busy state. Once it lands the detail stays open, every draft in
  // it (edits, Discussion and Updates replies, hidden thread replies) kept,
  // and says "Moved to Ideas" (Reviewer hold 3: nothing is closed for the person).
  const sendToIdeas = (opened: BoardIntent, unsentReply: () => boolean = () => false) => {
    if (!selected || depth !== 0 || changingStatus || movingToIdeas || selected.idea) return;
    const itemId = selected.id;
    if (opened.target !== itemId) return;
    const visit = visitRef.current;
    const inVisit = () => visitRef.current === visit && selection.read() === itemId && boardIntentCurrent(opened);
    if (dirtyRef.current) {
      setSaveError("Not moved to Ideas: save or cancel your edits first.");
      return;
    }
    if (unsentReply()) {
      setSaveError("Not moved to Ideas: send or clear your Discussion reply first.");
      return;
    }
    setSaveError(null);
    setNotice(null);
    setMovingToIdeas(true);
    const pending = moveToIdeas({ id: itemId, egregoreProjectId: opened.scope }, opened, {
      currentScope: () => cachedItemScope(itemId),
    });
    reportBoardGesture(opened, pending, (message) => {
      if (inVisit()) setSaveError("Not moved to Ideas: " + message);
    }, backendRefusalText);
    pending.then(() => {
      if (inVisit()) setNotice("Moved to Ideas. It is off the board and out of every count.");
    }, () => undefined).finally(() => {
      if (visitRef.current === visit) setMovingToIdeas(false);
    });
  };

  // A subtask opened inline under its story: Move to Ideas writes nothing
  // here and says where it can be done, so the card and its drafts stay.
  const pointToOwnDetail = () => {
    if (!selected) return;
    setSaveError(null);
    setNotice(`To move ${selected.ref ?? "this subtask"} to Ideas, open it on its own: here it would leave this story and close this card.`);
  };

  const commentsPort = useRuntimeCommentsPort();
  const offerUndo = useCallback((ref: string | null, deleted: { id: string; deletion: string }, intent: BoardIntent) => {
    const popup = readTicketPopup()?.taskId === deleted.id;
    offerTicketUndo({
      ref, deleted, visit: gestureVisit(intent),
      reopen: () => {
        if (openTicketAnywhere(deleted.id, popup ? "popup" : "rail") === "fallback") selection.write(deleted.id);
      },
    });
  }, [selection]);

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
    const currentScope = () => cachedItemScope(taskId);
    dispatchBoardGesture(intent, async () => {
      const visit = gestureVisit(intent);
      if (!visit.door.sharedDiscussionsEnabled) return deleteActionBoardItem(taskId, {}, visit);
      const keeps = await boardKeepsDeleted(visit);
      if (keeps) return "ask" as const;
      // The board did not say. It keeps the ticket if it can, and otherwise refuses before anything is deleted.
      if (keeps === null) {
        try {
          return await deleteActionBoardItemWithUndo(taskId, visit);
        } catch (error) {
          if (!undoUnavailable(error)) throw error;
        }
      }
      return deleteActionBoardItem(taskId, {}, visit);
    }, { currentScope }).then(
      async (answer) => {
        if (answer === "ask") {
          const comments = await countComments(commentsPort, taskId);
          if (inVisit()) setDeleteState({ phase: "confirm-hide", taskId, intent, alias, comments, busy: false, error: null });
          return;
        }
        if (answer) offerUndo(alias, answer, intent);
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
  }, [commentsPort, finishDelete, offerUndo, selected, selection]);

  const deleteHiding = useCallback(() => {
    if (deleteState.phase !== "confirm-hide" || deleteState.busy) return;
    const confirmed = deleteState;
    const { taskId, intent, alias } = confirmed;
    const visit = visitRef.current;
    const inVisit = () => visitRef.current === visit && selection.read() === taskId && boardIntentCurrent(intent);
    if (!inVisit()) {
      setDeleteState({ phase: "idle", error: null });
      return;
    }
    setDeleteState({ ...confirmed, busy: true, error: null });
    dispatchBoardGesture(intent, () => deleteActionBoardItemWithUndo(taskId, gestureVisit(intent)), {
      currentScope: () => cachedItemScope(taskId),
    }).then(
      (deleted) => {
        offerUndo(alias, deleted, intent);
        if (inVisit()) finishDelete();
      },
      (error: unknown) => {
        if (!inVisit() || (error instanceof BoardGestureRefused && error.silent)) return;
        setDeleteState(error instanceof BoardGestureRefused
          ? { phase: "idle", error: `Not deleted: ${error.message}` }
          : { ...confirmed, busy: false, error: `Not deleted: ${backendText(error)}` });
      },
    );
  }, [deleteState, finishDelete, offerUndo, selection]);

  // The board switched while the older question is open: it no longer says what happens.
  useEffect(() => {
    const changed = (event: Event) => {
      if ((event as CustomEvent<{ sharedDiscussions?: boolean } | null>).detail?.sharedDiscussions !== true) return;
      setDeleteState((state) => state.phase === "confirm-threads" && !state.busy ? { phase: "idle", error: null } : state);
    };
    window.addEventListener(LENS_ACTION_ITEMS_REFRESH_EVENT, changed);
    return () => window.removeEventListener(LENS_ACTION_ITEMS_REFRESH_EVENT, changed);
  }, []);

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

  // Operator Close / Abandon / Reopen goes through the board's intent-fenced
  // store writer and reconciles the detail draft immediately upon commit.
  const lifecycleUpdate: TicketUpdateFn = useCallback(
    async (id, patch, options, intent) => {
      const opened =
        intent ??
        (selected && selected.id === id
          ? openedIntentFor(selected)
          : captureBoardIntent(options.expectedProjectId ?? "", id));
      const persisted = await dispatchBoardGesture(
        opened,
        () => updateActionBoardItem(id, patch, gestureVisit(opened), options),
        { currentScope: () => cachedItemScope(id) },
      );
      const saved = normalizeActionItem(persisted);
      if (saved) session.update((current) => reconcileDraftEditor(current, saved));
      return persisted;
    },
    [selected, session],
  );

  // The owner changes through the board's own item update, as the status does.
  const assign = (id: string) => {
    if (!selected || changingOwner || id === editor.base.assignee.id) return;
    const opened = openedIntentFor(selected);
    const visit = visitRef.current;
    const itemId = selected.id;
    const inVisit = () => visitRef.current === visit && selection.read() === itemId;
    setSaveError(null);
    setChangingOwner(true);
    dispatchBoardGesture(opened, () => updateActionBoardItem(itemId, { assignee: normalizeAssignee(id) }, gestureVisit(opened)), {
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

  // Single fields, changed where they stand: the board's own update, against the ticket as it was drawn.
  const patchItem = async (patch: Partial<DraftAction>) => {
    if (!selected) return;
    const opened = openedIntentFor(selected);
    const itemId = selected.id;
    try {
      const saved = normalizeActionItem(await dispatchBoardGesture(opened, () => updateActionBoardItem(itemId, patch, gestureVisit(opened)), {
        currentScope: () => cachedItemScope(itemId),
      }));
      if (saved) session.update((current) => reconcileDraftEditor(current, saved));
    } catch (error) {
      if (!boardIntentCurrent(opened) || (error instanceof BoardGestureRefused && error.silent)) return;
      throw new Error(backendText(error));
    }
  };

  const below = useMemo(() => new Set([...ancestors, ...(selectedId ? [selectedId] : [])]), [ancestors, selectedId]);
  const subtasks = useMemo(
    () => (selectedId ? taskChildren(items, selectedId, ancestors) : []),
    [ancestors, items, selectedId],
  );
  const path = useMemo(() => (selected && depth === 0 ? taskPath(items, selected) : []), [depth, items, selected]);
  const story = path.at(-1);
  const pathProgress = useMemo(() => (story ? storyProgress(taskChildren(items, story.id, NO_ANCESTORS)) : null), [items, story]);

  const detail = (
    <ActionDetail
      headerActions={headerActions}
      showBack={showBack}
      outsideBoard={outsideBoard}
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
          outsideBoard={outsideBoard}
          onClose={NOOP}
        />
      )}
      onOpenOwn={outsideBoard ? null : openTaskTab ? (item) => { if (item.ref) openTaskTab(item.ref); } : null}
      onOpenTask={(item) => {
        if (outsideBoard) openLinkedTicketPopup(item, null);
        else if (openTaskTab && item.ref) openTaskTab(item.ref);
        else selection.write(item.id);
      }}
      changingOwner={changingOwner}
      onAssign={assign}
      onLifecycleUpdate={lifecycleUpdate}
      onPatch={patchItem}
      pathProgress={pathProgress}
      // The board adds subtasks to stories only (one level is stored today).
      onAddSubtask={selected && !selected.parent_id && selected.metadata?.workShape !== "general" ? (title, intent) => createStorySubtask(selected, title, intent) : null}
      editing={editing}
      pendingSave={editor.saves.length > 0}
      changingStatus={changingStatus || movingToIdeas}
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
      // Only the ticket's own detail moves it (Reviewer hold 4): moving a subtask
      // to Ideas detaches it from its story, which unmounts an inline nested
      // detail and every draft in it. Inline, the entry only points there.
      onMoveToIdeas={selected && !selected.idea ? (depth === 0 ? sendToIdeas : pointToOwnDetail) : null}
      conflicts={conflicts}
      deleteState={deleteState}
      dirty={dirty}
      draft={draft}
      projects={projects}
      projectNameById={projectNameById}
      saveError={saveError}
      notice={notice}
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
      onConfirmDelete={deleteHiding}
      onClose={closeDetail}
      onSave={saveSelected}
    />
  );
  // Rail, floating and popup tickets share the live board item. Inline
  // details stay inside their parent scope, including an unsaved preview.
  return placement === "companion"
    ? <ProjectThemeScope projectId={selected?.egregoreProjectId ?? null} tab="board">{detail}</ProjectThemeScope>
    : detail;
}

/**
 * The Action Board in a project page's tab (C35 "Project view"): the SAME
 * board, controls and detail as the surface, locked to `projectId`, with its
 * own in-memory scope per project (route and selection; see
 * `projectTabBoardScope`). It never touches the global selection or params,
 * and opens the selected ticket in the shared right rail.
 */
export function ActionBoardProjectView({ projectId, projectName, projectIcon, projectColor, openItemId = null, openThreadId }: ProjectIntegrationProjectViewProps) {
  const scope = useMemo(() => projectTabBoardScope(projectId), [projectId]);
  // A project switch is another tab: its detail starts closed.
  return (
    <ProjectTabBoard
      key={projectId}
      scope={scope}
      projectId={projectId}
      projectName={projectName}
      projectIcon={projectIcon}
      projectColor={projectColor}
      openItemId={openItemId}
      openThreadId={openThreadId}
    />
  );
}

function ProjectTabBoard({
  scope,
  projectId,
  projectName,
  projectIcon,
  projectColor,
  openItemId,
  openThreadId,
}: {
  scope: ActionBoardInstanceScope;
  projectId: string;
  projectName: string;
  projectIcon?: string | null;
  projectColor?: string | null;
  openItemId: string | null;
  openThreadId?: string;
}) {
  const saved = useSyncExternalStore(scope.subscribeParams, scope.readParams, scope.readParams);
  // Form starts on the illustrated lanes. Explicit routes and the user's
  // own choice win, even when switching project themes.
  const design = useThemeScopeProps();
  const deco = design["data-pc-design"] === "deco" && (design["data-pc-layout"] ?? "comfortable") === "comfortable";
  const phone = usePhoneBoard();
  const params = useMemo(() => deco && phone && !saved.view ? { ...saved, view: "kanban" } : saved, [deco, phone, saved]);
  const lockedProject = useMemo<LockedProject>(() => ({ id: projectId, name: projectName, icon: projectIcon, color: projectColor }), [projectId, projectName, projectIcon, projectColor]);
  return (
    <div className="lens-board-project-view u-stack u-min-h-0">
      <ActionBoard
        historyOwner={`project:${projectId}`}
        params={params}
        setParams={scope.writeParams}
        selection={scope.selection}
        openItemId={openItemId}
        openThreadId={openThreadId}
        lockedProject={lockedProject}
      />
    </div>
  );
}
