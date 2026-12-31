// A file's comments as one column of cards, in the order of the file: what was
// said, on which words, and what is not sent yet. The picked one opens in its
// place, with its whole conversation and the field to answer in.
import { MovingList } from "@/ui/design/motion/MovingList";
import "./file-comments-column.css";
import { useEffect, useRef, type ReactNode } from "react";
import { TriangleAlert, X } from "lucide-react";
import type { CommentThreadView } from "@/ports/comments/CommentsPort";
import { ResolvedFold, ResolvedLine, useResolvedFold, type ResolvedFoldState } from "./ResolvedFold";
import type { FileCommentFocus } from "./fileComments";
import type { UnfinishedComment } from "./unfinishedComments";
import type { NotSentComment } from "./sendFileComments";
import type { FileCommentMark } from "./useFileComments";
import type { WaitingFile } from "./useWaitingElsewhere";

const atLine = ({ location }: CommentThreadView) => location?.placedStartLine ?? location?.startLine ?? Number.MAX_SAFE_INTEGER;
const plural = (count: number) => `${count} comment${count === 1 ? "" : "s"}`;

const writer = (latest: FileCommentMark["latest"]) => latest ? latest.author.kind === "user" ? "You" : latest.author.label || "Unknown" : undefined;
const place = ({ location }: CommentThreadView) => {
  if (!location) return null;
  return location.block === "file" ? "Whole file" : location.quote || location.anchor || null;
};

function Card({ quote, by, body, notes, onOpen }: {
  quote: string;
  by?: string;
  body: string;
  notes: readonly string[];
  onOpen: () => void;
}) {
  return (
    <button type="button" className="file-comment-card-main" onClick={onOpen}>
      {quote ? <q>{quote}</q> : null}
      <span className="file-comment-card-body">{by ? <b>{by}</b> : null} {body}</span>
      {notes.length ? <span className="file-comment-card-notes">{notes.map((note) => <small key={note}>{note}</small>)}</span> : null}
    </button>
  );
}

