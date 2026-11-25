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
  Pin,
  Plus,
  X,
} from "lucide-react";
import {
  AsyncListBoundary,
  EmptyState,
  FormField,
  ModalDialog,
  PanelSurface,
} from "@/ui/design/patterns";
import {
  Button,
  IconButton,
  SkeletonList,
  Textarea,
  Spinner,
} from "@/ui/design/primitives";
import {
  useScaffoldPortForSurface,
} from "@/stores/ai/scaffolds";
import { surfaceUserActionError } from "@/stores/userActions";
import { cn } from "@/lib/utils";
import type { ScaffoldPort } from "@/ports";
import type { PaneContributionRenderProps } from "@/ui/workbench/protocol";
import type {
  TaskBlock,
  TaskListState,
  TaskStatus,
} from "@/lib/types";
import { editorScopeOf } from "@/ui/workbench/overlays/afterEditorKeyHandled";
import "../scaffolds.css";

const STATUS_ORDER: TaskStatus[] = ["pending", "in_progress", "completed"];

function nextStatus(current: TaskStatus): TaskStatus {
  const i = STATUS_ORDER.indexOf(current);
  return STATUS_ORDER[(i + 1) % STATUS_ORDER.length] ?? "pending";
}

export function TaskListSurface({
  contract,
  pane,
}: Partial<PaneContributionRenderProps>) {
  const scaffolds = useScaffoldPortForSurface(contract, pane, "task_list");
  return (
    <PanelSurface className="lens-scaffold-task-surface">
      <TaskListCard scaffoldPort={scaffolds} />
    </PanelSurface>
  );
}

