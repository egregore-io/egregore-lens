import {
  createContext, useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore,
  type ReactNode,
} from "react";
import { MessageCircle } from "lucide-react";
import type { TaskDiscussionSummary } from "@/ports/comments/CommentsPort";
import { useRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import { CommentAuthorAvatar } from "./CommentThreadParts";
import { hasSeenTaskEntry, subscribeTaskSeen } from "./taskDiscussionSeen";
import { replyDoorAuthorText, UNKNOWN_AUTHOR_NAME } from "./commentFormat";
import "./comment-threads.css";

const EMPTY: ReadonlyMap<string, TaskDiscussionSummary> = new Map();
const Summaries = createContext(EMPTY);

/** One summary read and one change subscription for a collection of task rows. */
export function TaskDiscussionSummaries({ tasks, children }: {
  tasks: readonly { id: string }[];
  children: ReactNode;
}) {
  const port = useRuntimeCommentsPort();
  // A reorder, status change, or title edit still describes the same read.
  const idsKey = useMemo(() => JSON.stringify([...new Set(tasks.map((task) => task.id))].sort()), [tasks]);
  const ids = useMemo<string[]>(() => JSON.parse(idsKey), [idsKey]);
  const [page, setPage] = useState<{ port: typeof port; ids: string[]; rows: typeof EMPTY }>();

  useEffect(() => {
    const read = port?.listTaskSummaries;
    if (!port || !read || !ids.length) return;
    let active = true;
    let busy = false;
    const keys = new Set(ids);
    const pending = new Set<string>();
    let rows = new Map<string, TaskDiscussionSummary>();
    const refresh = async (changed: readonly string[]) => {
      changed.forEach((id) => pending.add(id));
      if (busy) return;
      busy = true;
      while (active && pending.size) {
        const batch = [...pending];
        pending.clear();
        let results: readonly TaskDiscussionSummary[] = [];
        try {
          results = await read(batch);
        } catch {
          // Hide unavailable summaries. A later event can refresh them.
        }
        if (!active) break;
        rows = new Map(rows);
        batch.forEach((id) => rows.delete(id));
        results.forEach((summary) => rows.set(summary.taskId, summary));
        setPage({ port, ids, rows });
      }
      busy = false;
    };
    let unsubscribe: (() => void) | undefined;
    try {
      unsubscribe = port.subscribe(({ subjectKind, subjectKey }) => {
        if (!active || (subjectKind && subjectKind !== "task")) return;
        if (subjectKey && !keys.has(subjectKey)) return;
        void refresh(subjectKey ? [subjectKey] : ids);
      });
    } catch {
      // A read can still succeed when the event channel is unavailable.
    }
    void refresh(ids);
    return () => {
      active = false;
      try {
        unsubscribe?.();
      } catch {
        // A disconnected subscription must not interrupt board navigation.
      }
    };
  }, [ids, port]);

  const current = page && page.port === port && page.ids === ids ? page.rows : EMPTY;
  return <Summaries.Provider value={current}>{children}</Summaries.Provider>;
}

export function TaskDiscussionMark({ taskId }: { taskId: string }) {
  const summary = useContext(Summaries).get(taskId);
  return summary ? <DiscussionBadge summary={summary} /> : null;
}

function DiscussionBadge({ summary }: { summary: TaskDiscussionSummary }) {
  const { count, latest, taskId } = summary;
  const subscribe = useCallback((notify: () => void) => subscribeTaskSeen(taskId, notify), [taskId]);
  const unread = useSyncExternalStore(subscribe, () => Boolean(latest && !hasSeenTaskEntry(taskId, latest.id)), () => false);
  const author = latest?.author;
  const incoming = author?.kind === "agent" || author?.kind === "reply_door";
  const turn = incoming ? "you" : author?.kind === "user" ? "agent" : "unknown";
  const label = [`${count} ${count === 1 ? "message" : "messages"}`];
  if (unread) label.push("new discussion");
  if (author) {
    if (author.kind === "reply_door") label.push(replyDoorAuthorText(author.label));
    else label.push(author.kind === "user" ? "Last from you" : `Last from ${author.label || UNKNOWN_AUTHOR_NAME}`);
    if (incoming) label.push("waiting on you");
  }
  return (
    <span className="lens-comments-discussion-mark" role="img" aria-label={label.join(", ")}
      title={latest?.preview} data-turn={turn} data-unread={unread}>
      <MessageCircle aria-hidden="true" />
      {count}
      {author && <CommentAuthorAvatar author={author} />}
    </span>
  );
}
