import { useEffect, useMemo, useState } from "react";
import type { CommentsPort, ProjectTaskCommentThread } from "@/ports/comments/CommentsPort";
import { useRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";

type DiscussionRows<Row> = { rows: readonly Row[] | null; unavailable: boolean };
const loading = { rows: null, unavailable: false };
const unavailable = { rows: null, unavailable: true };
const empty = { rows: [], unavailable: false } as const;

/** One subscription per view. A subject-specific event rereads only that task. */
export function useTaskDiscussionRows<Row extends { taskId: string }>(
  tasks: readonly { id: string }[],
  scope: string | null,
  port: CommentsPort | null,
  read: ((ids: readonly string[]) => Promise<Row[]>) | undefined,
): DiscussionRows<Row> {
  // Reordering or renaming tasks leaves the read valid.
  const idsKey = useMemo(() => JSON.stringify([...new Set(tasks.map(({ id }) => id))].sort()), [tasks]);
  const owner = useMemo(() => ({ ids: JSON.parse(idsKey) as string[], scope, port, read }), [idsKey, scope, port, read]);
  const [page, setPage] = useState<{ owner: typeof owner; result: DiscussionRows<Row> }>();

  useEffect(() => {
    const { ids, scope, port, read } = owner;
    if (!scope || !ids.length || !port || !read) return;
    const keys = new Set(ids);
    const pending = new Set<string>();
    const failed = new Set<string>();
    let rows: Row[] = [];
    let active = true;
    let busy = false;

    const refresh = async (changed: readonly string[]) => {
      for (const id of changed) pending.add(id);
      for (const id of failed) pending.add(id);
      if (busy) return;
      busy = true;
      while (active && pending.size) {
        const batch = new Set(pending);
        pending.clear();
        let updated: Row[] = [];
        try {
          updated = await read([...batch]);
          for (const id of batch) failed.delete(id);
        } catch {
          for (const id of batch) failed.add(id);
        }
        if (!active) break;
        rows = rows.filter(({ taskId }) => !batch.has(taskId)).concat(updated);
        setPage({ owner, result: { rows, unavailable: failed.size > 0 } });
      }
      busy = false;
    };

    let unsubscribe: (() => void) | undefined;
    try {
      unsubscribe = port.subscribe(({ subjectKind, subjectKey, change }) => {
        if (!active || (subjectKind && subjectKind !== "task") || (subjectKey && !keys.has(subjectKey))) return;
        // Delivery receipts and recipient changes do not alter the last speaker or the count.
        if (change === "receipt" || change === "admitted" || change === "recipient_added" || change === "recipient_removed") return;
        void refresh(subjectKey ? [subjectKey] : ids);
      });
    } catch {
      // A disconnected event stream can still have a readable snapshot.
    }
    void refresh(ids);
    return () => {
      active = false;
      try {
        unsubscribe?.();
      } catch {
        // A disconnected subscription must not interrupt navigation.
      }
    };
  }, [owner]);

  if (!scope || !read || !port) return unavailable;
  if (!owner.ids.length) return empty;
  return page?.owner === owner ? page.result : loading;
}

/** Project membership follows the current Action Board tasks, including tasks moved between projects. */
export function useProjectCommentThreads(projectId: string | null, tasks: readonly { id: string }[]) {
  const port = useRuntimeCommentsPort();
  const result = useTaskDiscussionRows<ProjectTaskCommentThread>(tasks, projectId, port, port?.listTaskCommentThreads);
  return { threads: result.unavailable ? null : result.rows, unavailable: result.unavailable };
}
