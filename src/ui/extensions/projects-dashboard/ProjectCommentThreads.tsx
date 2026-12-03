// The project page's Threads tab (C40 "Hosts"): every open or closed comment
// thread on the project's current tasks, and the project's decisions that
// have threads. A row expands IN PLACE to its discussion (the same
// CommentThreads panel a task card's Discuss shows: read, reply, start a
// thread, send through the project's delivery), so replying never leaves the
// tab (Owner 2026-11-25). The task reference stays a separate link to the task.
import "./control-center-tabs.css";
import { useId, useMemo, useState } from "react";
import { Button } from "@/ui/design/primitives";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import {
  CommentThreads,
  TaskDiscussionMark,
  TaskDiscussionSummaries,
  useProjectCommentDelivery,
  type CommentSubjectInput,
  type PersistedActionItem,
  PeekFor,
} from "@/ui/extensions/host";
import { fullTime, isoTime } from "./projectDecisions";

type ProjectThreads = NonNullable<ReturnType<typeof TaskDiscussionSummaries.useProject>["threads"]>;
export type CommentThreadRow = ProjectThreads[number] & { task: PersistedActionItem; activityAt: number };
export type ProjectDecisionThreads = ReturnType<typeof TaskDiscussionSummaries.useProjectDecisions>;
type DecisionThreadRow = NonNullable<ProjectDecisionThreads["rows"]>[number];

export function projectCommentThreadRows(threads: ProjectThreads, actions: readonly PersistedActionItem[]): CommentThreadRow[] {
  const tasks = new Map(actions.map(action => [action.id, action]));
  return threads.flatMap(thread => {
    const task = tasks.get(thread.taskId);
    return task ? [{ ...thread, task, activityAt: thread.latest?.createdAt ?? thread.createdAt }] : [];
  }).sort((a, b) => b.activityAt - a.activityAt || b.createdAt - a.createdAt || a.threadId.localeCompare(b.threadId));
}

/** Open threads of a project's discussed decisions, for the tab's count; null while unknown. */
export function openDecisionThreadCount(decisions: ProjectDecisionThreads): number | null {
  return decisions.rows ? decisions.rows.reduce((total, row) => total + row.openThreads, 0) : null;
}

const FILTERS = ["open", "closed", "all"] as const;

/** One row of the tab: a task's comment thread, or a decision with threads. */
type Entry =
  | { kind: "task"; key: string; ref: string; title: string; state: "open" | "closed"; activityAt: number; row: CommentThreadRow }
  | { kind: "decision"; key: string; ref: string; title: string; state: "open" | "closed"; activityAt: number; row: DecisionThreadRow };

function taskEntry(row: CommentThreadRow): Entry {
  return {
    kind: "task", key: `task\u0000${row.task.id}\u0000${row.threadId}`, ref: row.task.ref ?? "", title: row.task.title,
    state: row.state, activityAt: row.activityAt, row,
  };
}

function decisionEntry(row: DecisionThreadRow): Entry {
  return {
    kind: "decision", key: `decision\u0000${row.decisionId}`, ref: row.decisionRef ?? "", title: row.title ?? "Decision",
    state: row.openThreads > 0 ? "open" : "closed", activityAt: row.latest?.createdAt ?? 0, row,
  };
}

