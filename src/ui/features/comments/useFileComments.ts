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
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  CommentEntryView,
  CommentThreadView,
  CommentsPort,
} from "@/ports/comments/CommentsPort";

export const FILE_OBSERVE_INTERVAL_MS = 3000;
const THREADS_PAGE = 50;
const THREADS_MAX = 200;

export type FileCommentMark = { thread: CommentThreadView; latest: CommentEntryView | null };

export type FileCommentsState = {
  path: string | null;
  marks: readonly FileCommentMark[];
  /** The project the file belongs to (its Nerve Center or linked folder), when the backend knows one. */
  projectId: string | null;
  /**
   * The backend has answered which project the file belongs to. Never after
   * a failed observation, an answer that does not say, or a port that cannot
   * observe: until an answer a null `projectId` means "not known", not
   * "outside every project", and nothing falls back to another project.
   */
  projectSettled: boolean;
  /** The file's threads have been read at least once (`marks` is not just "not yet"). */
  loaded: boolean;
  /** Re-read the threads now (after a local write). */
  refresh: () => void;
};

const NO_MARKS: readonly FileCommentMark[] = [];

type State = {
  path: string | null;
  marks: readonly FileCommentMark[];
  projectId: string | null;
  settled: boolean;
  /** The threads of `path` have been read at least once. */
  loaded: boolean;
};

export function useFileComments(
  port: CommentsPort | null,
  path: string | null,
  onFileChanged?: () => void,
): FileCommentsState {
  const [state, setState] = useState<State>({ path: null, marks: NO_MARKS, projectId: null, settled: false, loaded: false });
  const changed = useRef(onFileChanged);
  changed.current = onFileChanged;
  const generation = useRef(0);
  const hasMarks = useRef(false);

  const read = useCallback(async (seq: number) => {
    if (!port || !path) return;
    const marks: FileCommentMark[] = [];
    let olderThan: number | undefined;
    try {
      do {
        const page = await port.listThreads({ kind: "file", path }, { entryLimit: 1, threadLimit: THREADS_PAGE, olderThan });
        for (const { thread, entries } of page.threads) marks.push({ thread, latest: entries.at(-1) ?? null });
        olderThan = page.olderThreads ?? undefined;
      } while (olderThan !== undefined && marks.length < THREADS_MAX);
    } catch {
      // A failed read keeps the margin as it was; the next change reads again.
      return;
    }
    if (seq !== generation.current) return;
    hasMarks.current = marks.length > 0;
    setState((current) => current.path === path
      ? { ...current, marks, loaded: true }
      : { path, marks, projectId: null, settled: false, loaded: true });
  }, [path, port]);

  /**
   * The backend answered which project the file belongs to (`null`: none).
   * Only such an answer settles it: a failed observation, a port that cannot
   * observe, or an answer that does not say leaves the project as the last
   * answer gave it, and unsettled when there was none, so the reader never
   * falls back to another project on a guess.
   */
  const settle = useCallback((projectId: string | null) => {
    setState((current) => {
      const same = current.path === path;
      return same && current.settled && current.projectId === projectId
        ? current
        : { path, marks: same ? current.marks : NO_MARKS, projectId, settled: true, loaded: same && current.loaded };
    });
  }, [path]);

  const observe = useCallback(async (seq: number) => {
    if (!port || !path || !port.observeFile) return;
    try {
      const result = await port.observeFile(path);
      if (seq !== generation.current) return;
      if (result.projectId !== undefined) settle(result.projectId);
      if (result.changed) changed.current?.();
    } catch {
      // Observation is best effort: the comments keep their last placement,
      // and the project stays what the last answer said (unknown before one).
    }
  }, [path, port, settle]);

  useEffect(() => {
    const seq = ++generation.current;
    hasMarks.current = false;
    if (!port || !path) return;
    void read(seq).then(() => observe(seq));
    let unsubscribe: () => void = () => undefined;
    try {
      unsubscribe = port.subscribe((change) => {
        const mine = change.subjectKind === null || (change.subjectKind === "file" && change.subjectKey === path);
        if (!mine) return;
        void read(seq);
        if (change.change === "opened") void observe(seq);
      });
    } catch {
      // Without change events the margin still follows the interval below.
    }
    const timer = window.setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      if (hasMarks.current) void observe(seq);
    }, FILE_OBSERVE_INTERVAL_MS);
    return () => {
      generation.current += 1;
      window.clearInterval(timer);
      try {
        unsubscribe();
      } catch {
        // A port whose unsubscribe throws must not take the host down.
      }
    };
  }, [observe, path, port, read]);

  const refresh = useCallback(() => {
    void read(generation.current);
  }, [read]);

  return {
    path,
    marks: state.path === path ? state.marks : NO_MARKS,
    projectId: state.path === path ? state.projectId : null,
    projectSettled: state.path === path && state.settled,
    loaded: state.path === path && state.loaded,
    refresh,
  };
}
