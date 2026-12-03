// One file's comment threads for the file reader's margin, and the watch
// that keeps them on their text (C40 port only).
//
// - Reads every thread of the file (newest first, bounded) with its newest
//   comment, again on each committed change for this file.
// - Observes the file through the port: once when it opens, after a thread
//   is opened on it, and every few seconds while the window is visible and
//   the file has comments. An observed change has already relocated the
//   comments; `onFileChanged` lets the host reload the text it shows.
// Nothing here reads a file itself or sends anything.
//
// Everything shown belongs to one VISIT: this port showing this file, from
// the render that first sees the pair until the port or the file changes
// (coming back to the same file is a new visit). A retired visit's marks and
// project are hidden in that same render, its late answers are dropped, and
// within a visit only the latest read and the latest observation count.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  CommentEntryView,
  CommentLastSentView,
  CommentThreadView,
  CommentsPort,
} from "@/ports/comments/CommentsPort";

export const FILE_OBSERVE_INTERVAL_MS = 3_000;
const THREADS_PAGE = 50;
const THREADS_MAX = 200;

export type FileCommentMark = { thread: CommentThreadView; latest: CommentEntryView | null };

export type FileCommentsState = {
  path: string | null;
  marks: readonly FileCommentMark[];
  /** The project the file belongs to (its Nerve Center or linked folder), when the backend knows one. */
  projectId: string | null;
  /**
   * The backend has answered, in this visit, which project the file belongs
   * to. Never after a failed observation, an answer that does not say, or a
   * port that cannot observe, and never from an earlier visit (another port,
   * or the same file opened again): until an answer a null `projectId` means
   * "not known", not "outside every project", and nothing falls back to
   * another project.
   */
  projectSettled: boolean;
  /** The file's threads have been read at least once in this visit (`marks` is not just "not yet"). */
  loaded: boolean;
  /** The agent of the newest accepted comment send, when reported by `listThreads`. */
  lastSent: CommentLastSentView | null;
  /** Re-read the threads now (after a local write). */
  refresh: () => void;
};

const NO_MARKS: readonly FileCommentMark[] = [];

/** One port showing one file; compared by identity. */
type Visit = { readonly port: CommentsPort | null; readonly path: string | null };

type State = {
  visit: Visit | null;
  marks: readonly FileCommentMark[];
  projectId: string | null;
  settled: boolean;
  /** The threads have been read at least once in `visit`. */
  loaded: boolean;
  lastSent: CommentLastSentView | null;
};

const EMPTY: State = { visit: null, marks: NO_MARKS, projectId: null, settled: false, loaded: false, lastSent: null };

export function useFileComments(
  port: CommentsPort | null,
  path: string | null,
  onFileChanged?: () => void,
): FileCommentsState {
  // A new object whenever the port or the file changes, in the render that
  // sees the change: what an older visit published is not this one's.
  const visit = useMemo<Visit>(() => ({ port, path }), [port, path]);
  const [state, setState] = useState<State>(EMPTY);
  const changed = useRef(onFileChanged);
  changed.current = onFileChanged;
  const live = useRef<Visit | null>(null);
  const hasMarks = useRef(false);
  // Within one visit, the latest read and the latest observation only.
  const reads = useRef(0);
  const observations = useRef(0);

  /** Apply to this visit's state, starting it fresh when the state is another visit's. */
  const publish = useCallback((owner: Visit, update: (current: State) => State) => {
    if (live.current !== owner) return;
    setState((current) => update(current.visit === owner ? current : { ...EMPTY, visit: owner }));
  }, []);

  const read = useCallback(async (owner: Visit) => {
    const { port: reader, path: shown } = owner;
    // A retired visit touches no counter and calls no port.
    if (live.current !== owner || !reader || !shown) return;
    const mine = ++reads.current;
    const marks: FileCommentMark[] = [];
    let olderThan: number | undefined;
    let lastSent: CommentLastSentView | null = null;
    try {
      do {
        // Each next page only while this visit and this read are still the latest.
        if (live.current !== owner || mine !== reads.current) return;
        const page = await reader.listThreads({ kind: "file", path: shown }, { entryLimit: 1, threadLimit: THREADS_PAGE, olderThan });
        if (olderThan === undefined) lastSent = page.lastSent ?? null;
        for (const { thread, entries } of page.threads) marks.push({ thread, latest: entries.at(-1) ?? null });
        olderThan = page.olderThreads ?? undefined;
      } while (olderThan !== undefined && marks.length < THREADS_MAX);
    } catch {
      // A failed read keeps the margin as it was; the next change reads again.
      return;
    }
    if (live.current !== owner || mine !== reads.current) return;
    hasMarks.current = marks.length > 0;
    publish(owner, (current) => ({ ...current, marks, loaded: true, lastSent }));
  }, [publish]);

  /**
   * The backend answered which project the file belongs to (`null`: none).
   * Only such an answer, for this visit and the latest observation, settles
   * it: a failed observation, a port that cannot observe, or an answer that
   * does not say leaves the project as this visit's last answer gave it, and
   * unsettled when there was none, so the reader never falls back to another
   * project on a guess.
   */
  const observe = useCallback(async (owner: Visit) => {
    const { port: observer, path: shown } = owner;
    // A retired visit (its list answering after the switch) neither counts
    // an observation, which would invalidate the live visit's, nor calls a port.
    if (live.current !== owner || !observer || !shown || !observer.observeFile) return;
    const mine = ++observations.current;
    try {
      const result = await observer.observeFile(shown);
      if (live.current !== owner || mine !== observations.current) return;
      const projectId = result.projectId;
      if (projectId !== undefined) {
        publish(owner, (current) => current.settled && current.projectId === projectId
          ? current
          : { ...current, projectId, settled: true });
      }
      if (result.changed) changed.current?.();
    } catch {
      // Observation is best effort: the comments keep their last placement,
      // and the project stays what this visit's last answer said.
    }
  }, [publish]);

  useEffect(() => {
    live.current = visit;
    hasMarks.current = false;
    if (!visit.port || !visit.path) {
      return () => {
        if (live.current === visit) live.current = null;
      };
    }
    const { port: watched, path: shown } = visit;
    void read(visit).then(() => observe(visit));
    let unsubscribe: () => void = () => undefined;
    try {
      unsubscribe = watched.subscribe((change) => {
        const mine = change.subjectKind === null || (change.subjectKind === "file" && change.subjectKey === shown);
        if (!mine) return;
        void read(visit);
        if (change.change === "opened") void observe(visit);
      });
    } catch {
      // Without change events the margin still follows the interval below.
    }
    const timer = window.setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      if (hasMarks.current) void observe(visit);
    }, FILE_OBSERVE_INTERVAL_MS);
    return () => {
      if (live.current === visit) live.current = null;
      window.clearInterval(timer);
      try {
        unsubscribe();
      } catch {
        // A port whose unsubscribe throws must not take the host down.
      }
    };
  }, [observe, read, visit]);

  const refresh = useCallback(() => {
    void read(visit);
  }, [read, visit]);

  // Only this visit's state is ever shown.
  const own = state.visit === visit ? state : EMPTY;
  return {
    path,
    marks: own.marks,
    projectId: own.projectId,
    projectSettled: own.settled,
    loaded: own.loaded,
    lastSent: own.lastSent,
    refresh,
  };
}
