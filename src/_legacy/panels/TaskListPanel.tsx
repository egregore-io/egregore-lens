// TaskList scaffold body — Claude Code-style task tracker, rendered to
// look like an editor view of a checklist document. Click a status glyph
// to cycle pending → in_progress → completed. Click "+ task" to add.
// Bidirectional: agent sees mutations on its next turn.

import { useState } from "react";
import type { TaskBlock, TaskListState, TaskStatus } from "../../lib/types";
import type { InvokeFn } from "./index";

interface Props {
  summary: string;
  state: TaskListState;
  onInvoke?: InvokeFn;
}

const STATUS_ORDER: TaskStatus[] = ["pending", "in_progress", "completed"];
const STATUS_GLYPH: Record<TaskStatus, string> = {
  pending: "○",
  in_progress: "▶",
  completed: "✓",
};

function nextStatus(current: TaskStatus): TaskStatus {
  const i = STATUS_ORDER.indexOf(current);
  return STATUS_ORDER[(i + 1) % STATUS_ORDER.length];
}

export function TaskListPanel({ state, onInvoke }: Props) {
  const tasks = state.tasks || [];
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState<string | null>(null); // task id or "__new__"

  const pending = tasks.filter((t) => t.status === "pending").length;
  const inProgress = tasks.filter((t) => t.status === "in_progress").length;
  const completed = tasks.filter((t) => t.status === "completed").length;

  const addTask = async () => {
    if (!onInvoke || busy) return;
    const subject = draft.trim();
    if (!subject) return;
    setBusy("__new__");
    setDraft("");
    try {
      await onInvoke("task_list", "add", { subject });
    } finally {
      setBusy(null);
    }
  };

  const cycle = async (task: TaskBlock) => {
    if (!onInvoke || busy) return;
    const target = nextStatus(task.status);
    setBusy(task.id);
    try {
      await onInvoke("task_list", "update_status", { id: task.id, status: target });
    } finally {
      setBusy(null);
    }
  };

  const remove = async (task: TaskBlock) => {
    if (!onInvoke || busy) return;
    setBusy(task.id);
    try {
      await onInvoke("task_list", "remove", { id: task.id });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="tasks">
      <div className="tasks-bar">
        <span className="tasks-count tasks-count-pending">{pending} pending</span>
        <span className="tasks-count tasks-count-active">{inProgress} in progress</span>
        <span className="tasks-count tasks-count-done">{completed} done</span>
      </div>

      <div className="tasks-doc">
        {tasks.length === 0 ? (
          <div className="tasks-empty">
            <span className="tasks-gutter mono">—</span>
            <span className="muted">No tasks. Add one below.</span>
          </div>
        ) : (
          tasks.map((t, i) => (
            <TaskRow
              key={t.id}
              task={t}
              line={i + 1}
              busy={busy === t.id}
              onCycle={() => cycle(t)}
              onRemove={onInvoke ? () => remove(t) : undefined}
            />
          ))
        )}
      </div>

      {onInvoke && (
        <form
          className="tasks-input-row"
          onSubmit={(e) => {
            e.preventDefault();
            addTask();
          }}
        >
          <span className="tasks-gutter mono tasks-gutter-add">+</span>
          <input
            className="tasks-input"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder={busy === "__new__" ? "adding…" : "imperative form, e.g. Run tests"}
            disabled={busy === "__new__"}
            autoComplete="off"
            spellCheck={false}
          />
        </form>
      )}
    </div>
  );
}

function TaskRow({
  task,
  line,
  busy,
  onCycle,
  onRemove,
}: {
  task: TaskBlock;
  line: number;
  busy: boolean;
  onCycle: () => void;
  onRemove?: () => void;
}) {
  const display =
    task.status === "in_progress" && task.activeForm ? task.activeForm : task.content;

  return (
    <div className={`tasks-row tasks-row-${task.status} ${busy ? "is-busy" : ""}`}>
      <span className="tasks-gutter mono" title={task.id}>{line}</span>
      <button
        type="button"
        className={`tasks-status tasks-status-${task.status}`}
        onClick={onCycle}
        disabled={busy}
        title={`status: ${task.status} — click to advance`}
        aria-label={`Status: ${task.status}`}
      >
        {STATUS_GLYPH[task.status]}
      </button>
      <div className="tasks-body">
        <div className="tasks-subject">{display}</div>
        {task.description && <div className="tasks-desc">{task.description}</div>}
      </div>
      <span className="tasks-id mono">{task.id}</span>
      {onRemove && (
        <button
          type="button"
          className="tasks-remove"
          onClick={onRemove}
          disabled={busy}
          title="Remove task"
          aria-label="Remove task"
        >
          ✕
        </button>
      )}
    </div>
  );
}
