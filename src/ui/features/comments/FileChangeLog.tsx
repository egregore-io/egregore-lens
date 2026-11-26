// The change log of a commented file, in the reader's side pane: one entry
// per observed change (when, how many lines, the short diff) and the
// comments it moved. Only these diffs are kept; no earlier version is.
import "./file-comments.css";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { History, MoveVertical, PencilLine, TriangleAlert, X } from "lucide-react";
import { Button, IconButton } from "@/ui/design/primitives";
import type { CommentFileChangeView, CommentsPort } from "@/ports/comments/CommentsPort";
import { fullTime } from "./commentFormat";
import type { FileCommentMark } from "./useFileComments";
import { detachedListItem, lineLabel } from "./fileComments";

const PAGE = 20;

type LogState = {
  changes: readonly CommentFileChangeView[];
  older: number | null;
  loading: boolean;
  error: string | null;
};

export type FileChangeLogProps = {
  path: string;
  port: CommentsPort | null;
  /** Scroll to and mark this entry (`FC-<n>`). */
  focusAlias?: string;
  marks?: readonly FileCommentMark[];
  contentHash?: string | null;
  onClose: () => void;
  /** Open a moved comment's thread. */
  onOpenThread: (threadAlias: string) => void;
};

function relativeTime(at: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 60) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function diffTone(line: string): "added" | "removed" | "hunk" | "context" {
  if (line.startsWith("@@")) return "hunk";
  if (line.startsWith("+")) return "added";
  if (line.startsWith("-")) return "removed";
  return "context";
}

