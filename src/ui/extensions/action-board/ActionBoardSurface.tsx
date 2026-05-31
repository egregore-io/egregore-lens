import { useCallback, useEffect, useMemo, useState } from "react";
import { Columns3, CalendarDays, List, Search } from "lucide-react";
import {
  IconButton,
  Input,
} from "@/ui/design/primitives";
import { cn } from "@/lib/utils";
import type {
  ExtensionHeaderControlsProps,
  ExtensionSurfaceRenderProps,
} from "@/ports";
import {
  getMessages,
  listProjects,
  type ProjectMeta,
  type RestoredMessage,
} from "@/ui/extensions/host";
import { createActionPatchesWithAssistant } from "./actionBoardAssistant";
import {
  EMPTY_DRAFT,
  actionToDraft,
  filterActionItems,
  filterTitle,
  getActionBoardRouteState,
  parseActionText,
  type ActionFilter,
  type ActionItem,
  type ActionSource,
  type ActionStatus,
  type ActionView,
  type CaptureMode,
  type DraftAction,
} from "./actionBoardModel";
import {
  clearSelectedActionId,
  hideActionBoardDetail,
  listenSelectedActionIdChange,
  readActionBoardAssistantSessionId,
  readSelectedActionId,
  revealActionBoardDetail,
  usePersistentActionItems,
  writeActionBoardAssistantSessionId,
  writeSelectedActionId,
} from "./actionBoardStore";
import { ActionBoardAssistantBar } from "./ActionBoardAssistantBar";
import { ActionDetail } from "./ActionBoardDetail";
import {
  CalendarProjection,
  EmptyActionBoard,
  KanbanBoard,
  TickTickActionList,
} from "./ActionBoardViews";

export function ActionBoardSurface({ pane }: ExtensionSurfaceRenderProps) {
  const [items, setItems] = usePersistentActionItems();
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
  const { filter, routeProject, routeProjectId, search, view } =
    getActionBoardRouteState(pane.params);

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
      }),
    [filter, items, routeProject, routeProjectId, search],
  );

  const selectAction = useCallback((id: string) => {
    setSelectedId(id);
    writeSelectedActionId(id);
  }, []);

  const openActionDetail = useCallback((id: string) => {
    setSelectedId(id);
    writeSelectedActionId(id);
    revealActionBoardDetail();
  }, []);

  const createAction = useCallback(
    (source: ActionSource = "lens", patch: Partial<DraftAction> = {}) => {
      const now = Date.now();
      const action: ActionItem = {
        ...EMPTY_DRAFT,
        ...patch,
        id: `action-${now}`,
        title:
          patch.title?.trim() ||
          (source === "linear" ? "New Linear-linked action" : "New action"),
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
              title: patch.title?.trim() || "New action",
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
    <div className="flex h-full min-h-0 bg-background text-foreground">
      <main className="flex min-w-0 flex-1 flex-col">
        <div className="min-h-0 flex-1">
          <section className="relative flex h-full min-h-0 flex-col">
            <div className="min-h-0 flex-1 overflow-auto pb-20">
              {filteredItems.length === 0 ? (
                <EmptyActionBoard
                  onCreate={() => createAction()}
                  onCreateLinear={() => createAction("linear")}
                />
              ) : view === "list" ? (
                <TickTickActionList
                  items={filteredItems}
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

export function ActionBoardHeaderControls({
  pane,
  updateParams,
}: ExtensionHeaderControlsProps) {
  const [items] = usePersistentActionItems();
  const { filter, routeProject, routeProjectId, search, view } =
    getActionBoardRouteState(pane.params);
  const filteredItems = useMemo(
    () =>
      filterActionItems(items, {
        filter,
        routeProject,
        routeProjectId,
        search,
      }),
    [filter, items, routeProject, routeProjectId, search],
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
      updateParams({
        filter,
        project: routeProject,
        projectId: routeProjectId,
        q: search,
        view,
        ...patch,
      });
    },
    [filter, routeProject, routeProjectId, search, updateParams, view],
  );

  return (
    <div className="flex h-full min-w-0 flex-1 items-center gap-3 overflow-hidden">
      <List className="size-4 shrink-0 text-muted-foreground" />
      <h1 className="min-w-0 truncate text-base font-semibold">
        {routeProject || filterTitle(filter)}
      </h1>
      <span className="hidden text-sm text-muted-foreground sm:inline">
        {filteredItems.length}
      </span>
      <div className="relative ml-auto hidden w-72 min-w-[12rem] md:block">
        <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          className="h-8 border-border bg-card/60 pl-8"
          placeholder="Search actions..."
          value={search}
          onChange={(event) => setActionRoute({ q: event.target.value })}
        />
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <IconButton
          title="List"
          aria-label="List"
          aria-pressed={view === "list"}
          variant="ghost"
          size="icon"
          className={viewButtonClass(view === "list")}
          onClick={() => setActionRoute({ view: "list" })}
        >
          <List className="size-4" />
        </IconButton>
        <IconButton
          title="Kanban"
          aria-label="Kanban"
          aria-pressed={view === "kanban"}
          variant="ghost"
          size="icon"
          className={viewButtonClass(view === "kanban")}
          onClick={() => setActionRoute({ view: "kanban" })}
        >
          <Columns3 className="size-4" />
        </IconButton>
        <IconButton
          title="Calendar"
          aria-label="Calendar"
          aria-pressed={view === "calendar"}
          variant="ghost"
          size="icon"
          className={viewButtonClass(view === "calendar")}
          onClick={() => setActionRoute({ view: "calendar" })}
        >
          <CalendarDays className="size-4" />
        </IconButton>
      </div>
    </div>
  );
}

function viewButtonClass(active: boolean) {
  return cn(
    "flex size-8 items-center justify-center rounded-md border border-border",
    active
      ? "bg-[var(--lens-surface-selected)] text-foreground"
      : "text-muted-foreground hover:bg-[var(--lens-surface-hover-strong)]",
  );
}

export function ActionBoardDetailSurface() {
  const [items, setItems] = usePersistentActionItems();
  const [selectedId, setSelectedId] = useState<string | null>(() =>
    readSelectedActionId(),
  );
  const [draft, setDraft] = useState<DraftAction>(EMPTY_DRAFT);
  const [dirty, setDirty] = useState(false);
  const [projects, setProjects] = useState<ProjectMeta[]>([]);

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

  useEffect(() => {
    if (!selected) {
      setDraft(EMPTY_DRAFT);
      setDirty(false);
      return;
    }
    setDraft(actionToDraft(selected));
    setDirty(false);
  }, [selected]);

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

  const saveSelected = useCallback(() => {
    if (!selected) return;
    const now = Date.now();
    setItems((current) =>
      current.map((item) =>
        item.id === selected.id
          ? {
              ...item,
              ...draft,
              title: draft.title.trim() || "Untitled action",
              updatedAt: now,
            }
          : item,
      ),
    );
    setDirty(false);
  }, [draft, selected, setItems]);

  const deleteSelected = useCallback(() => {
    if (!selected) return;
    setItems((current) => current.filter((item) => item.id !== selected.id));
    clearSelectedActionId();
    setSelectedId(null);
    hideActionBoardDetail();
  }, [selected, setItems]);

  return (
    <ActionDetail
      dirty={dirty}
      draft={draft}
      projects={projects}
      projectNameById={projectNameById}
      selected={selected}
      onChange={(patch) => {
        setDraft((current) => ({ ...current, ...patch }));
        setDirty(true);
      }}
      onDelete={deleteSelected}
      onSave={saveSelected}
    />
  );
}
