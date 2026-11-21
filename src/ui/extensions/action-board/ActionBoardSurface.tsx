import "./action-board.css";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Columns3, CalendarDays, List, ListTree, Search } from "lucide-react";
import { cn } from "@/lib/utils";
import { Input } from "@/ui/design/primitives";
import { SectionHeaderCount } from "@/ui/design/patterns";
import type {
  ExtensionHeaderControlsProps,
  ExtensionSurfaceRenderProps,
} from "@/ports";
import {
  getMessages,
  listProjects,
  useLayoutMax,
  type ProjectMeta,
  type RestoredMessage,
} from "@/ui/extensions/host";
import { createActionPatchesWithAssistant } from "./actionBoardAssistant";
import {
  EMPTY_DRAFT,
  filterActionItems,
  filterTitle,
  getActionBoardRouteState,
  normalizeActionItem,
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
  clearSelectedActionId,
  commentThreadsBlockingDelete,
  deleteActionBoardItem,
  hideActionBoardDetail,
  listenSelectedActionIdChange,
  readActionBoardAssistantSessionId,
  readSelectedActionId,
  saveActionBoardItem,
  usePersistentActionItems,
  useActionBoardTracks,
  useRevealActionBoardDetail,
  writeActionBoardAssistantSessionId,
  writeSelectedActionId,
} from "./actionBoardStore";
import type { ActionTrack } from "@/runtime/types/projects";
import {
  ActionBoardTrackBar,
  ActionBoardTrackHeader,
  ActionBoardTrackOverview,
} from "./ActionBoardTracks";
import { ActionBoardAssistantBar } from "./ActionBoardAssistantBar";
import { ActionBoardProjectsView } from "./ActionBoardProjectsView";
import {
  draftConflicts,
  draftEditorFor,
  editDraft,
  beginDraftSave,
  isDraftDirty,
  reconcileDraftEditor,
  settleDraftSave,
  takeOtherDraftValue,
} from "./actionBoardDraft";
import { ActionDetail, type ActionDeleteState } from "./ActionBoardDetail";
import {
  CalendarProjection,
  EmptyActionBoard,
  KanbanBoard,
  TickTickActionList,
} from "./ActionBoardViews";

const backendText = backendRefusalText;

/** The tab to show: a track that no longer exists falls back to All tasks. */
function resolveTrackTab(tab: ActionTrackTab, tracks: readonly ActionTrack[]): ActionTrackTab {
  if (tab === "overview" || tab === "none" || tab === "all") return tab;
  return tracks.some((track) => track.id === tab) ? tab : "all";
}