export function ProjectCommentThreads({ projectId, rows, unavailable, onRetry, decisions, onOpen }: {
  projectId: string | null;
  rows: readonly CommentThreadRow[] | null;
  unavailable: boolean;
  /** Read the project's task threads again after a failed read. */
  onRetry?: () => void;
  /** The project's decisions that have threads (absent: none are listed). */
  decisions?: ProjectDecisionThreads;
  /** The task reference's link: open the task, at that thread. */
  onOpen(taskId: string, commentThreadId: string): void;
}) {
  const baseId = useId();
  const [filter, setFilter] = useState<(typeof FILTERS)[number]>("open");
  // The row opened at the click, by its task (and thread) or decision id: one at a time.
  const [expanded, setExpanded] = useState<string | null>(null);
  const decisionRows = decisions ? decisions.rows : [];
  const entries = useMemo(() => {
    const all = [...(rows ?? []).map(taskEntry), ...(decisionRows ?? []).map(decisionEntry)];
    return all.sort((a, b) => b.activityAt - a.activityAt || a.key.localeCompare(b.key));
  }, [rows, decisionRows]);
  const visible = entries.filter(entry => filter === "all" || entry.state === filter);
  const tasksKnown = rows !== null && !unavailable;
  const decisionsKnown = decisionRows !== null && !decisions?.failed;
  const emptyText = filter === "all" ? "No comment threads." : `No ${filter} comment threads.`;

  return (
    <section className="lens-projects-project-decisions lens-threads-tab" aria-label="Comment threads">
      {/* v27 C-010: a heading and one line on what the list holds. Page and
          file threads join when the comments backend aggregates them (held). */}
      <header className="lens-threads-head">
        <h2>Threads</h2>
        <p>Comment threads on this project's tickets and decisions.</p>
      </header>
      <div className="u-row">
        <div className="lens-board-view-toggle-group u-row" role="group" aria-label="Filter comment threads">
          {FILTERS.map(value => (
            <button key={value} type="button" className="lens-board-view-btn"
              data-active={filter === value} aria-pressed={filter === value} onClick={() => setFilter(value)}>
              {value[0].toUpperCase() + value.slice(1)}
            </button>
          ))}
        </div>
      </div>
      {unavailable ? (
        <ReadProblem text={onRetry ? "Comment threads could not be read." : "Comment threads are unavailable."}
          retryLabel="Retry comment threads" onRetry={onRetry} />
      ) : rows === null ? (
        <p className="lens-projects-home-empty" role="status">Loading comment threads…</p>
      ) : null}
      {decisions?.failed ? (
        <ReadProblem text="Decision threads could not be read." retryLabel="Retry decision threads" onRetry={decisions.retry} />
      ) : decisionRows === null && tasksKnown ? (
        <p className="lens-projects-home-empty" role="status">Reading decision threads…</p>
      ) : null}
      {visible.length ? (
        <ul className="lens-projects-decisions lens-project-action-rows" aria-label="Project comment threads">
          {visible.map(entry => (
            <ThreadRow
              key={entry.key}
              entry={entry}
              baseId={`${baseId}-${entries.indexOf(entry)}`}
              projectId={projectId}
              open={expanded === entry.key}
              onToggle={() => setExpanded(current => current === entry.key ? null : entry.key)}
              onOpen={onOpen}
            />
          ))}
        </ul>
      ) : tasksKnown && decisionsKnown ? (
        <p className="lens-projects-home-empty" role="status">{emptyText}</p>
      ) : null}
      {decisions?.more ? (
        <p className="lens-projects-home-empty">Only the most recently discussed decisions are listed.</p>
      ) : null}
    </section>
  );
}

function ReadProblem({ text, retryLabel, onRetry }: { text: string; retryLabel: string; onRetry?: () => void }) {
  return (
    <div className="u-row u-gap-2">
      <p className="lens-projects-home-empty" role="status">{text}</p>
      {onRetry ? <Button variant="ghost" size="xs" aria-label={retryLabel} onClick={onRetry}>Retry</Button> : null}
    </div>
  );
}

