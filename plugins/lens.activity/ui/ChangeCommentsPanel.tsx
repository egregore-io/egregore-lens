import { useMemo } from "react";
import { ArrowLeft, PanelBottom, PanelRight, X } from "lucide-react";
import type { CommentDelivery } from "@/ports/comments/CommentDeliveryPort";
import type {
  CommentFilePlacement,
  CommentSubjectInput,
  CommentThreadView,
  CommentsPort,
} from "@/ports/comments/CommentsPort";
import { CommentThreads } from "@/ui/features/comments/CommentThreads";
import type { ChangeFileThread, PlacedCodeThread } from "./changeCodeAnchors";
import type { ChangeSubject } from "./changeSubject";

export type ChangeCommentFocus =
  | {
      kind: "new";
      relPath: string;
      absPath: string;
      placement: CommentFilePlacement;
      refusal?: string | null;
      token: object;
    }
  | {
      kind: "thread";
      relPath: string;
      absPath: string;
      threadAlias: string;
      placementNote: string | null;
      line: number;
      endLine: number;
      quote: string;
      token: object;
    };

function fileNameOf(relPath: string): string {
  const parts = relPath.split("/");
  return parts[parts.length - 1] || relPath;
}

function lineSpanText(start: number, end: number): string {
  return end > start ? `lines ${start} to ${end}` : `line ${start}`;
}

const NO_WHOLE_THREADS: readonly ChangeFileThread[] = [];

