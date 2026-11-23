/** C13 identity for a local C40 task discussion. Both aliases are persisted. */
export const TASK_DISCUSSION_RESOLVER_ID = "lens.comments.task-thread";

/**
 * A task tab's address: the task, and the comment thread it opened at when
 * it was opened from a discussion. A reference to the task alone (`T-24` in
 * a document) opens the task with no thread selected.
 */
export function taskDiscussionRefs(
  target: Readonly<Record<string, unknown>> | undefined,
): { taskRef: string; threadRef?: string } | null {
  const taskRef = target?.taskRef;
  const threadRef = target?.threadRef;
  if (typeof taskRef !== "string" || !/^T-[1-9]\d*$/.test(taskRef)) return null;
  if (threadRef === undefined || threadRef === null || threadRef === "") return { taskRef };
  if (typeof threadRef !== "string" || !/^TH-[1-9]\d*$/.test(threadRef)) return null;
  return { taskRef, threadRef };
}