export function TaskListCard({
  className,
  pinned = false,
  collapsed = false,
  onPinnedChange,
  onCollapsedChange,
  scaffoldPort,
}: {
  className?: string;
  pinned?: boolean;
  collapsed?: boolean;
  onPinnedChange?: (pinned: boolean) => void;
  onCollapsedChange?: (collapsed: boolean) => void;
  scaffoldPort?: ScaffoldPort;
}) {
  const fallbackScaffolds = useScaffoldPortForSurface(null, null, "task_list");
  const scaffolds = scaffoldPort ?? fallbackScaffolds;
  const data = scaffolds.getScaffold("task_list");
  const state = data?.state as TaskListState | undefined;
  const tasks = state?.tasks ?? [];
  const loading = data?.status === "loading";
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
      surfaceUserActionError(e, {
        area: "task-list",
        action: "task.add",
        details: { subject },
        message: "Could not add task.",
      });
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
        surfaceUserActionError(e, {
          area: "task-list",
          action: "task.update-status",
          details: {
            taskId: task.id,
            status: nextStatus(task.status),
          },
          message: "Could not update task status.",
        });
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
        surfaceUserActionError(e, {
          area: "task-list",
          action: "task.remove",
          details: { taskId: task.id },
          message: "Could not remove task.",
        });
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
      <div className={cn("lens-scaffold-task-card", className)}>
        <section className="u-min-w-0">
          <div className="lens-scaffold-task-heading-row">
            <Blocks
              className="lens-scaffold-task-heading-icon"
              aria-label="Scaffold"
            />
            <h2 className="lens-scaffold-task-heading">Progress</h2>
            <div className="u-flex-1" />
            {onPinnedChange && (
              <IconButton
                type="button"
                onClick={() => onPinnedChange(!pinned)}
                aria-pressed={pinned}
                variant="ghost"
                size="icon-xs"
                className="lens-scaffold-task-icon-btn"
                data-active={pinned ? "true" : "false"}
                title={pinned ? "Unpin task scaffold" : "Pin task scaffold"}
                aria-label={pinned ? "Unpin task scaffold" : "Pin task scaffold"}
              >
                <Pin className="lens-scaffold-task-glyph-sm" style={{ fill: "currentColor" }} />
              </IconButton>
            )}
            {onCollapsedChange && (
              <IconButton
                type="button"
                onClick={() => onCollapsedChange(!collapsed)}
                variant="ghost"
                size="icon-xs"
                className="lens-scaffold-task-icon-btn"
                title={collapsed ? "Expand progress" : "Collapse progress"}
                aria-label={collapsed ? "Expand progress" : "Collapse progress"}
              >
                <ChevronDown
                  className="lens-scaffold-task-glyph-sm"
                  data-collapsed={collapsed ? "true" : "false"}
                />
              </IconButton>
            )}
          </div>

          {!collapsed && (
            <>
              <div className="lens-scaffold-task-rows">
                <AsyncListBoundary
                  loading={loading}
                  isEmpty={tasks.length === 0}
                  loadingFallback={<SkeletonList rows={5} leading rowHeight={40} />}
                  emptyFallback={
                    <EmptyState
                      className="lens-scaffold-task-empty"
                      body="No progress items yet."
                    />
                  }
                >
                  {tasks.map((task) => (
                    <ProgressTaskRow
                      key={task.id}
                      task={task}
                      busy={busy === task.id}
                      disabled={busy !== null}
                      onCycle={() => void cycleTask(task)}
                      onRemove={() => void removeTask(task)}
                    />
                  ))}
                </AsyncListBoundary>
              </div>

              <Button
                type="button"
                onClick={() => setAddDialogOpen(true)}
                disabled={busy !== null}
                variant="ghost"
                size="sm"
                className="lens-scaffold-add-btn"
              >
                <Plus className="lens-scaffold-task-glyph-sm" />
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
      if (event.key !== "Escape" || busy) return;
      // An Escape a Lens editor with the preview on already used (collapsing
      // a selection, vim leaving Insert mode) does not also close the dialog
      // (§6c R4).
      if (event.defaultPrevented && editorScopeOf(event.target)) return;
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [busy, onClose]);

  if (typeof document === "undefined") return null;

  return createPortal(
    <ModalDialog
      titleId="add-task-title"
      overlayClassName="lens-scaffold-task-modal-overlay"
      panelClassName="lens-scaffold-task-modal-panel"
      bodyClassName="lens-scaffold-task-modal-body"
      footerClassName="lens-scaffold-task-modal-footer"
      header={
        <div className="lens-modal-titlebar lens-scaffold-task-modal-titlebar">
          <h3
            id="add-task-title"
            className="lens-scaffold-task-modal-title"
          >
            Task details
          </h3>
        </div>
      }
      footer={
        <>
          <Button
            type="button"
            onClick={onClose}
            disabled={busy}
            variant="ghost"
            size="sm"
            className="lens-scaffold-task-modal-btn-cancel"
          >
            Cancel
          </Button>
          <Button
            type="submit"
            disabled={busy || !draft.trim()}
            variant="primary"
            size="sm"
            className="lens-scaffold-task-modal-btn-add"
          >
            {busy ? <Spinner className="lens-scaffold-spin" /> : <Plus className="lens-scaffold-glyph-xs" />}
            <span>{busy ? "Adding" : "Add"}</span>
          </Button>
        </>
      }
      closeOnOverlayMouseDown
      onClose={busy ? undefined : onClose}
      formProps={{ onSubmit }}
    >
      <FormField
        as="div"
        label="Task"
        labelAs="label"
        labelClassName="lens-scaffold-task-modal-label"
        labelProps={{ htmlFor: "new-task-input" }}
      >
        <Textarea
          id="new-task-input"
          ref={inputRef}
          value={draft}
          onChange={(event) => onDraftChange(event.target.value)}
          disabled={busy}
          placeholder="Describe the next concrete thing to do"
          className="lens-scaffold-task-modal-textarea"
          autoComplete="off"
          spellCheck={false}
        />
      </FormField>
    </ModalDialog>,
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
    <div className="lens-scaffold-task-row">
      <IconButton
        type="button"
        onClick={onCycle}
        disabled={disabled}
        title={`Status: ${task.status}`}
        aria-label={`Status: ${task.status}`}
        variant="ghost"
        size="icon-xs"
        className="lens-scaffold-task-cycle-btn"
      >
        <StatusIcon status={task.status} busy={busy} />
      </IconButton>
      <div className="lens-scaffold-task-content">
        <div
          className="lens-scaffold-task-label"
          data-status={task.status}
        >
          {label || "Untitled task"}
        </div>
        {task.description && (
          <div className="lens-scaffold-task-description">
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
        className="lens-scaffold-task-remove-btn"
      >
        <X className="lens-scaffold-glyph-xs" />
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
  if (busy) return <Spinner className="lens-scaffold-task-status-icon" />;
  if (status === "completed") return <Check className="lens-scaffold-task-status-icon" />;
  if (status === "in_progress") return <Spinner className="lens-scaffold-task-status-icon" />;
  return <Circle className="lens-scaffold-task-status-icon" />;
}