export function ChangeCommentsPanel({
  projectId,
  commentsPort,
  delivery,
  whole = null,
  wholeThreads = NO_WHOLE_THREADS,
  changeThreads,
  otherThreads,
  focus,
  error,
  onSelectThread,
  onClearFocus,
  onClose,
  onThreadStarted,
  dock,
}: {
  projectId: string;
  commentsPort: CommentsPort | null;
  delivery: CommentDelivery | null;
  /** The change itself, where it can be commented on as a whole. */
  whole?: ChangeSubject | null;
  wholeThreads?: readonly ChangeFileThread[];
  changeThreads: readonly PlacedCodeThread[];
  otherThreads: readonly PlacedCodeThread[];
  focus: ChangeCommentFocus | null;
  error: string | null;
  onSelectThread: (item: PlacedCodeThread) => void;
  onClearFocus: () => void;
  onClose: () => void;
  onThreadStarted: (relPath: string, threadAlias: string) => void;
  /** Where the comments stand beside the diff, when the person may choose. */
  dock?: Readonly<{ at: "right" | "below"; onMove: () => void }>;
}) {
  const allThreads = useMemo(
    () => [...changeThreads, ...otherThreads],
    [changeThreads, otherThreads],
  );
  const openCount = useMemo(
    () => [...wholeThreads, ...changeThreads].filter((item) => item.thread.state === "open").length,
    [wholeThreads, changeThreads],
  );

  const subject = useMemo<CommentSubjectInput | null>(() => {
    if (!focus) return null;
    if (focus.kind === "new") {
      return {
        kind: "file",
        path: focus.absPath,
        projectId,
        placement: focus.placement,
      };
    }
    return {
      kind: "file",
      path: focus.absPath,
      projectId,
    };
  }, [focus, projectId]);

  const threadFilter = useMemo(() => {
    if (!focus) return undefined;
    if (focus.kind === "thread") {
      const targetAlias = focus.threadAlias;
      return (thread: CommentThreadView) => thread.alias === targetAlias;
    }
    const { startLine, endLine } = focus.placement;
    return (thread: CommentThreadView) => {
      const loc = thread.location;
      if (!loc) return false;
      const tStart = loc.startLine;
      const tEnd = Math.max(loc.startLine, loc.endLine);
      return tStart <= endLine && tEnd >= startLine;
    };
  }, [focus]);

  const composeRequest = useMemo(
    () => (focus?.kind === "new" ? { create: true } : null),
    [focus],
  );

  const focusedThreadItem = useMemo(() => {
    if (focus?.kind !== "thread") return null;
    return allThreads.find((item) => item.thread.alias === focus.threadAlias) ?? null;
  }, [focus, allThreads]);

  const total = allThreads.length + wholeThreads.length;
  const emptyWords = otherThreads.length > 0
    ? "No comments on this change yet. Press + beside a code line to comment there."
    : "No comments yet. Press + beside a code line to comment there.";

  return (
    <aside className="chg-panel" aria-label="Comments">
      <header className="chg-panel-head">
        <h2>
          Comments
          {openCount > 0 ? <small className="chg-panel-count">{openCount}</small> : null}
        </h2>
        {dock ? (
          <button
            type="button"
            className="chg-panel-close chg-panel-dock"
            aria-label={dock.at === "right" ? "Comments below the diff" : "Comments beside the diff"}
            title={dock.at === "right" ? "Below the diff" : "Beside the diff"}
            onClick={dock.onMove}
          >
            {dock.at === "right" ? <PanelBottom aria-hidden="true" /> : <PanelRight aria-hidden="true" />}
          </button>
        ) : null}
        <button
          type="button"
          className="chg-panel-close"
          aria-label="Close comments"
          title="Close comments"
          onClick={onClose}
        >
          <X aria-hidden="true" />
        </button>
      </header>

      {error ? (
        <p className="chg-panel-err" role="alert">
          {error}
        </p>
      ) : null}

      {focus && subject ? (
        <div className="chg-panel-body">
          {whole || total > 0 ? (
            <button type="button" className="chg-panel-back" onClick={onClearFocus}>
              <ArrowLeft aria-hidden="true" />
              <span>All comments{total > 0 ? ` (${total})` : ""}</span>
            </button>
          ) : null}

          <div className="chg-panel-place">
            <div className="chg-panel-where">
              <b>{fileNameOf(focus.relPath)}</b>
              <span>
                {focus.kind === "new"
                  ? lineSpanText(focus.placement.startLine, focus.placement.endLine)
                  : lineSpanText(
                      focusedThreadItem?.line ?? focus.line,
                      focusedThreadItem?.endLine ?? focus.endLine,
                    )}
              </span>
            </div>
            {(focus.kind === "thread" ? focusedThreadItem?.note ?? focus.placementNote : null) ? (
              <p className="chg-panel-drift">
                {focusedThreadItem?.note ?? (focus.kind === "thread" ? focus.placementNote : null)}
              </p>
            ) : null}
            {(focus.kind === "new" ? focus.placement.anchor : focusedThreadItem?.quote || focus.quote) ? (
              <blockquote className="chg-panel-quote">
                {focus.kind === "new"
                  ? focus.placement.anchor
                  : focusedThreadItem?.quote || focus.quote}
              </blockquote>
            ) : null}
          </div>

          <div className="chg-panel-threads">
            <CommentThreads
              subject={subject}
              port={commentsPort}
              delivery={delivery}
              presentation="cards"
              label={`Comments on ${fileNameOf(focus.relPath)}`}
              scope={
                focus.kind === "new"
                  ? `${focus.relPath}:${focus.placement.startLine}-${focus.placement.endLine}`
                  : `${focus.relPath}:${focus.threadAlias}`
              }
              threadFilter={threadFilter}
              initialThreadRef={focus.kind === "thread" ? focus.threadAlias : undefined}
              composeRequest={composeRequest}
              begun={focus.kind === "new" ? focus.token : undefined}
              newThreadBlocked={focus.kind === "new" ? (focus.refusal ?? null) : null}
              onStarted={(threadAlias) => onThreadStarted(focus.relPath, threadAlias)}
            />
          </div>
        </div>
      ) : (
        <div className="chg-panel-list">
          {whole ? (
            <div className="chg-panel-whole">
              <CommentThreads
                subject={whole}
                port={commentsPort}
                delivery={delivery}
                presentation="cards"
                label="Comments on the whole change"
                newCommentLabel="Comment on this change"
                emptyText={changeThreads.length > 0 ? null : emptyWords}
              />
            </div>
          ) : null}
          {whole && changeThreads.length === 0 && otherThreads.length === 0 ? null
            : changeThreads.length === 0 && otherThreads.length === 0 ? (
            <p className="chg-panel-empty">
              No comments yet. Press + beside a code line to start one.
            </p>
          ) : (
            <>
              {whole && changeThreads.length === 0 ? null : <section className="chg-panel-group">
                {whole ? (
                  <h3 className="chg-panel-group-head">On the code</h3>
                ) : otherThreads.length > 0 ? (
                  <h3 className="chg-panel-group-head">Comments on this change</h3>
                ) : null}
                {changeThreads.length === 0 ? (
                  <p className="chg-panel-empty">
                    No comments on this change yet. Press + beside a code line to start one.
                  </p>
                ) : (
                  <ul className="chg-panel-cards" aria-label="Comments on this change">
                    {changeThreads.map((item) => {
                      const speaker = item.latest
                        ? item.latest.author.kind === "user"
                          ? "You"
                          : item.latest.author.label || "Agent"
                        : null;
                      return (
                        <li key={item.thread.id} className="chg-panel-card">
                          <button
                            type="button"
                            className="chg-panel-card-btn"
                            data-resolved={item.thread.state !== "open" ? "" : undefined}
                            onClick={() => onSelectThread(item)}
                          >
                            <span className="chg-panel-card-loc">
                              <b>{fileNameOf(item.relPath)}</b>
                              <small>{lineSpanText(item.line, item.endLine)}</small>
                            </span>
                            {item.quote ? (
                              <blockquote className="chg-panel-quote">{item.quote}</blockquote>
                            ) : null}
                            <span className="chg-panel-card-say">
                              {speaker ? <b>{speaker}</b> : null}{" "}
                              {item.latest?.body.trim() || item.thread.alias}
                            </span>
                            <span className="chg-panel-card-notes">
                              {item.thread.entryCount > 1 ? (
                                <small>{item.thread.entryCount} comments</small>
                              ) : null}
                              {item.note ? <small className="is-drift">{item.note}</small> : null}
                              {item.thread.state !== "open" ? <small>Resolved</small> : null}
                            </span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>}

              {otherThreads.length > 0 ? (
                <section className="chg-panel-group chg-panel-other">
                  <h3 className="chg-panel-group-head">Other comments in these files</h3>
                  <ul className="chg-panel-cards" aria-label="Other comments in these files">
                    {otherThreads.map((item) => {
                      const speaker = item.latest
                        ? item.latest.author.kind === "user"
                          ? "You"
                          : item.latest.author.label || "Agent"
                        : null;
                      const rev = item.thread.location?.revision;
                      const revNote = rev
                        ? rev.branch
                          ? `On ${rev.branch} @ ${rev.commit.slice(0, 9)}`
                          : `On ${rev.commit.slice(0, 9)}`
                        : null;
                      return (
                        <li key={item.thread.id} className="chg-panel-card">
                          <button
                            type="button"
                            className="chg-panel-card-btn"
                            data-resolved={item.thread.state !== "open" ? "" : undefined}
                            onClick={() => onSelectThread(item)}
                          >
                            <span className="chg-panel-card-loc">
                              <b>{fileNameOf(item.relPath)}</b>
                              <small>{lineSpanText(item.line, item.endLine)}</small>
                            </span>
                            {item.quote ? (
                              <blockquote className="chg-panel-quote">{item.quote}</blockquote>
                            ) : null}
                            <span className="chg-panel-card-say">
                              {speaker ? <b>{speaker}</b> : null}{" "}
                              {item.latest?.body.trim() || item.thread.alias}
                            </span>
                            <span className="chg-panel-card-notes">
                              {revNote ? <small>{revNote}</small> : null}
                              {item.thread.entryCount > 1 ? (
                                <small>{item.thread.entryCount} comments</small>
                              ) : null}
                              {item.thread.state !== "open" ? <small>Resolved</small> : null}
                            </span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </section>
              ) : null}
            </>
          )}
        </div>
      )}
    </aside>
  );
}
