import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { createPortal } from "react-dom";
import {
  Blocks,
  Check,
  ChevronDown,
  Circle,
  Loader2,
  Pin,
  Plus,
  X,
} from "lucide-react";
import { PanelSurface } from "@/ui/design/patterns";
import {
  Button,
  IconButton,
  Textarea,
} from "@/ui/design/primitives";
import { useScaffoldPort } from "@/stores/ai/scaffolds";
import { cn } from "@/lib/utils";
import type { PaneContributionRenderProps } from "@/ui/workbench/protocol";
import type {
  TaskBlock,
  TaskListState,
  TaskStatus,
} from "@/lib/types";

const STATUS_ORDER: TaskStatus[] = ["pending", "in_progress", "completed"];

function nextStatus(current: TaskStatus): TaskStatus {
  const i = STATUS_ORDER.indexOf(current);
  return STATUS_ORDER[(i + 1) % STATUS_ORDER.length] ?? "pending";
}

export function TaskListSurface({ pane }: Partial<PaneContributionRenderProps>) {
  return (
    <PanelSurface className="bg-panel p-3">
      <TaskListCard surfaceBinding={pane?.surfaceBinding} />
    </PanelSurface>
  );
}

export function TaskListCard({
  className,
  pinned = false,
  collapsed = false,
  onPinnedChange,
  onCollapsedChange,
  surfaceBinding,
}: {
  className?: string;
  pinned?: boolean;
  collapsed?: boolean;
  onPinnedChange?: (pinned: boolean) => void;
  onCollapsedChange?: (collapsed: boolean) => void;
  surfaceBinding?: PaneContributionRenderProps["pane"]["surfaceBinding"];
}) {
  const scaffolds = useScaffoldPort(surfaceBinding);
  const data = scaffolds.getScaffold("task_list");
  const state = data?.state as TaskListState | undefined;
  const tasks = state?.tasks ?? [];
  const [draft, setDraft] = useState("");
  const [addDialogOpen, setAddDialogOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);

  const addTask = useCallback(async () => {
    const subject = draft.trim();
    if (!subject || busy) return;
    setBusy("__new__");
    setDraft("");
    try {
      await scaffolds.invoke({
        scaffoldType: "task_list",
        operation: "add",
        params: {
          subject,
          description: "",
        },
      });
      setAddDialogOpen(false);
    } catch (e) {
      console.error("task_list.add failed", e);
    } finally {
      setBusy(null);
    }
  }, [scaffolds, busy, draft]);

  const cycleTask = useCallback(
    async (task: TaskBlock) => {
      if (!task.id || busy) return;
      setBusy(task.id);
      try {
        await scaffolds.invoke({
          scaffoldType: "task_list",
          operation: "update_status",
          params: {
            id: task.id,
            status: nextStatus(task.status),
          },
        });
      } catch (e) {
        console.error("task_list.update_status failed", e);
      } finally {
        setBusy(null);
      }
    },
    [scaffolds, busy],
  );

  const removeTask = useCallback(
    async (task: TaskBlock) => {
      if (!task.id || busy) return;
      setBusy(task.id);
      try {
        await scaffolds.invoke({
          scaffoldType: "task_list",
          operation: "remove",
          params: { id: task.id },
        });
      } catch (e) {
        console.error("task_list.remove failed", e);
      } finally {
        setBusy(null);
      }
    },
    [scaffolds, busy],
  );

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void addTask();
  };

  return (
      <div
        className={cn(
          "mx-auto flex w-full max-w-[24rem] flex-col rounded-2xl border border-border bg-card/95 px-4 py-3 text-sm shadow-xl shadow-black/20",
          className,
        )}
      >
        <section className="min-w-0">
          <div className="mb-2 flex items-center gap-2">
            <Blocks
              className="size-3.5 text-muted-foreground"
              aria-label="Scaffold"
            />
            <h2 className="text-sm font-medium text-muted-foreground">Progress</h2>
            <div className="flex-1" />
            {onPinnedChange && (
              <IconButton
                type="button"
                onClick={() => onPinnedChange(!pinned)}
                aria-pressed={pinned}
                variant="ghost"
                size="icon-xs"
                className={cn(
                  "flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground",
                  pinned && "bg-secondary text-foreground",
                )}
                title={pinned ? "Unpin task scaffold" : "Pin task scaffold"}
                aria-label={pinned ? "Unpin task scaffold" : "Pin task scaffold"}
              >
                <Pin className="size-3.5 fill-current" />
              </IconButton>
            )}
            {onCollapsedChange && (
              <IconButton
                type="button"
                onClick={() => onCollapsedChange(!collapsed)}
                variant="ghost"
                size="icon-xs"
                className="flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
                title={collapsed ? "Expand progress" : "Collapse progress"}
                aria-label={collapsed ? "Expand progress" : "Collapse progress"}
              >
                <ChevronDown
                  className={cn(
                    "size-3.5 transition-transform",
                    collapsed && "-rotate-90",
                  )}
                />
              </IconButton>
            )}
          </div>

          {!collapsed && (
            <>
              <div className="flex flex-col gap-1">
                {tasks.length === 0 ? (
                  <div className="px-0.5 py-2 text-xs text-muted-foreground">
                    No progress items yet.
                  </div>
                ) : (
                  tasks.map((task) => (
                    <ProgressTaskRow
                      key={task.id}
                      task={task}
                      busy={busy === task.id}
                      disabled={busy !== null}
                      onCycle={() => void cycleTask(task)}
                      onRemove={() => void removeTask(task)}
                    />
                  ))
                )}
              </div>

              <Button
                type="button"
                onClick={() => setAddDialogOpen(true)}
                disabled={busy !== null}
                variant="ghost"
                size="sm"
                className="mt-2 inline-flex h-7 items-center gap-1.5 rounded-md px-1.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Plus className="size-3.5" />
                <span>Add task</span>
              </Button>
            </>
          )}
        </section>

        {addDialogOpen && (
          <AddTaskModal
            draft={draft}
            busy={busy === "__new__"}
            onDraftChange={setDraft}
            onSubmit={onSubmit}
            onClose={() => {
              if (busy === "__new__") return;
              setAddDialogOpen(false);
            }}
          />
        )}
      </div>
  );
}

