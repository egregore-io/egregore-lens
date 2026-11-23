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
  /** The project whose folder holds the file, when the backend knows one. */
  projectId: string | null;
  /** Re-read the threads now (after a local write). */
  refresh: () => void;
};

const NO_MARKS: readonly FileCommentMark[] = [];

export function useFileComments(
  port: CommentsPort | null,
  path: string | null,
  onFileChanged?: () => void,
): FileCommentsState {
  const [state, setState] = useState<{ path: string | null; marks: readonly FileCommentMark[]; projectId: string | null }>(
    { path: null, marks: NO_MARKS, projectId: null },
  );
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
    setState((current) => ({ path, marks, projectId: current.path === path ? current.projectId : null }));
  }, [path, port]);

  const observe = useCallback(async (seq: number) => {
    if (!port?.observeFile || !path) return;
    try {
      const result = await port.observeFile(path);
      if (seq !== generation.current) return;
      setState((current) => current.path === path && current.projectId === result.projectId
        ? current
        : { path, marks: current.path === path ? current.marks : NO_MARKS, projectId: result.projectId });
      if (result.changed) changed.current?.();
    } catch {
      // Observation is best effort: the comments keep their last placement.
    }
  }, [path, port]);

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
    refresh,
  };
}
