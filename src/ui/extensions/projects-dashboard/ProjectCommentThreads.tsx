import { useId, useState } from "react";
import { ListItemRow } from "@/ui/design/patterns";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import { TaskDiscussionMark, type TaskDiscussionSummaries, type PersistedActionItem } from "@/ui/extensions/host";
import { fullTime, isoTime } from "./projectDecisions";

type ProjectThreads = NonNullable<ReturnType<typeof TaskDiscussionSummaries.useProject>["threads"]>;
type CommentThreadRow = ProjectThreads[number] & { task: PersistedActionItem; activityAt: number };

export function projectCommentThreadRows(threads: ProjectThreads, actions: readonly PersistedActionItem[]): CommentThreadRow[] {
  const tasks = new Map(actions.map(action => [action.id, action]));
  return threads.flatMap(thread => {
    const task = tasks.get(thread.taskId);
    return task ? [{ ...thread, task, activityAt: thread.latest?.createdAt ?? thread.createdAt }] : [];
  }).sort((a, b) => b.activityAt - a.activityAt || b.createdAt - a.createdAt || a.threadId.localeCompare(b.threadId));
}

const FILTERS = ["open", "closed", "all"] as const;

export function ProjectCommentThreads({ rows, unavailable, onOpen }: {
  rows: readonly CommentThreadRow[] | null;
  unavailable: boolean;
  onOpen(taskId: string, commentThreadId: string): void;
}) {
  const rowId = useId();
  const [filter, setFilter] = useState<(typeof FILTERS)[number]>("open");
  const visible = rows?.filter(row => filter === "all" || row.state === filter);
  const emptyText = unavailable ? "Comment threads are unavailable."
    : !visible ? "Loading comment threads…"
    : filter === "all" ? "No comment threads." : `No ${filter} comment threads.`;

  return (
    <section className="lens-projects-project-decisions" aria-label="Comment threads">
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
      {visible?.length && !unavailable ? (
        <ul className="lens-projects-decisions lens-project-action-rows" aria-label="Project comment threads">
          {visible.map(row => {
            const { task, threadId, latest, activityAt } = row;
            const taskLabel = [task.ref, task.title].filter(Boolean).join(" ");
            const metaId = `${rowId}-${threadId}`;
            return (
              <li key={threadId}>
                <ListItemRow
                  aria-label={`Open comment thread on ${taskLabel}${latest?.preview ? `: ${latest.preview}` : ""}`}
                  aria-describedby={metaId}
                  className="lens-project-action-row lens-projects-comment-row"
                  onPress={() => onOpen(task.id, threadId)}
                  icon={<span title={task.ref ?? undefined}>{task.ref}</span>}
                  iconClassName="lens-board-ref-column"
                  title={task.title}
                  titleClassName="lens-projects-comment-title u-truncate"
                  subtitle={latest?.preview}
                  subtitleClassName="lens-projects-comment-preview u-truncate"
                  contentClassName="u-flex-1 u-min-w-0"
                  actions={<span id={metaId} className="u-row u-gap-2">
                    <TaskDiscussionMark taskId={task.id} summary={row} />
                    <time className="lens-projects-decision-age" dateTime={isoTime(activityAt)} title={fullTime(activityAt)}>
                      {formatRelativeTime(activityAt)}
                    </time>
                  </span>}
                />
              </li>
            );
          })}
        </ul>
      ) : <p className="lens-projects-home-empty" role="status">{emptyText}</p>}
    </section>
  );
}