export function FileCommentsColumn({ marks, waiting, notSent, unfinished, isShown, earlier = null, resolvedFold, onClose, onSelect, onUnpick, onUnfinished, children }: {
  marks: readonly FileCommentMark[];
  /** Threads with a comment that is saved and not sent. */
  waiting: ReadonlySet<string>;
  /** Per thread, its comment that was meant for somebody and has not arrived. */
  notSent?: ReadonlyMap<string, NotSentComment>;
  unfinished: readonly UnfinishedComment[];
  /** The threads `children` shows, in place of their cards. */
  isShown?: (thread: CommentThreadView) => boolean;
  /** Where the comments from before are, if they are not here. */
  earlier?: ReactNode;
  /** What is opened among the resolved ones, for as long as the file is open. */
  resolvedFold?: ResolvedFoldState;
  onClose: () => void;
  onSelect: (alias: string) => void;
  /** The picked one is shut again; the column stays. */
  onUnpick?: () => void;
  onUnfinished?: (focus: FileCommentFocus) => void;
  /** The picked comment, or a new one. */
  children?: ReactNode;
}) {
  const ownFold = useResolvedFold();
  const fold = resolvedFold ?? ownFold;
  const ordered = [...marks].sort((a, b) => atLine(a.thread) - atLine(b.thread));
  const isPicked = ({ thread }: FileCommentMark) => Boolean(children && isShown?.(thread));
  // Several can stand at one place: an open one is where the picked card goes.
  const pickedMark = ordered.find((mark) => isPicked(mark) && mark.thread.state === "open") ?? ordered.find(isPicked);
  const shownAt = pickedMark ? ordered.indexOf(pickedMark) : -1;
  const resolved = ordered.filter((mark) => mark.thread.state !== "open" && (mark === pickedMark || !isPicked(mark)));
  const pickedResolved = pickedMark && pickedMark.thread.state !== "open" ? pickedMark.thread.id : null;
  const { show } = fold;
  useEffect(() => {
    if (pickedResolved) show();
  }, [pickedResolved, show]);
  const card = useRef<HTMLLIElement>(null);
  const cards = useRef<HTMLDivElement>(null);
  const picking = Boolean(children);
  useEffect(() => {
    if (picking) card.current?.scrollIntoView?.({ block: "nearest" });
  }, [picking, shownAt]);
  const shown = children ? <li ref={card} key="shown" className="file-comment-card" data-picked="">{children}</li> : null;
  const listed = ordered.flatMap(({ thread, latest }, at) => {
    if (thread.state !== "open") return [];
    if (at === shownAt) return [shown];
    if (children && isShown?.(thread)) return [];
    const { location } = thread;
    const missed = notSent?.get(thread.id);
    return [
      <li key={thread.id} data-thread-id={thread.id} className="file-comment-card">
        <Card
          quote={location?.quote || location?.anchor || ""}
          by={writer(latest)}
          body={latest?.body.trim() || thread.alias}
          notes={[
            ...(thread.entryCount > 1 ? [plural(thread.entryCount)] : []),
            ...(location?.revision
              ? [
                  location.revision.branch
                    ? `Written on ${location.revision.branch} @ ${location.revision.commit.slice(0, 9)}`
                    : `Written on commit ${location.revision.commit.slice(0, 9)}`,
                ]
              : location?.state === "drifted"
                ? ["Its text changed or is gone"]
                : location?.state === "edited"
                  ? ["Its text was edited"]
                  : []),
            ...(waiting.has(thread.id) && !missed ? ["Not sent yet"] : []),
          ]}
          onOpen={() => onSelect(thread.alias)}
        />
        {missed ? (
          <p className="file-comment-card-missed" role="status">
            <TriangleAlert aria-hidden="true" />
            <span>{missed.to.length ? `Not sent to ${missed.to.join(", ")}` : `Not sent: ${missed.why}`}</span>
            {missed.to.length ? (
              <button type="button" disabled={!missed.send} aria-label={`Send to ${missed.to.join(", ")}`} onClick={() => missed.send?.()}>
                {missed.send ? "Send" : "Sending…"}
              </button>
            ) : null}
          </p>
        ) : null}
      </li>,
    ];
  });
  // One list, so that the open card stays the same one when its discussion takes its place among the others.
  if (shownAt < 0) listed.unshift(shown);
  return (
    <section className="file-comments-column" aria-label="File comments">
      <header>
        <h2>Comments</h2>
        <button type="button" className="file-comments-close" aria-label="Close comments" title="Close comments" onClick={onClose}>
          <X aria-hidden="true" />
        </button>
      </header>
      <div ref={cards} className="file-comments-cards" data-pane-scroll="comments">
        {earlier}
        {unfinished.length ? (
          <ul aria-label="Not saved yet">
            {unfinished.map(({ key, text, quote, focus }) => (
              <li key={key} className="file-comment-card">
                <Card quote={quote} by="You" body={text} notes={["Not saved yet"]} onOpen={() => onUnfinished?.(focus)} />
              </li>
            ))}
          </ul>
        ) : null}
        <MovingList as="ul" aria-label="Comments on this file" news="any" keys={listed.flatMap((one) => one ? [String(one.key)] : [])}
          into={(piece) => resolved.some(({ thread }) => thread.id === piece.dataset.threadId) ? cards.current?.querySelector(".resolved-fold-line > span") : null}>{listed}</MovingList>
        <ResolvedFold threads={resolved.map(({ thread, latest }) => ({ id: thread.id, closedAt: thread.closedAt, entries: latest ? [latest] : [] }))}
          shown={fold.shown} onToggle={fold.toggle}>
          {resolved.map(({ thread, latest }) => (
            <ResolvedLine key={thread.id} thread={{ id: thread.id, closedAt: thread.closedAt, entries: latest ? [latest] : [] }}
              place={place(thread)} words={latest?.body.trim() || thread.alias} who={writer(latest) ?? ""} when={thread.closedAt ?? latest?.createdAt ?? null}
              open={thread.id === pickedResolved} onToggle={() => thread.id === pickedResolved ? onUnpick?.() : onSelect(thread.alias)}>
              {thread.id === pickedResolved ? <ul>{shown}</ul> : null}
            </ResolvedLine>
          ))}
        </ResolvedFold>
        {!children && !marks.length && !unfinished.length ? (
          <p>No comments yet. Select some text, or press + beside a line.</p>
        ) : null}
      </div>
    </section>
  );
}

/** Comments that wait in other open files. Each file has its own owner, so each is sent from its file. */
export function WaitingElsewhere({ files, onOpen }: { files: readonly WaitingFile[]; onOpen: (path: string) => void }) {
  if (!files.length) return null;
  return (
    <div className="file-comments-elsewhere">
      <span>Also waiting</span>
      {files.map(({ path, count }) => {
        const name = path.split(/[\\/]/).pop() || path;
        return (
          <button key={path} type="button" title={path} aria-label={`${name}: ${plural(count)} not sent yet`} onClick={() => onOpen(path)}>
            {name} <small>{count}</small>
          </button>
        );
      })}
    </div>
  );
}