export function FileChangeLog({ path, port, focusAlias, marks, contentHash, onClose, onOpenThread }: FileChangeLogProps) {
  const [state, setState] = useState<LogState>({ changes: [], older: null, loading: true, error: null });
  const generation = useRef(0);

  const load = useCallback(async () => {
    if (!port?.listFileChanges) {
      setState({ changes: [], older: null, loading: false, error: "Changes are not available in this window." });
      return;
    }
    const seq = ++generation.current;
    try {
      const page = await port.listFileChanges(path, { limit: PAGE });
      if (seq === generation.current) {
        setState({ changes: page.changes, older: page.olderChanges, loading: false, error: null });
      }
    } catch (error) {
      if (seq === generation.current) {
        setState((current) => ({ ...current, loading: false, error: error instanceof Error ? error.message : String(error) }));
      }
    }
  }, [path, port]);

  const loadOlder = async () => {
    if (!port?.listFileChanges || state.older === null) return;
    const seq = generation.current;
    const page = await port.listFileChanges(path, { limit: PAGE, olderThan: state.older }).catch(() => null);
    if (!page || seq !== generation.current) return;
    setState((current) => ({ ...current, changes: [...current.changes, ...page.changes], older: page.olderChanges }));
  };

  useEffect(() => {
    void load();
    if (!port) return;
    let unsubscribe: () => void = () => undefined;
    try {
      unsubscribe = port.subscribe((change) => {
        if (change.change === "file_changed" && change.subjectKey === path) void load();
      });
    } catch {
      // Without change events the log shows what it read when it opened.
    }
    return () => {
      generation.current += 1;
      try {
        unsubscribe();
      } catch {
        // Never let a port's cleanup take the host down.
      }
    };
  }, [load, path, port]);

  const focused = useRef<HTMLLIElement | null>(null);
  useLayoutEffect(() => {
    focused.current?.scrollIntoView?.({ block: "nearest" });
  }, [focusAlias, state.changes]);

  const linked = new Set(state.changes.flatMap(change => change.moved.map(move => move.threadId)));
  const detached = marks?.filter(({ thread }) =>
    thread.location?.path === path && detachedListItem(thread.location, contentHash) && !linked.has(thread.id)
  ) ?? [];
  const now = Date.now();
  return (
    <aside className="lens-file-comment-panel" aria-label="File changes">
      <header className="lens-file-comment-panel-head">
        <History aria-hidden="true" className="lens-file-comment-panel-icon" />
        <span className="lens-file-comment-panel-lines">Changes</span>
        <span className="lens-file-comment-panel-kind" title="Changes recorded while this file has comments">
          {state.changes.length}
          {state.older !== null ? "+" : ""}
        </span>
        <IconButton
          aria-label="Close changes"
          title="Close changes"
          className="lens-file-comment-panel-close"
          variant="ghost"
          onClick={onClose}
        >
          <X aria-hidden="true" />
        </IconButton>
      </header>
      {state.error ? <p className="lens-file-change-empty" role="status">{state.error}</p> : null}
      {!state.loading && !state.error && state.changes.length === 0 ? (
        <p className="lens-file-change-empty" title="A change is recorded when this file changes on disk while it has comments.">
          No changes yet.
        </p>
      ) : null}
      {!state.loading && detached.length > 0 && (
        <section className="lens-file-change" aria-label="Discussions on earlier file revisions">
          <span className="lens-file-change-head">Discussions on earlier revisions</span>
          <div className="lens-file-change-moved">
            {detached.map(({ thread }) => {
              const location = thread.location!;
              const lines = lineLabel(location.placedStartLine, location.placedEndLine);
              return (
                <button key={thread.id} type="button" className="lens-file-comment-chip" data-state="drifted"
                  aria-label={`Open ${thread.alias}, originally ${lines}`} onClick={() => onOpenThread(thread.alias)}>
                  <TriangleAlert aria-hidden="true" />{thread.alias} · {lines}
                </button>
              );
            })}
          </div>
        </section>
      )}
      <ol className="lens-file-changes" aria-label="Changes to this file">
        {state.changes.map((change) => {
          const isFocused = change.alias === focusAlias;
          const lines = change.diff ? change.diff.split("\n") : [];
          return (
            <li
              key={change.id}
              ref={isFocused ? focused : undefined}
              className="lens-file-change"
              data-focused={isFocused ? "true" : undefined}
              aria-label={`${change.alias}: ${change.added} lines added, ${change.removed} removed`}
            >
              <div className="lens-file-change-head">
                <span className="lens-file-comment-chip" data-static="true">{change.alias}</span>
                <time dateTime={new Date(change.changedAt).toISOString()} title={fullTime(change.changedAt)}>
                  {relativeTime(change.changedAt, now)}
                </time>
                <span className="lens-file-change-count" data-tone="added">+{change.added}</span>
                <span className="lens-file-change-count" data-tone="removed">−{change.removed}</span>
                {change.author ? <span className="lens-file-change-author">{change.author}</span> : null}
              </div>
              {change.moved.length ? (
                <div className="lens-file-change-moved">
                  {change.moved.map((moved) => {
                    const Icon = moved.state === "placed"
                      ? MoveVertical
                      : moved.state === "edited" ? PencilLine : TriangleAlert;
                    const original = moved.state === "drifted" ? marks?.find(mark => mark.thread.id === moved.threadId)?.thread.location : null;
                    const where = original?.block === "list_item"
                      ? `from ${lineLabel(original.placedStartLine, original.placedEndLine)}`
                      : `${lineLabel(moved.fromLines[0], moved.fromLines[1])} → ${lineLabel(moved.toLines[0], moved.toLines[1])}`;
                    return (
                      <button
                        key={moved.threadId}
                        type="button"
                        className="lens-file-comment-chip"
                        data-state={moved.state}
                        title={`${moved.threadAlias} ${moved.state === "placed" ? "moved" : moved.state}: ${where}`}
                        aria-label={`Open ${moved.threadAlias}, ${moved.state === "placed" ? "moved" : moved.state} ${where}`}
                        onClick={() => onOpenThread(moved.threadAlias)}
                      >
                        <Icon aria-hidden="true" />
                        {moved.threadAlias}
                      </button>
                    );
                  })}
                </div>
              ) : null}
              {lines.length ? (
                <pre className="lens-file-change-diff">
                  {lines.map((line, index) => (
                    <span key={index} data-tone={diffTone(line)}>
                      {line || " "}
                      {"\n"}
                    </span>
                  ))}
                </pre>
              ) : null}
            </li>
          );
        })}
      </ol>
      {state.older !== null ? (
        <Button variant="ghost" size="xs" onClick={() => void loadOlder()}>
          Older changes
        </Button>
      ) : null}
    </aside>
  );
}