function ThreadRow({ entry, baseId, projectId, open, onToggle, onOpen }: {
  entry: Entry;
  baseId: string;
  projectId: string | null;
  open: boolean;
  onToggle(): void;
  onOpen(taskId: string, commentThreadId: string): void;
}) {
  const toggleId = `${baseId}-toggle`;
  const panelId = `${baseId}-panel`;
  const previewId = `${baseId}-preview`;
  const metaId = `${baseId}-meta`;
  const label = [entry.ref, entry.title].filter(Boolean).join(" ");
  const latest = entry.row.latest;
  const markSummary = entry.kind === "task"
    ? entry.row
    : { taskId: entry.row.decisionId, count: entry.row.count, state: entry.state, latest: entry.row.latest };
  return (
    <li className="lens-project-action-item" data-open={open ? "true" : undefined}>
      <div className="lens-project-action-row lens-projects-comment-row">
        <span className="lens-board-ref-column">
          {/* The ticket or decision number peeks on hover; its click is unchanged. */}
          {entry.kind === "task" && entry.ref ? (
            <PeekFor ticket={entry.ref}>
              <button type="button" className="lens-board-alias lens-projects-comment-ref"
                aria-label={`Open ${label}`}
                onClick={() => onOpen(entry.row.task.id, entry.row.threadId)}>
                {entry.ref}
              </button>
            </PeekFor>
          ) : entry.ref ? (
            <PeekFor decision={entry.ref}><span>{entry.ref}</span></PeekFor>
          ) : <span>{entry.ref}</span>}
        </span>
        <button
          type="button"
          id={toggleId}
          className="lens-project-action-row-toggle"
          aria-label={label}
          aria-expanded={open}
          aria-controls={open ? panelId : undefined}
          aria-describedby={[latest?.preview ? previewId : null, metaId].filter(Boolean).join(" ")}
          onClick={onToggle}
        >
          <span className="lens-projects-comment-text u-flex-1 u-min-w-0">
            <span className="lens-projects-comment-title u-truncate">{entry.title}</span>
            {latest?.preview ? (
              <span id={previewId} className="lens-projects-comment-preview u-truncate">{latest.preview}</span>
            ) : null}
          </span>
        </button>
        <span id={metaId} className="u-row u-gap-2">
          <TaskDiscussionMark taskId={markSummary.taskId} summary={markSummary} />
          {entry.activityAt > 0 ? (
            <time className="lens-projects-decision-age" dateTime={isoTime(entry.activityAt)} title={fullTime(entry.activityAt)}>
              {formatRelativeTime(entry.activityAt)}
            </time>
          ) : null}
        </span>
      </div>
      {open ? (
        <div id={panelId} role="region" aria-labelledby={toggleId} className="lens-projects-comment-panel">
          {entry.kind === "task"
            ? <TaskThreadPanel task={entry.row.task} threadId={entry.row.threadId} />
            : <DecisionThreadPanel row={entry.row} projectId={projectId} />}
        </div>
      ) : null}
    </li>
  );
}

/** The task card's Discuss for this task, opened at the row's thread. */
function TaskThreadPanel({ task, threadId }: { task: PersistedActionItem; threadId: string }) {
  // Where this task's comments can be sent: its STORED project's linked
  // agents; the stored assignee preselects one only by its exact agent id.
  const delivery = useProjectCommentDelivery({
    projectId: task.egregoreProjectId || null,
    assigneeId: task.assignee?.id ?? null,
  });
  const subject = useMemo<CommentSubjectInput>(
    () => ({ kind: "task", taskId: task.id, alias: task.ref ?? null, title: task.title }),
    [task.id, task.ref, task.title],
  );
  const tasks = useMemo(() => [{ id: task.id }], [task.id]);
  const initial = useMemo(() => ({ taskId: task.id, threadId }), [task.id, threadId]);
  return (
    <TaskDiscussionSummaries tasks={tasks} initialCommentThread={initial}>
      <CommentThreads subject={subject} presentation="discussion" label={`Comments on ${task.ref ?? task.title}`} delivery={delivery} />
    </TaskDiscussionSummaries>
  );
}

/** DecisionDiscussion's panel for this decision, in the project shown. */
function DecisionThreadPanel({ row, projectId }: { row: DecisionThreadRow; projectId: string | null }) {
  const delivery = useProjectCommentDelivery({ projectId });
  const subject = useMemo<CommentSubjectInput>(
    () => ({ kind: "decision", decisionId: row.decisionId, alias: row.decisionRef, title: row.title, projectId }),
    [row.decisionId, row.decisionRef, row.title, projectId],
  );
  return (
    <CommentThreads subject={subject} presentation="discussion" label={`Comments on ${row.decisionRef ?? "this decision"}`} delivery={delivery} />
  );
}