function AddTaskModal({
  draft,
  busy,
  onDraftChange,
  onSubmit,
  onClose,
}: {
  draft: string;
  busy: boolean;
  onDraftChange: (value: string) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onClose: () => void;
}) {
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    window.requestAnimationFrame(() => inputRef.current?.focus());
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [busy, onClose]);

  if (typeof document === "undefined") return null;

  return createPortal(
    <div
      className="lens-modal-overlay fixed inset-0 z-[200] flex items-center justify-center px-4 py-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <form
        role="dialog"
        aria-modal="true"
        aria-labelledby="add-task-title"
        onSubmit={onSubmit}
        className="lens-modal-panel w-full max-w-[40.25rem] overflow-hidden border border-border bg-card text-sm"
      >
        <div className="lens-modal-titlebar flex h-10 items-center border-b border-border px-4">
          <h3
            id="add-task-title"
            className="text-sm font-medium text-muted-foreground"
          >
            Task details
          </h3>
        </div>

        <div className="p-4">
          <label
            htmlFor="new-task-input"
            className="mb-2 block text-xs text-muted-foreground"
          >
            Task
          </label>
          <Textarea
            id="new-task-input"
            ref={inputRef}
            value={draft}
            onChange={(event) => onDraftChange(event.target.value)}
            disabled={busy}
            placeholder="Describe the next concrete thing to do"
            className="min-h-44 w-full resize-y rounded-lg border border-border bg-background px-3 py-3 text-sm leading-relaxed text-foreground outline-none placeholder:text-muted-foreground focus:border-ring disabled:opacity-60"
            autoComplete="off"
            spellCheck={false}
          />
        </div>

        <div className="flex justify-end gap-2 border-t border-border px-4 py-3">
          <Button
            type="button"
            onClick={onClose}
            disabled={busy}
            variant="ghost"
            size="sm"
            className="h-8 rounded-md px-3 text-xs text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
          >
            Cancel
          </Button>
          <Button
            type="submit"
            disabled={busy || !draft.trim()}
            variant="primary"
            size="sm"
            className="inline-flex h-8 items-center gap-1.5 rounded-md px-3 text-xs disabled:opacity-50"
          >
            {busy ? <Loader2 className="size-3 animate-spin" /> : <Plus className="size-3" />}
            <span>{busy ? "Adding" : "Add"}</span>
          </Button>
        </div>
      </form>
    </div>,
    document.body,
  );
}

function ProgressTaskRow({
  task,
  busy,
  disabled,
  onCycle,
  onRemove,
}: {
  task: TaskBlock;
  busy: boolean;
  disabled: boolean;
  onCycle: () => void;
  onRemove: () => void;
}) {
  const label =
    task.status === "in_progress" && task.activeForm
      ? task.activeForm
      : task.content;
  return (
    <div className="group flex min-w-0 items-start gap-2 rounded-md px-0.5 py-0.5 text-muted-foreground">
      <IconButton
        type="button"
        onClick={onCycle}
        disabled={disabled}
        title={`Status: ${task.status}`}
        aria-label={`Status: ${task.status}`}
        variant="ghost"
        size="icon-xs"
        className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-60"
      >
        <StatusIcon status={task.status} busy={busy} />
      </IconButton>
      <div className="min-w-0 flex-1">
        <div
          className={cn(
            "break-words text-sm leading-snug",
            task.status === "completed"
              ? "text-muted-foreground line-through decoration-muted-foreground/50"
              : "text-foreground/82",
          )}
        >
          {label || "Untitled task"}
        </div>
        {task.description && (
          <div className="mt-0.5 break-words text-xs leading-snug text-muted-foreground">
            {task.description}
          </div>
        )}
      </div>
      <IconButton
        type="button"
        onClick={onRemove}
        disabled={disabled}
        title="Remove task"
        aria-label="Remove task"
        variant="ghost"
        size="icon-xs"
        className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground opacity-0 hover:bg-accent hover:text-foreground group-hover:opacity-100 disabled:cursor-not-allowed disabled:opacity-30"
      >
        <X className="size-3" />
      </IconButton>
    </div>
  );
}

function StatusIcon({
  status,
  busy,
}: {
  status: TaskStatus;
  busy: boolean;
}) {
  if (busy) return <Loader2 className="size-3.5 animate-spin" />;
  if (status === "completed") return <Check className="size-3.5" />;
  if (status === "in_progress") return <Loader2 className="size-3.5 animate-spin" />;
  return <Circle className="size-3.5" />;
}