export function ActionBoardSurface({
  contract,
  pane,
  updateParams,
}: ExtensionSurfaceRenderProps) {
  const [items, setItems] = usePersistentActionItems();
  const revealActionBoardDetail = useRevealActionBoardDetail();
  const { setSlotOpen } = useLayoutMax();
  const initialSidePolicyAppliedRef = useRef(false);
  const [selectedId, setSelectedId] = useState<string | null>(() =>
    readSelectedActionId(),
  );
  const [captureMode, setCaptureMode] = useState<CaptureMode>("idle");
  const [assistantError, setAssistantError] = useState<string | null>(null);
  const [assistantRunning, setAssistantRunning] = useState(false);
  const [assistantSessionId, setAssistantSessionId] = useState<string | null>(
    () => readActionBoardAssistantSessionId(),
  );
  const [assistantMessages, setAssistantMessages] = useState<RestoredMessage[]>(
    [],
  );
  const [projects, setProjects] = useState<ProjectMeta[]>([]);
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
  const route = getActionBoardRouteState(surfaceParams);
  const { filter, routeTrack, search, view } = route;
  // The Projects view spans every project: a project left in the route does
  // not scope it. It reads every project's tracks (the store's one read).
  const projectsView = view === "projects";
  const routeProjectId = projectsView ? "" : route.routeProjectId;
  const routeProject = projectsView ? "" : route.routeProject;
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

  const detailRequested = surfaceParams.detail === "1";

  useEffect(() => {
    if (initialSidePolicyAppliedRef.current) return;
    initialSidePolicyAppliedRef.current = true;
    if (!detailRequested) setSlotOpen("right", false);
  }, [detailRequested, setSlotOpen]);

  useEffect(() => {
    let cancelled = false;
    listProjects()
      .then((result) => {
        if (cancelled) return;
        setProjects(result.projects);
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
    const refresh = () => setSelectedId(readSelectedActionId());
    return listenSelectedActionIdChange(refresh);
  }, []);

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

  const filteredItems = useMemo(
    () =>
      filterActionItems(items, {
        filter,
        routeProject,
        routeProjectId,
        search,
        track: trackTab,
      }),
    [filter, items, routeProject, routeProjectId, search, trackTab],
  );

  const selectAction = useCallback((id: string) => {
    setSelectedId(id);
    writeSelectedActionId(id);
  }, []);

  const openActionDetail = useCallback(
    (id: string) => {
      setSelectedId(id);
      writeSelectedActionId(id);
      revealActionBoardDetail();
    },
    [revealActionBoardDetail],
  );

  // Deep links (e.g. the dashboard Actions widget) open the board with
  // detail=1: the board mounts first, then reveals its companion — the
  // detail can never appear without the board.
  useEffect(() => {
    if (!detailRequested) return;
    revealActionBoardDetail();
    updateSurfaceParams({ detail: "" });
  }, [detailRequested, revealActionBoardDetail, updateSurfaceParams]);

  const createAction = useCallback(
    (source: ActionSource = "lens", patch: Partial<DraftAction> = {}) => {
      const now = Date.now();
      const action: ActionItem = {
        ...EMPTY_DRAFT,
        ...patch,
        id: `action-${now}`,
        title:
          patch.title?.trim() || "",
        source,
        createdAt: now,
        updatedAt: now,
      };
      setItems((current) => [action, ...current]);
      openActionDetail(action.id);
      setCaptureMode("idle");
    },
    [openActionDetail, setItems],
  );

  const createActionsFromAssistant = useCallback(
    async (submittedText: string) => {
      const text = submittedText.trim();
      if (!text) return;
      setAssistantError(null);
      setAssistantRunning(true);
      try {
        const patches = await createActionPatchesWithAssistant({
          assistantMessages,
          assistantSessionId,
          filter,
          projects,
          text,
        });
        writeActionBoardAssistantSessionId(patches.sessionId);
        setAssistantSessionId(patches.sessionId);
        setAssistantMessages(patches.messages);
        const now = Date.now();
        let firstId = "";
        setItems((current) => {
          const created = patches.actions.map((patch, index): ActionItem => {
            const id = `action-${now}-${index}`;
            if (!firstId) firstId = id;
            const source = patch.source ?? "lens";
            return {
              ...EMPTY_DRAFT,
              ...patch,
              id,
              title: patch.title?.trim() || "",
              source,
              createdAt: now + index,
              updatedAt: now + index,
            };
          });
          return [...created, ...current];
        });
        if (firstId) openActionDetail(firstId);
        setCaptureMode("idle");
      } catch (error) {
        const message =
          error instanceof Error
            ? error.message
            : "Action Board assistant failed.";
        setAssistantError(message);
        setCaptureMode("aided");
      } finally {
        setAssistantRunning(false);
      }
    },
    [
      assistantMessages,
      assistantSessionId,
      filter,
      openActionDetail,
      projects,
      setItems,
    ],
  );

  const moveAction = useCallback(
    (id: string, status: ActionStatus) => {
      const now = Date.now();
      setItems((current) =>
        current.map((item) =>
          item.id === id
            ? {
                ...item,
                status,
                completedAt:
                  status === "done" ? (item.completedAt ?? now) : null,
                updatedAt: now,
              }
            : item,
        ),
      );
    },
    [setItems],
  );

  return (
    <div
      className={cn(
        "lens-board-surface",
        "u-row u-min-h-0",
      )}
      style={{ height: "100%" }}
    >
      <main className="u-stack u-min-w-0 u-flex-1">
        <div className="u-min-h-0 u-flex-1">
          <section className="u-relative u-stack u-min-h-0" style={{ height: "100%" }}>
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
            <div className="lens-board-scroll u-min-h-0 u-flex-1 u-scroll-y">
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
                  onCreate={() => createAction()}
                  onCreateLinear={() => createAction("linear")}
                />
              ) : view === "list" ? (
                <TickTickActionList
                  items={filteredItems}
                  projects={projects}
                  selectedId={selectedId}
                  onSelect={openActionDetail}
                  onMove={moveAction}
                />
              ) : view === "kanban" ? (
                <KanbanBoard
                  items={filteredItems}
                  selectedId={selectedId}
                  onOpenDetail={openActionDetail}
                  onSelect={selectAction}
                  onMove={moveAction}
                />
              ) : (
                <CalendarProjection
                  items={filteredItems}
                  selectedId={selectedId}
                  onSelect={openActionDetail}
                />
              )}
            </div>
            <ActionBoardAssistantBar
              assistantMessages={assistantMessages}
              assistantSessionId={assistantSessionId}
              error={assistantError}
              mode={captureMode}
              onModeChange={setCaptureMode}
              onManual={() =>
                createAction("lens", parseActionText("", filter, projects))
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

const VIEW_TOGGLES: Array<{
  id: ActionView;
  Icon: typeof List;
  label: string;
}> = [
  { id: "list", Icon: List, label: "List" },
  { id: "kanban", Icon: Columns3, label: "Board" },
  { id: "calendar", Icon: CalendarDays, label: "Calendar" },
  { id: "projects", Icon: ListTree, label: "Projects" },
];

export function ActionBoardHeaderControls({
  contract,
  pane,
  updateParams,
}: ExtensionHeaderControlsProps) {
  const [items] = usePersistentActionItems();
  const surfaceParams = contract?.params ?? pane.params ?? {};
  const route = getActionBoardRouteState(surfaceParams);
  const { filter, routeTrack, search, view } = route;
  // As on the surface: the Projects view is not scoped to a project.
  const projectsView = view === "projects";
  const routeProjectId = projectsView ? "" : route.routeProjectId;
  const routeProject = projectsView ? "" : route.routeProject;
  const { tracks } = useActionBoardTracks(Boolean(routeProjectId));
  const trackTab = resolveTrackTab(
    routeTrack,
    routeProjectId ? projectTracks(tracks, routeProjectId) : [],
  );
  const filteredItems = useMemo(
    () =>
      filterActionItems(items, {
        filter,
        routeProject,
        routeProjectId,
        search,
        track: trackTab,
      }),
    [filter, items, routeProject, routeProjectId, search, trackTab],
  );

  const setActionRoute = useCallback(
    (
      patch: Partial<{
        filter: ActionFilter;
        project: string;
        projectId: string;
        q: string;
        view: ActionView;
      }>,
    ) => {
      const nextParams = {
        filter,
        project: routeProject,
        projectId: routeProjectId,
        q: search,
        view,
        ...patch,
      };
      if (contract?.capabilities.layout.available) {
        contract.actions.updateParams(nextParams);
      } else {
        updateParams(nextParams);
      }
    },
    [
      contract,
      filter,
      routeProject,
      routeProjectId,
      search,
      updateParams,
      view,
    ],
  );

  return (
    <SectionHeaderCount
      className="lens-board-header-controls u-row u-flex-1 u-min-w-0 u-gap-3"
      style={{ height: "100%" }}
      leading={<List className="lens-board-rail-heading-glyph u-shrink-0" />}
      title={routeProject || filterTitle(filter)}
      titleAs="h1"
      titleClassName="lens-board-header-title u-min-w-0 u-truncate"
      count={filteredItems.length}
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
      <div className="lens-board-view-toggle-group u-row u-shrink-0">
        {VIEW_TOGGLES.map(({ id, Icon, label }) => (
          <button
            key={id}
            type="button"
            aria-pressed={view === id}
            className="lens-board-view-btn"
            data-active={view === id ? "true" : "false"}
            onClick={() =>
              // Projects spans every project, so choosing it leaves the project.
              setActionRoute(id === "projects" ? { view: id, project: "", projectId: "" } : { view: id })
            }
          >
            <Icon className="lens-board-rail-heading-glyph" />
            {label}
          </button>
        ))}
      </div>
    </SectionHeaderCount>
  );
}


export function ActionBoardDetailSurface({ contract }: ExtensionSurfaceRenderProps) {
  const [items] = usePersistentActionItems();
  const [selectedId, setSelectedId] = useState<string | null>(() =>
    readSelectedActionId(),
  );
  // The draft is owned per field by the user's edits (see actionBoardDraft):
  // store refreshes, including the echo of this editor's own save, only
  // update fields the user has not changed since the value last sent or seen.
  const [editor, setEditor] = useState(() => draftEditorFor(null));
  const draft = editor.draft;
  const dirty = isDraftDirty(editor);
  const conflicts = useMemo(() => draftConflicts(editor), [editor]);
  const [projects, setProjects] = useState<ProjectMeta[]>([]);
  const { tracks, status: tracksStatus } = useActionBoardTracks();
  const [saveError, setSaveError] = useState<string | null>(null);
  const [deleteState, setDeleteState] = useState<ActionDeleteState>({ phase: "idle", error: null });

  const selected = useMemo(
    () => items.find((item) => item.id === selectedId) ?? null,
    [items, selectedId],
  );
  const projectNameById = useMemo(
    () => new Map(projects.map((project) => [project.id, project.name])),
    [projects],
  );

  useEffect(() => {
    const refresh = () => setSelectedId(readSelectedActionId());
    return listenSelectedActionIdChange(refresh);
  }, []);

  const closeDetail = useCallback(
    () => hideActionBoardDetail(contract.actions.close),
    [contract.actions.close],
  );

  useEffect(() => {
    if (selectedId === null) closeDetail();
  }, [closeDetail, selectedId]);

  useEffect(() => {
    setEditor((current) => reconcileDraftEditor(current, selected));
  }, [selected]);

  // A visit is one stay on one selected task. Every async answer below is
  // applied only within the visit, and a save's only while it is the newest
  // save request, so nothing settles an editor or shows an error for a task
  // or a draft the user has moved on from.
  const visitRef = useRef(0);
  const saveRequestRef = useRef(0);
  useEffect(() => {
    visitRef.current += 1;
    setSaveError(null);
    setDeleteState({ phase: "idle", error: null });
  }, [selectedId]);

  useEffect(() => {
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
  }, []);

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
    saveRequestRef.current += 1;
    const request = saveRequestRef.current;
    const itemId = selected.id;
    setEditor((current) => beginDraftSave(current, saved, request));
    setSaveError(null);
    const inVisit = () => visitRef.current === visit && readSelectedActionId() === itemId;
    // Settle exactly this request's revision. An accepted save settles from
    // its own result: the item cache may be stale (a cache write can fail
    // after the backend accepted), so it is never read here; later cache
    // changes reach the editor through the store as usual.
    const settle = (outcome: "accepted" | "refused", accepted: ActionItem | null) =>
      setEditor((current) =>
        current.itemId === itemId ? settleDraftSave(current, request, outcome, accepted) : current,
      );
    saveActionBoardItem({ ...selected, ...saved, updatedAt: now }).then(
      (result) => {
        if (inVisit()) settle("accepted", normalizeActionItem(result));
      },
      (error: unknown) => {
        if (!inVisit()) return;
        settle("refused", null);
        if (saveRequestRef.current === request) setSaveError(`Not saved: ${backendText(error)}`);
      },
    );
  }, [draft, selected]);

  const finishDelete = useCallback(() => {
    clearSelectedActionId();
    setSelectedId(null);
    closeDetail();
  }, [closeDetail]);

  // A task with comment threads is refused unless delete_threads is passed.
  // The task is captured at the click; every answer is applied only while
  // that task is still the selection (read from the selection store), and
  // the flag is sent only from the confirmation, for the captured task.
  // Nothing retries on its own.
  const deleteSelected = useCallback(() => {
    if (!selected) return;
    const taskId = selected.id;
    const alias = selected.ref ?? null;
    const visit = visitRef.current;
    const inVisit = () => visitRef.current === visit && readSelectedActionId() === taskId;
    setDeleteState({ phase: "busy", taskId });
    deleteActionBoardItem(taskId).then(
      () => {
        if (inVisit()) finishDelete();
      },
      (error: unknown) => {
        if (!inVisit()) return;
        const blocking = commentThreadsBlockingDelete(error, taskId);
        setDeleteState(
          blocking
            ? { phase: "confirm-threads", taskId, alias, count: blocking.count, busy: false, error: null }
            : { phase: "idle", error: `Not deleted: ${backendText(error)}` },
        );
      },
    );
  }, [finishDelete, selected]);

  const deleteSelectedWithThreads = useCallback(() => {
    if (deleteState.phase !== "confirm-threads" || deleteState.busy) return;
    const confirmed = deleteState;
    const visit = visitRef.current;
    const inVisit = () => visitRef.current === visit && readSelectedActionId() === confirmed.taskId;
    if (!inVisit()) {
      setDeleteState({ phase: "idle", error: null });
      return;
    }
    setDeleteState({ ...confirmed, busy: true, error: null });
    deleteActionBoardItem(confirmed.taskId, { delete_threads: true }).then(
      () => {
        if (inVisit()) finishDelete();
      },
      (error: unknown) => {
        if (!inVisit()) return;
        setDeleteState({ ...confirmed, busy: false, error: backendText(error) });
      },
    );
  }, [deleteState, finishDelete]);

  return (
    <ActionDetail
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
      onChange={(patch) => setEditor((current) => editDraft(current, patch))}
      onUseOtherVersion={(field) =>
        setEditor((current) => takeOtherDraftValue(current, field))
      }
      onDelete={deleteSelected}
      onCancelDelete={() => setDeleteState({ phase: "idle", error: null })}
      onConfirmDeleteThreads={deleteSelectedWithThreads}
      onClose={closeDetail}
      onSave={saveSelected}
    />
  );
}
