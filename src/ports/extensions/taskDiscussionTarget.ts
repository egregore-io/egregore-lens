/** C13 identity for a local C40 task discussion. Both aliases are persisted. */
export const TASK_DISCUSSION_RESOLVER_ID = "lens.comments.task-thread";

export function taskDiscussionRefs(target: Readonly<Record<string, unknown>> | undefined) {
  const taskRef = target?.taskRef;
  const threadRef = target?.threadRef;
  if (typeof taskRef !== "string" || !/^T-[1-9]\d*$/.test(taskRef) ||
      typeof threadRef !== "string" || !/^TH-[1-9]\d*$/.test(threadRef)) return null;
  return { taskRef, threadRef };
}
