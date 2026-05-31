import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  ArrowLeft,
  Columns3,
  CalendarDays,
  Check,
  ChevronDown,
  Circle,
  ClipboardList,
  GitBranch,
  Link2,
  List,
  PanelRightOpen,
  Plus,
  Search,
  Trash2,
} from "lucide-react";
import { Button } from "@/ui/design/primitives";
import { Input } from "@/ui/design/primitives";
import { ExtensionAssistantComposer } from "@/ui/extensions/chat";
import type {
  ExtensionHeaderControlsProps,
  ExtensionSurfaceRenderProps,
} from "@/ports";
import {
  getMessages,
  listProjects,
  type ProjectMeta,
  type RestoredMessage,
} from "@/stores/extensions";
import { cn } from "@/lib/utils";
import {
  assistantHistoryDisplayContent,
  createActionPatchesWithAssistant,
} from "./actionBoardAssistant";
import {
  EMPTY_DRAFT,
  EXECUTION_LABEL,
  OWNER_LABEL,
  PRIORITY_LABEL,
  SOURCE_LABEL,
  STATUS_LABEL,
  actionToDraft,
  addDays,
  filterActionItems,
  filterTitle,
  getActionBoardRouteState,
  groupActionItems,
  normalizeStringArray,
  parseActionText,
  toDateKey,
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

export function ActionBoardSurface({
  pane,
}: ExtensionSurfaceRenderProps) {
  const [items, setItems] = usePersistentActionItems();
  const [selectedId, setSelectedId] = useState<string | null>(() => readSelectedActionId());
  const [captureMode, setCaptureMode] = useState<CaptureMode>("idle");
  const [assistantError, setAssistantError] = useState<string | null>(null);
  const [assistantRunning, setAssistantRunning] = useState(false);
  const [assistantSessionId, setAssistantSessionId] = useState<string | null>(() => readActionBoardAssistantSessionId());
  const [assistantMessages, setAssistantMessages] = useState<RestoredMessage[]>([]);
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

  const refreshAssistantHistory = useCallback(async (sessionId = assistantSessionId) => {
    if (!sessionId) {
      setAssistantMessages([]);
      return;
    }
    const messages = await getMessages(sessionId).catch(() => [] as RestoredMessage[]);
    setAssistantMessages(messages);
  }, [assistantSessionId]);

  useEffect(() => {
    void refreshAssistantHistory();
  }, [refreshAssistantHistory]);

  const filteredItems = useMemo(
    () => filterActionItems(items, { filter, routeProject, routeProjectId, search }),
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

  const createActionsFromAssistant = useCallback(async (submittedText: string) => {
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
      const message = error instanceof Error ? error.message : "Action Board assistant failed.";
      setAssistantError(message);
      setCaptureMode("aided");
    } finally {
      setAssistantRunning(false);
    }
  }, [assistantMessages, assistantSessionId, filter, openActionDetail, projects, setItems]);

  const moveAction = useCallback(
    (id: string, status: ActionStatus) => {
      const now = Date.now();
      setItems((current) =>
        current.map((item) =>
          item.id === id
            ? {
                ...item,
                status,
                completedAt: status === "done" ? (item.completedAt ?? now) : null,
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
                <EmptyActionBoard onCreate={() => createAction()} onCreateLinear={() => createAction("linear")} />
              ) : view === "list" ? (
                <TickTickActionList
                  items={filteredItems}
                  selectedId={selectedId}
                  onSelect={openActionDetail}
                  onMove={moveAction}
                />
              ) : (
                view === "kanban" ? (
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
                )
              )}
            </div>
            <ActionBoardAssistantBar
              assistantMessages={assistantMessages}
              assistantSessionId={assistantSessionId}
              error={assistantError}
              mode={captureMode}
              onModeChange={setCaptureMode}
              onManual={() => createAction("lens", parseActionText("", filter, projects))}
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
    () => filterActionItems(items, { filter, routeProject, routeProjectId, search }),
    [filter, items, routeProject, routeProjectId, search],
  );

  const setActionRoute = useCallback(
    (patch: Partial<{ filter: ActionFilter; project: string; projectId: string; q: string; view: ActionView }>) => {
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
        <ViewButton
          active={view === "list"}
          label="List"
          onClick={() => setActionRoute({ view: "list" })}
        >
          <List className="size-4" />
        </ViewButton>
        <ViewButton
          active={view === "kanban"}
          label="Kanban"
          onClick={() => setActionRoute({ view: "kanban" })}
        >
          <Columns3 className="size-4" />
        </ViewButton>
        <ViewButton
          active={view === "calendar"}
          label="Calendar"
          onClick={() => setActionRoute({ view: "calendar" })}
        >
          <CalendarDays className="size-4" />
        </ViewButton>
      </div>
    </div>
  );
}

export function ActionBoardDetailSurface() {
  const [items, setItems] = usePersistentActionItems();
  const [selectedId, setSelectedId] = useState<string | null>(() => readSelectedActionId());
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

function ActionBoardAssistantBar({
  assistantMessages,
  assistantSessionId,
  error,
  mode,
  onManual,
  onModeChange,
  onRefreshHistory,
  onSubmit,
  running,
}: {
  assistantMessages: RestoredMessage[];
  assistantSessionId: string | null;
  error: string | null;
  mode: CaptureMode;
  onManual: () => void;
  onModeChange: (mode: CaptureMode) => void;
  onRefreshHistory: () => void | Promise<void>;
  onSubmit: (text: string) => void | Promise<void>;
  running: boolean;
}) {
  const aidedBarRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (mode !== "aided") return;
    const dismissIfOutside = (event: PointerEvent | FocusEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (aidedBarRef.current?.contains(target)) return;
      if (target instanceof Element && target.closest("[data-action-board-assistant-history]")) return;
      onModeChange("idle");
    };
    document.addEventListener("pointerdown", dismissIfOutside, true);
    document.addEventListener("focusin", dismissIfOutside, true);
    return () => {
      document.removeEventListener("pointerdown", dismissIfOutside, true);
      document.removeEventListener("focusin", dismissIfOutside, true);
    };
  }, [mode, onModeChange]);

  if (mode === "idle") {
    return (
      <div className="pointer-events-none absolute inset-x-0 bottom-4 z-20 flex justify-center px-4">
        <button
          type="button"
          title="Add action"
          aria-label="Add action"
          onClick={() => onModeChange("chooser")}
          className="pointer-events-auto flex size-11 items-center justify-center rounded-full border border-border/70 bg-card/95 text-foreground shadow-2xl ring-1 ring-black/35 hover:bg-accent"
        >
          <Plus className="size-4" />
        </button>
      </div>
    );
  }

  if (mode === "chooser") {
    return (
      <div className="pointer-events-none absolute inset-x-0 bottom-4 z-20 flex justify-center px-4">
        <div className="pointer-events-auto flex items-center gap-1.5 rounded-full border border-border/70 bg-card/95 p-1 shadow-2xl ring-1 ring-black/35">
          <button
            type="button"
            className="h-8 rounded-full px-3 text-sm text-muted-foreground hover:bg-accent hover:text-foreground"
            onClick={() => {
              onManual();
              onModeChange("idle");
            }}
          >
            Manual
          </button>
          <button
            type="button"
            className="h-8 rounded-full bg-primary px-3 text-sm text-primary-foreground hover:bg-primary/90"
            onClick={() => onModeChange("aided")}
          >
            Aided
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="pointer-events-none absolute inset-x-0 bottom-3 z-20 px-4">
      <div
        ref={aidedBarRef}
        className="pointer-events-auto mx-auto max-w-2xl"
      >
        <ExtensionAssistantComposer
          disabled={running}
          error={error}
          historyAttribute="data-action-board-assistant-history"
          messages={assistantMessages}
          onRefreshHistory={onRefreshHistory}
          onSubmit={onSubmit}
          placeholder={running ? "Action Board assistant is creating actions..." : "Ask Action Board to create actions..."}
          renderMessageContent={assistantHistoryDisplayContent}
          sessionId={assistantSessionId}
          submitLabel={running ? "Creating actions" : "Create actions"}
        />
      </div>
    </div>
  );
}

function ViewButton({
  active,
  children,
  label,
  onClick,
}: {
  active: boolean;
  children: ReactNode;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      className={cn(
        "flex size-8 items-center justify-center rounded-md border border-border",
        active ? "bg-[#303030] text-foreground" : "text-muted-foreground hover:bg-[#282828]",
      )}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

function EmptyActionBoard({
  onCreate,
  onCreateLinear,
}: {
  onCreate: () => void;
  onCreateLinear: () => void;
}) {
  return (
    <div className="flex min-h-[28rem] items-center justify-center p-8">
      <div className="max-w-sm text-center">
        <div className="mx-auto flex size-12 items-center justify-center rounded-lg bg-[#2b2b2b] text-muted-foreground">
          <ClipboardList className="size-6" />
        </div>
        <h2 className="mt-4 text-lg font-semibold">No action items yet</h2>
        <p className="mt-2 text-sm leading-6 text-muted-foreground">
          Start with a manual item or link a Linear issue. This board is local
          and persisted, so it is ready for dogfooding now.
        </p>
        <div className="mt-5 flex justify-center gap-2">
          <Button size="sm" onClick={onCreate}>
            <Plus className="size-4" />
            New action
          </Button>
          <Button variant="outline" size="sm" onClick={onCreateLinear}>
            <Link2 className="size-4" />
            Linear item
          </Button>
        </div>
      </div>
    </div>
  );
}

function TickTickActionList({
  items,
  selectedId,
  onMove,
  onSelect,
}: {
  items: ActionItem[];
  selectedId: string | null;
  onMove: (id: string, status: ActionStatus) => void;
  onSelect: (id: string) => void;
}) {
  const groups = groupActionItems(items);
  return (
    <div className="px-5 py-3">
      {groups.map((group) => (
        <section key={group.id} className="mb-4">
          <div className="mb-1 flex h-8 items-center gap-2 text-sm font-semibold">
            <span>{group.label}</span>
            <span className="text-xs font-normal text-muted-foreground">{group.items.length}</span>
          </div>
          <div className="overflow-hidden border-t border-border/70">
            {group.items.map((item) => (
              <ActionRow
                key={item.id}
                item={item}
                selected={selectedId === item.id}
                onMove={onMove}
                onSelect={onSelect}
              />
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

function ActionRow({
  item,
  onMove,
  onSelect,
  selected,
}: {
  item: ActionItem;
  onMove: (id: string, status: ActionStatus) => void;
  onSelect: (id: string) => void;
  selected: boolean;
}) {
  return (
    <div
      role="button"
      tabIndex={0}
      className={cn(
        "group grid min-h-10 cursor-default grid-cols-[1.5rem_minmax(0,1fr)_auto] items-center gap-2 border-b border-border/70 px-2 text-left outline-none hover:bg-[#252525]",
        selected ? "bg-[#303030]" : "",
      )}
      onClick={() => onSelect(item.id)}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") onSelect(item.id);
      }}
    >
      <button
        type="button"
        className={cn(
          "flex size-4 items-center justify-center rounded border",
          item.status === "done"
            ? "border-emerald-400 bg-emerald-400 text-black"
            : "border-muted-foreground/70 text-transparent hover:border-foreground",
        )}
        title={item.status === "done" ? "Mark todo" : "Mark done"}
        onClick={(event) => {
          event.stopPropagation();
          onMove(item.id, item.status === "done" ? "todo" : "done");
        }}
      >
        <Check className="size-3" />
      </button>
      <div className="min-w-0 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className={cn(
              "truncate text-sm",
              item.status === "done" ? "text-muted-foreground line-through" : "text-foreground",
            )}
          >
            {item.title}
          </span>
          {item.priority === "high" ? <span className="h-5 border-l-2 border-red-500" /> : null}
          {item.linearKey ? <Pill tone="blue">{item.linearKey}</Pill> : null}
        </div>
        {item.description ? (
          <div className="mt-0.5 truncate text-xs text-muted-foreground">{item.description}</div>
        ) : null}
      </div>
      <div className="hidden items-center gap-2 text-xs text-muted-foreground md:flex">
        {item.project ? <span className="max-w-28 truncate">{item.project}</span> : <span>Inbox</span>}
        {item.owner !== "unassigned" ? <Pill>{OWNER_LABEL[item.owner]}</Pill> : null}
        {item.source !== "lens" ? <Pill>{SOURCE_LABEL[item.source]}</Pill> : null}
        {item.status !== "todo" ? <Pill>{STATUS_LABEL[item.status]}</Pill> : null}
        <span className={cn(item.dueDate && item.dueDate < toDateKey(new Date()) ? "text-red-400" : "")}>
          {item.dueDate || ""}
        </span>
      </div>
    </div>
  );
}

function KanbanBoard({
  items,
  onOpenDetail,
  selectedId,
  onMove,
  onSelect,
}: {
  items: ActionItem[];
  onOpenDetail: (id: string) => void;
  selectedId: string | null;
  onMove: (id: string, status: ActionStatus) => void;
  onSelect: (id: string) => void;
}) {
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dragOverStatus, setDragOverStatus] = useState<ActionStatus | null>(null);
  const statuses = Object.keys(STATUS_LABEL) as ActionStatus[];

  return (
    <div className="h-full overflow-auto p-5">
      <div className="grid min-w-[44rem] gap-3 md:grid-cols-2 2xl:grid-cols-4">
        {statuses.map((status) => {
          const columnItems = items.filter((item) => item.status === status);
          return (
            <section
              key={status}
              className={cn(
                "min-h-96 rounded-md border border-border/80 bg-[#181818] transition-colors",
                dragOverStatus === status ? "border-sky-400/60 bg-sky-400/5" : "",
              )}
              onDragOver={(event) => {
                event.preventDefault();
                event.dataTransfer.dropEffect = "move";
                setDragOverStatus(status);
              }}
              onDragLeave={(event) => {
                if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
                setDragOverStatus((current) => (current === status ? null : current));
              }}
              onDrop={(event) => {
                event.preventDefault();
                const droppedId = draggedId || event.dataTransfer.getData("text/plain");
                if (droppedId) {
                  onMove(droppedId, status);
                  onSelect(droppedId);
                }
                setDraggedId(null);
                setDragOverStatus(null);
              }}
            >
              <div className="flex items-center gap-2 border-b border-border/80 px-3 py-2">
                <h2 className="text-sm font-semibold">{STATUS_LABEL[status]}</h2>
                <span className="ml-auto text-xs text-muted-foreground">{columnItems.length}</span>
              </div>
              <div className="min-h-80 space-y-2 p-2">
                {columnItems.length === 0 ? (
                  <div className="flex min-h-24 items-center justify-center rounded-md border border-dashed border-border/70 px-3 text-center text-xs text-muted-foreground">
                    Drop actions here
                  </div>
                ) : (
                  columnItems.map((item) => (
                    <div
                      key={item.id}
                      role="button"
                      tabIndex={0}
                      draggable
                      className={cn(
                        "group cursor-grab rounded-md border border-border/80 bg-[#111] p-3 text-left shadow-sm outline-none transition active:cursor-grabbing hover:border-border hover:bg-[#202020]",
                        selectedId === item.id ? "border-ring bg-[#202020]" : "",
                        draggedId === item.id ? "opacity-50" : "",
                      )}
                      onClick={() => onSelect(item.id)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" || event.key === " ") onSelect(item.id);
                      }}
                      onDragStart={(event) => {
                        setDraggedId(item.id);
                        event.dataTransfer.effectAllowed = "move";
                        event.dataTransfer.setData("text/plain", item.id);
                      }}
                      onDragEnd={() => {
                        setDraggedId(null);
                        setDragOverStatus(null);
                      }}
                    >
                      <div className="flex items-start gap-2">
                        <span className={cn("mt-1 size-2 rounded-full", statusDotClass(item.status))} />
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-sm font-medium">{item.title}</div>
                          <div className="mt-1 line-clamp-2 text-xs leading-5 text-muted-foreground">
                            {item.description || item.project || "No description"}
                          </div>
                        </div>
                        <button
                          type="button"
                          className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 transition hover:bg-accent hover:text-foreground group-hover:opacity-100 focus-visible:opacity-100"
                          title="Open action detail"
                          aria-label="Open action detail"
                          onClick={(event) => {
                            event.stopPropagation();
                            onOpenDetail(item.id);
                          }}
                        >
                          <PanelRightOpen className="size-4" />
                        </button>
                      </div>
                      <div className="mt-3 flex flex-wrap gap-1.5">
                        {item.owner !== "unassigned" ? <Pill>{OWNER_LABEL[item.owner]}</Pill> : null}
                        {item.source !== "lens" ? <Pill>{SOURCE_LABEL[item.source]}</Pill> : null}
                        {item.priority === "high" ? <Pill tone="amber">High</Pill> : null}
                        {item.linearKey ? <Pill tone="blue">{item.linearKey}</Pill> : null}
                      </div>
                      <div className="mt-3 flex gap-1">
                        {statuses.map((nextStatus) => (
                          <button
                            key={nextStatus}
                            type="button"
                            className={cn(
                              "h-1.5 flex-1 rounded-full",
                              nextStatus === item.status ? "bg-primary" : "bg-border",
                            )}
                            title={`Move to ${STATUS_LABEL[nextStatus]}`}
                            onClick={(event) => {
                              event.stopPropagation();
                              onMove(item.id, nextStatus);
                            }}
                          />
                        ))}
                      </div>
                    </div>
                  ))
                )}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}

function CalendarProjection({
  items,
  onSelect,
  selectedId,
}: {
  items: ActionItem[];
  onSelect: (id: string) => void;
  selectedId: string | null;
}) {
  const todayKey = toDateKey(new Date());
  const { cells, monthLabel, weekdayLabels } = useMemo(() => {
    const today = new Date();
    const monthStart = new Date(today.getFullYear(), today.getMonth(), 1);
    const gridStart = addDays(monthStart, -monthStart.getDay());
    return {
      monthLabel: monthStart.toLocaleDateString(undefined, { month: "long", year: "numeric" }),
      weekdayLabels: Array.from({ length: 7 }, (_, index) =>
        addDays(gridStart, index).toLocaleDateString(undefined, { weekday: "short" }),
      ),
      cells: Array.from({ length: 42 }, (_, index) => {
        const date = addDays(gridStart, index);
        const key = toDateKey(date);
        return {
          date,
          key,
          inMonth: date.getMonth() === monthStart.getMonth(),
          items: items.filter((item) => actionCalendarKey(item) === key),
        };
      }),
    };
  }, [items]);

  const scheduledCount = cells.reduce((count, cell) => count + cell.items.length, 0);
  const unscheduled = items.filter((item) => !actionCalendarKey(item));

  return (
    <div className="h-full min-h-0 overflow-auto p-5">
      <div className="grid min-w-[58rem] gap-4 xl:grid-cols-[minmax(0,1fr)_18rem]">
        <section className="overflow-hidden rounded-md border border-border/80 bg-[#181818]">
          <div className="flex h-12 items-center gap-3 border-b border-border/80 px-4">
            <CalendarDays className="size-4 text-muted-foreground" />
            <h2 className="text-sm font-semibold">{monthLabel}</h2>
            <span className="ml-auto text-xs text-muted-foreground">{scheduledCount} scheduled</span>
          </div>
          <div className="grid grid-cols-7 border-b border-border/80 bg-[#151515]">
            {weekdayLabels.map((label) => (
              <div
                key={label}
                className="border-r border-border/70 px-2 py-2 text-xs font-medium uppercase text-muted-foreground last:border-r-0"
              >
                {label}
              </div>
            ))}
          </div>
          <div className="grid grid-cols-7">
            {cells.map((cell) => (
              <div
                key={cell.key}
                className={cn(
                  "min-h-32 border-r border-t border-border/70 p-2 last:border-r-0",
                  !cell.inMonth ? "bg-[#111] text-muted-foreground/60" : "bg-[#181818]",
                  cell.key === todayKey ? "bg-sky-400/5" : "",
                )}
              >
                <div className="mb-2 flex items-center gap-2">
                  <span
                    className={cn(
                      "flex size-6 items-center justify-center rounded-full text-xs",
                      cell.key === todayKey ? "bg-primary text-primary-foreground" : "",
                    )}
                  >
                    {cell.date.getDate()}
                  </span>
                  {cell.items.length > 0 ? (
                    <span className="ml-auto text-[11px] text-muted-foreground">{cell.items.length}</span>
                  ) : null}
                </div>
                <div className="space-y-1">
                  {cell.items.slice(0, 4).map((item) => (
                    <CalendarItem
                      key={item.id}
                      item={item}
                      selected={selectedId === item.id}
                      onSelect={onSelect}
                    />
                  ))}
                  {cell.items.length > 4 ? (
                    <div className="px-1.5 text-[11px] text-muted-foreground">
                      +{cell.items.length - 4} more
                    </div>
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        </section>

        <section className="rounded-md border border-border/80 bg-[#181818]">
          <div className="border-b border-border/80 px-3 py-3">
            <div className="text-sm font-semibold">Unscheduled</div>
            <div className="text-xs text-muted-foreground">{unscheduled.length} without a date</div>
          </div>
          <div className="max-h-[calc(100vh-11rem)] overflow-auto p-2">
            {unscheduled.length === 0 ? (
              <div className="rounded-md border border-dashed border-border/70 px-3 py-8 text-center text-xs text-muted-foreground">
                Everything has a date.
              </div>
            ) : (
              <div className="space-y-1">
                {unscheduled.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={cn(
                      "flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-sm hover:bg-[#242424]",
                      selectedId === item.id ? "bg-[#303030]" : "",
                    )}
                    onClick={() => onSelect(item.id)}
                  >
                    <Circle className="size-4 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1 truncate">{item.title}</span>
                    <span className={cn("size-2 rounded-full", statusDotClass(item.status))} />
                  </button>
                ))}
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}

function actionCalendarKey(item: ActionItem) {
  if (item.scheduledStart) return item.scheduledStart.slice(0, 10);
  if (item.dueDate) return item.dueDate;
  return "";
}

function CalendarItem({
  item,
  onSelect,
  selected,
}: {
  item: ActionItem;
  onSelect: (id: string) => void;
  selected: boolean;
}) {
  return (
    <button
      type="button"
      className={cn(
        "flex w-full items-center gap-1.5 rounded-sm border border-transparent bg-[#242424] px-1.5 py-1 text-left text-xs hover:border-border hover:bg-[#2b2b2b]",
        selected ? "border-ring bg-[#303030]" : "",
      )}
      onClick={() => onSelect(item.id)}
    >
      <span className={cn("size-1.5 shrink-0 rounded-full", statusDotClass(item.status))} />
      <span className="min-w-0 flex-1 truncate">{item.title}</span>
      {item.scheduledStart ? (
        <span className="shrink-0 text-[11px] text-muted-foreground">{timeLabel(item.scheduledStart)}</span>
      ) : null}
    </button>
  );
}

function timeLabel(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}

function ActionDetail({
  dirty,
  draft,
  onChange,
  onDelete,
  onSave,
  projectNameById,
  projects,
  selected,
}: {
  dirty: boolean;
  draft: DraftAction;
  onChange: (patch: Partial<DraftAction>) => void;
  onDelete: () => void;
  onSave: () => void;
  projectNameById: Map<string, string>;
  projects: ProjectMeta[];
  selected: ActionItem | null;
}) {
  if (!selected) {
    return <div className="h-full bg-card/60" />;
  }

  return (
    <aside className="h-full min-h-0 bg-[#151515]">
      <div className="flex h-full min-h-0 flex-col">
        <div className="border-b border-border/70 px-3 py-2">
          <div className="flex h-9 items-center gap-2">
            <button
              type="button"
              className="flex size-8 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
              aria-label="Close action detail"
              title="Close action detail"
              onClick={hideActionBoardDetail}
            >
              <ArrowLeft className="size-4" />
            </button>
            <h2 className="min-w-0 flex-1 truncate text-sm font-semibold">
              Action Detail
            </h2>
            <Pill tone={statusTone(draft.status)}>{STATUS_LABEL[draft.status]}</Pill>
            {dirty ? <Pill tone="amber">Unsaved</Pill> : null}
            <Button size="sm" disabled={!dirty} onClick={onSave}>
              Save
            </Button>
          </div>
        </div>
        <div className="min-h-0 flex-1 space-y-4 overflow-auto p-4">
          <section className="rounded-md border border-border/70 bg-[#1b1b1b] p-4">
            <Field label="Title">
              <Input
                className="bg-[#111]"
                placeholder="New action"
                value={draft.title}
                onChange={(event) => onChange({ title: event.target.value })}
              />
            </Field>
            <Field label="Description">
              <textarea
                className="min-h-24 w-full rounded-md border border-input bg-[#111] px-3 py-2 text-sm outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50"
                placeholder="Add detailed description..."
                value={draft.description}
                onChange={(event) => onChange({ description: event.target.value })}
              />
            </Field>
          </section>

          <section className="rounded-md border border-border/70 bg-[#1b1b1b] p-4">
            <SelectField label="Status" value={draft.status} onChange={(status) => onChange({ status })} options={STATUS_LABEL} />
            <SelectField label="Priority" value={draft.priority} onChange={(priority) => onChange({ priority })} options={PRIORITY_LABEL} />
            <Field label="Egregore project">
              <select
                className="h-9 w-full rounded-md border border-input bg-[#111] px-3 text-sm outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50"
                value={draft.egregoreProjectId}
                onChange={(event) => {
                  const egregoreProjectId = event.target.value;
                  onChange({
                    egregoreProjectId,
                    project: egregoreProjectId
                      ? (projectNameById.get(egregoreProjectId) ?? draft.project)
                      : draft.project,
                  });
                }}
              >
                <option value="">No linked Egregore project</option>
                {projects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Assignee">
              <Input
                className="bg-[#111]"
                placeholder="Unassigned"
                value={draft.assignee}
                onChange={(event) => onChange({ assignee: event.target.value })}
              />
            </Field>
            <Field label="Due date">
              <div className="relative">
                <CalendarDays className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  className="bg-[#111] pl-8"
                  type="date"
                  value={draft.dueDate}
                  onChange={(event) => onChange({ dueDate: event.target.value })}
                />
              </div>
            </Field>
          </section>

          <section className="rounded-md border border-border/70 bg-[#1b1b1b] p-4">
            <div className="mb-3 flex items-center gap-2">
              <GitBranch className="size-4 text-muted-foreground" />
              <h3 className="text-sm font-semibold">Work context</h3>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Repo">
                <Input
                  className="bg-[#111]"
                  placeholder="Repository"
                  value={draft.repo}
                  onChange={(event) => onChange({ repo: event.target.value })}
                />
              </Field>
              <Field label="Branch">
                <Input
                  className="bg-[#111]"
                  placeholder="Branch"
                  value={draft.branch}
                  onChange={(event) => onChange({ branch: event.target.value })}
                />
              </Field>
            </div>
          </section>

          <details className="group rounded-md border border-border/70 bg-[#1b1b1b]">
            <summary className="flex cursor-pointer list-none items-center gap-2 px-4 py-3 text-sm font-medium">
              View more details
              <ChevronDown className="ml-auto size-4 text-muted-foreground transition-transform group-open:rotate-180" />
            </summary>
            <div className="space-y-3 border-t border-border/70 p-4">
              <div className="grid grid-cols-2 gap-3">
                <SelectField label="Owner" value={draft.owner} onChange={(owner) => onChange({ owner })} options={OWNER_LABEL} />
                <SelectField label="Execution" value={draft.executionMode} onChange={(executionMode) => onChange({ executionMode })} options={EXECUTION_LABEL} />
              </div>
              <SelectField label="Source" value={draft.source} onChange={(source) => onChange({ source })} options={SOURCE_LABEL} />
              <Field label="Project tag">
                <Input className="bg-[#111]" value={draft.project} onChange={(event) => onChange({ project: event.target.value })} />
              </Field>
              <Field label="Labels">
                <Input
                  className="bg-[#111]"
                  placeholder="agent, review, release"
                  value={draft.labels.join(", ")}
                  onChange={(event) => onChange({ labels: normalizeStringArray(event.target.value) })}
                />
              </Field>
              {draft.source === "linear" ? (
                <div className="rounded-md border border-border/70 bg-[#141414] p-3">
                  <div className="mb-3 flex items-center gap-2 text-sm font-medium">
                    <Link2 className="size-4" />
                    Linear link
                  </div>
                  <Field label="Linear key">
                    <Input
                      className="bg-[#111]"
                      placeholder="ENG-123"
                      value={draft.linearKey}
                      onChange={(event) => onChange({ linearKey: event.target.value })}
                    />
                  </Field>
                  <Field label="Linear URL">
                    <Input
                      className="bg-[#111]"
                      placeholder="https://linear.app/..."
                      value={draft.linearUrl}
                      onChange={(event) => onChange({ linearUrl: event.target.value })}
                    />
                  </Field>
                </div>
              ) : null}
              <div className="grid grid-cols-2 gap-3">
                <Field label="Scheduled start">
                  <Input
                    className="bg-[#111]"
                    type="datetime-local"
                    value={draft.scheduledStart}
                    onChange={(event) => onChange({ scheduledStart: event.target.value })}
                  />
                </Field>
                <Field label="Scheduled end">
                  <Input
                    className="bg-[#111]"
                    type="datetime-local"
                    value={draft.scheduledEnd}
                    onChange={(event) => onChange({ scheduledEnd: event.target.value })}
                  />
                </Field>
              </div>
              <Field label="Estimate minutes">
                <Input
                  className="bg-[#111]"
                  inputMode="numeric"
                  value={draft.estimateMinutes ?? ""}
                  onChange={(event) =>
                    onChange({
                      estimateMinutes: event.target.value
                        ? Number(event.target.value)
                        : null,
                    })
                  }
                />
              </Field>
              <Field label="Repo URL">
                <Input
                  className="bg-[#111]"
                  value={draft.repoUrl}
                  onChange={(event) => onChange({ repoUrl: event.target.value })}
                />
              </Field>
              <Field label="Linked file">
                <Input
                  className="bg-[#111]"
                  value={draft.linkedFile}
                  onChange={(event) => onChange({ linkedFile: event.target.value })}
                />
              </Field>
              <Field label="Linked sessions">
                <Input
                  className="bg-[#111]"
                  placeholder="session-id, another-session-id"
                  value={draft.linkedSessionIds.join(", ")}
                  onChange={(event) => onChange({ linkedSessionIds: normalizeStringArray(event.target.value) })}
                />
              </Field>
              <Field label="Pull request URL">
                <Input
                  className="bg-[#111]"
                  value={draft.linkedPullRequest}
                  onChange={(event) => onChange({ linkedPullRequest: event.target.value })}
                />
              </Field>
              <Field label="Issue URL">
                <Input
                  className="bg-[#111]"
                  value={draft.linkedIssue}
                  onChange={(event) => onChange({ linkedIssue: event.target.value })}
                />
              </Field>
              <div className="rounded-md border border-border/70 bg-[#141414] p-3">
                <div className="mb-3 text-sm font-medium">Background run</div>
                <div className="grid grid-cols-2 gap-3">
                  <Field label="Run id">
                    <Input
                      className="bg-[#111]"
                      value={draft.runId}
                      onChange={(event) => onChange({ runId: event.target.value })}
                    />
                  </Field>
                  <Field label="Session id">
                    <Input
                      className="bg-[#111]"
                      value={draft.sessionId}
                      onChange={(event) => onChange({ sessionId: event.target.value })}
                    />
                  </Field>
                </div>
                <Field label="Last agent status">
                  <Input
                    className="bg-[#111]"
                    value={draft.lastAgentStatus}
                    onChange={(event) => onChange({ lastAgentStatus: event.target.value })}
                  />
                </Field>
                <Field label="Last agent error">
                  <Input
                    className="bg-[#111]"
                    value={draft.lastAgentError}
                    onChange={(event) => onChange({ lastAgentError: event.target.value })}
                  />
                </Field>
              </div>
            </div>
          </details>
        </div>
        <div className="flex items-center gap-2 border-t border-border/70 p-3">
          <Button
            className="mr-auto"
            variant="ghost"
            size="sm"
            onClick={onDelete}
          >
            <Trash2 className="size-4" />
            Delete
          </Button>
        </div>
      </div>
    </aside>
  );
}

function Field({ children, label }: { children: ReactNode; label: string }) {
  return (
    <label className="mb-3 block">
      <span className="mb-1.5 block text-xs font-medium text-muted-foreground">
        {label}
      </span>
      {children}
    </label>
  );
}

function SelectField<T extends string>({
  label,
  onChange,
  options,
  value,
}: {
  label: string;
  onChange: (value: T) => void;
  options: Record<T, string>;
  value: T;
}) {
  return (
    <Field label={label}>
      <select
        className="h-9 w-full rounded-md border border-input bg-[#111] px-3 text-sm outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50"
        value={value}
        onChange={(event) => onChange(event.target.value as T)}
      >
        {Object.entries(options).map(([optionValue, labelText]) => (
          <option key={optionValue} value={optionValue}>
            {labelText as string}
          </option>
        ))}
      </select>
    </Field>
  );
}

function statusTone(status: ActionStatus): "default" | "amber" | "blue" | "green" {
  if (status === "doing") return "blue";
  if (status === "review") return "amber";
  if (status === "done") return "green";
  return "default";
}

function statusDotClass(status: ActionStatus) {
  if (status === "doing") return "bg-sky-400";
  if (status === "review") return "bg-amber-400";
  if (status === "done") return "bg-emerald-400";
  return "bg-muted-foreground";
}

function Pill({
  children,
  tone = "default",
}: {
  children: ReactNode;
  tone?: "default" | "amber" | "blue" | "green";
}) {
  return (
    <span
      className={cn(
        "inline-flex items-center rounded-full border px-2 py-0.5 text-[11px]",
        tone === "amber"
          ? "border-amber-400/40 text-amber-300"
          : tone === "blue"
            ? "border-sky-400/40 text-sky-300"
            : tone === "green"
              ? "border-emerald-400/40 text-emerald-300"
            : "border-border text-muted-foreground",
      )}
    >
      {children}
    </span>
  );
}
