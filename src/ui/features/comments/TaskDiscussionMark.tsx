import {
  createContext, useCallback, useContext, useMemo, useSyncExternalStore,
  type ReactNode,
} from "react";
import { CircleCheck, MessageCircle } from "lucide-react";
import type { TaskDiscussionSummary } from "@/ports/comments/CommentsPort";
import { useRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import { CommentAuthorAvatar } from "./CommentThreadParts";
import { useProjectSurfaceThreads, useProjectCommentThreads, useProjectDecisionDiscussions, useTaskDiscussionRows } from "./useTaskDiscussionRows";
import { hasSeenTaskEntry, subscribeTaskSeen } from "./taskDiscussionSeen";
import { replyDoorAuthorText, UNKNOWN_AUTHOR_NAME } from "./commentFormat";
import "./comment-threads.css";

const NO_DECISIONS: readonly { id: string }[] = [];
const EMPTY: ReadonlyMap<string, TaskDiscussionSummary> = new Map();
const Summaries = createContext(EMPTY);
type CommentThreadTarget = { taskId: string; threadId: string };
const InitialCommentThread = createContext<CommentThreadTarget | undefined>(undefined);

export function useInitialCommentThread(taskId: string | null) {
  const target = useContext(InitialCommentThread);
  return target && target.taskId === taskId ? target.threadId : undefined;
}

/**
 * One summary read and one change subscription for a collection of task rows,
 * and one for the decisions shown among them. Both are found by their id.
 */
export function TaskDiscussionSummaries({ tasks, decisions = NO_DECISIONS, children, initialCommentThread }: {
  tasks: readonly { id: string }[];
  decisions?: readonly { id: string }[];
  children: ReactNode;
  initialCommentThread?: CommentThreadTarget;
}) {
  const inheritedTarget = useContext(InitialCommentThread);
  const port = useRuntimeCommentsPort();
  const { rows } = useTaskDiscussionRows(tasks, "board", port, port?.listTaskSummaries);
  const readDecisions = useMemo(() => port?.listDecisionSummaries && (async (ids: readonly string[]) =>
    (await port.listDecisionSummaries!(ids)).map((row): TaskDiscussionSummary => ({ ...row, taskId: row.decisionId }))), [port]);
  const { rows: decided } = useTaskDiscussionRows(decisions, "board", port, readDecisions, 0, "decision");
  const current = useMemo(() => rows?.length || decided?.length
    ? new Map([...rows ?? [], ...decided ?? []].map((row) => [row.taskId, row])) : EMPTY, [rows, decided]);
  return (
    <InitialCommentThread.Provider value={initialCommentThread ?? inheritedTarget}>
      <Summaries.Provider value={current}>{children}</Summaries.Provider>
    </InitialCommentThread.Provider>
  );
}

TaskDiscussionSummaries.useProject = useProjectCommentThreads;
TaskDiscussionSummaries.useProjectSurfaces = useProjectSurfaceThreads;
// The project's decisions that have a comment thread (the Threads tab), through the same door.
TaskDiscussionSummaries.useProjectDecisions = useProjectDecisionDiscussions;

/** Every task's discussion summary read by the nearest `TaskDiscussionSummaries` (empty outside one). */
export function useTaskDiscussionSummaryMap(): ReadonlyMap<string, TaskDiscussionSummary> {
  return useContext(Summaries);
}

/** Whether a task's latest discussion entry is new to this browser (C39 seen state). */
export function useTaskDiscussionUnread(taskId: string, latestId: string | null): boolean {
  const subscribe = useCallback((notify: () => void) => subscribeTaskSeen(taskId, notify), [taskId]);
  return useSyncExternalStore(subscribe, () => Boolean(latestId && !hasSeenTaskEntry(taskId, latestId)), () => false);
}

export function TaskDiscussionMark({ taskId, summary }: { taskId: string; summary?: TaskDiscussionSummary }) {
  const taskSummary = useContext(Summaries).get(taskId);
  const displayed = summary ?? taskSummary;
  return displayed ? <DiscussionBadge summary={displayed} showUnread={!summary} /> : null;
}

function DiscussionBadge({ summary, showUnread }: { summary: TaskDiscussionSummary; showUnread: boolean }) {
  const { count, latest, taskId } = summary;
  const open = summary.state === "open";
  const closed = summary.state === "closed";
  const subscribe = useCallback((notify: () => void) => subscribeTaskSeen(taskId, notify), [taskId]);
  const unread = useSyncExternalStore(subscribe, () => Boolean(showUnread && open && latest && !hasSeenTaskEntry(taskId, latest.id)), () => false);
  const author = latest?.author;
  const incoming = author?.kind === "agent" || author?.kind === "reply_door";
  const turn = open ? (incoming ? "you" : author?.kind === "user" ? "agent" : "unknown") : summary.state ?? "unknown";
  const label = [`${count} ${count === 1 ? "message" : "messages"}`];
  if (closed) label.push("Closed comment thread");
  if (unread) label.push("new discussion");
  if (author) {
    if (author.kind === "reply_door") label.push(replyDoorAuthorText(author.label));
    else label.push(author.kind === "user" ? "Last from you" : `Last from ${author.label || UNKNOWN_AUTHOR_NAME}`);
    if (turn === "you") label.push("waiting on you");
  }
  return (
    <span className="lens-comments-discussion-mark" role="img" aria-label={label.join(", ")}
      title={latest?.preview} data-turn={turn} data-unread={unread}>
      {closed ? <CircleCheck aria-hidden="true" /> : <MessageCircle aria-hidden="true" />}
      {count}
      {author && <CommentAuthorAvatar author={author} />}
    </span>
  );
}
