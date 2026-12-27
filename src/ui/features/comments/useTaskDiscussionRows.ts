import { useCallback, useEffect, useMemo, useState } from "react";
import { rereads } from "@/lib/rereads";
import type {
  CommentsPort,
  DecisionDiscussionSummary,
  ProjectTaskCommentThread,
  ProjectSurfaceThread,
} from "@/ports/comments/CommentsPort";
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
  /** Bumped by a Retry: a new owner, so everything is read again. */
  attempt = 0,
  /** What the ids name. */
  kind: "task" | "decision" = "task",
): DiscussionRows<Row> {
  // Reordering or renaming tasks leaves the read valid.
  const idsKey = useMemo(() => JSON.stringify([...new Set(tasks.map(({ id }) => id))].sort()), [tasks]);
  const owner = useMemo(
    () => ({ ids: JSON.parse(idsKey) as string[], scope, port, read, attempt }),
    [idsKey, scope, port, read, attempt],
  );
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
        if (!active || (subjectKind && subjectKind !== kind) || (subjectKey && !keys.has(subjectKey))) return;
        // Delivery receipts and recipient changes do not alter the last speaker or the count.
        if (change === "receipt" || change === "addressed" || change === "recipient_added" || change === "recipient_removed") return;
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
  }, [owner, kind]);

  if (!scope || !read || !port) return unavailable;
  if (!owner.ids.length) return empty;
  return page?.owner === owner ? page.result : loading;
}

/**
 * Project membership follows the current Action Board tasks, including tasks
 * moved between projects. `retry` reads everything again after a failure.
 */
export function useProjectCommentThreads(projectId: string | null, tasks: readonly { id: string }[]) {
  const port = useRuntimeCommentsPort();
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  const result = useTaskDiscussionRows<ProjectTaskCommentThread>(tasks, projectId, port, port?.listTaskCommentThreads, attempt);
  return { threads: result.unavailable ? null : result.rows, unavailable: result.unavailable, retry };
}

export type ProjectDecisionDiscussions = {
  /** Newest activity first; null while reading or after a failed read (never "none"). */
  rows: readonly DecisionDiscussionSummary[] | null;
  /** The read is bounded and more discussed decisions exist. */
  more: boolean;
  /** The last read failed: offer `retry`. */
  failed: boolean;
  retry: () => void;
};

const NO_DECISION_THREADS: readonly DecisionDiscussionSummary[] = [];

/**
 * A project's decisions that have a comment thread (the Threads tab): one
 * read per owner (port, project, attempt), reread on that project's decision
 * thread changes and external appends; a late answer for another owner, or
 * one superseded by a newer read, is dropped. A port without the read has no
 * decision threads to list.
 */
export function useProjectDecisionDiscussions(projectId: string | null): ProjectDecisionDiscussions {
  const port = useRuntimeCommentsPort();
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  const owner = useMemo(() => ({ port, projectId, attempt }), [port, projectId, attempt]);
  const [page, setPage] = useState<{
    owner: typeof owner;
    rows: readonly DecisionDiscussionSummary[] | null;
    more: boolean;
    failed: boolean;
  }>();
  useEffect(() => {
    const { port: current, projectId: id } = owner;
    if (!current?.listProjectDecisionSummaries || !id) return;
    let active = true;
    let latest = 0;
    const refresh = async () => {
      const sequence = ++latest;
      try {
        const read = await current.listProjectDecisionSummaries!(id);
        if (active && sequence === latest) setPage({ owner, rows: read.rows, more: read.more, failed: false });
      } catch {
        if (active && sequence === latest) setPage({ owner, rows: null, more: false, failed: true });
      }
    };
    const reading = rereads(refresh);
    let unsubscribe: (() => void) | undefined;
    try {
      unsubscribe = current.subscribe(({ subjectKind, change }) => {
        if (!active || (subjectKind && subjectKind !== "decision")) return;
        if (change === "receipt" || change === "addressed" || change === "recipient_added" || change === "recipient_removed") return;
        reading.again();
      });
    } catch {
      // A disconnected event stream can still have a readable snapshot.
    }
    reading.again();
    return () => {
      active = false;
      reading.end();
      try {
        unsubscribe?.();
      } catch {
        // A disconnected subscription must not interrupt navigation.
      }
    };
  }, [owner]);
  if (!projectId || !port?.listProjectDecisionSummaries) {
    return { rows: NO_DECISION_THREADS, more: false, failed: false, retry };
  }
  if (page?.owner !== owner) return { rows: null, more: false, failed: false, retry };
  return { rows: page.rows, more: page.more, failed: page.failed, retry };
}


const NO_SURFACES: readonly ProjectSurfaceThread[] = [];

/** A single project read, coalescing external appends while pagination is in flight. */
export function useProjectSurfaceThreads(projectId: string | null) {
  const port = useRuntimeCommentsPort();
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt(value => value + 1), []);
  const owner = useMemo(() => ({ port, projectId, attempt }), [port, projectId, attempt]);
  const [page, setPage] = useState<{ owner: typeof owner; rows: readonly ProjectSurfaceThread[] | null; failed: boolean }>();
  useEffect(() => {
    const { port: current, projectId: id } = owner;
    const read = current?.listProjectSurfaceThreads;
    if (!current || !id || !read) return;
    let live = true;
    let busy = false;
    let pending = false;
    const refresh = async () => {
      if (busy) { pending = true; return; }
      busy = true;
      do {
        pending = false;
        try {
          const rows = await read(id);
          if (live) setPage({ owner, rows, failed: false });
        } catch {
          if (live) setPage({ owner, rows: null, failed: true });
        }
      } while (live && pending);
      busy = false;
    };
    let unsubscribe: (() => void) | undefined;
    try {
      unsubscribe = current.subscribe(({ subjectKind, change }) => {
        if (!live || (subjectKind && !["file", "file_range", "file_mark", "element"].includes(subjectKind))) return;
        if (change && ["receipt", "addressed", "recipient_added", "recipient_removed"].includes(change)) return;
        void refresh();
      });
    } catch { /* A snapshot can still be readable. */ }
    void refresh();
    return () => {
      live = false;
      try { unsubscribe?.(); } catch { /* The event stream disconnected. */ }
    };
  }, [owner]);
  if (!projectId || !port?.listProjectSurfaceThreads) return { rows: NO_SURFACES, failed: false, retry };
  if (page?.owner !== owner) return { rows: null, failed: false, retry };
  return { rows: page.rows, failed: page.failed, retry };
}
