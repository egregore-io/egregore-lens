// The file reader's comment panel, beside the document: the threads of one
// rendered section (or one highlight) through the shared CommentThreads
// component, plus a line for each comment whose text moved on. Delivery is
// the host's.
import "./file-comments.css";
import { useCallback, useMemo } from "react";
import {
  Code2,
  FileText,
  Heading,
  History,
  Image as ImageIcon,
  List,
  PencilLine,
  Quote,
  Sigma,
  Table2,
  TriangleAlert,
  X,
  type LucideIcon,
} from "lucide-react";
import { IconButton } from "@/ui/design/primitives";
import type { CommentDelivery } from "@/ports/comments/CommentDeliveryPort";
import type { CommentSubjectInput, CommentThreadView, CommentsPort } from "@/ports/comments/CommentsPort";
import { CommentThreads } from "./CommentThreads";
import { CODE_LINE_REFUSALS, codeLineRefusal } from "./codeLineComments";
import {
  blockKey,
  blockName,
  lineLabel,
  threadInBlock,
  type FileCommentFocus,
  type SourceBlock,
} from "./fileComments";
import type { FileCommentMark } from "./useFileComments";

const BLOCK_ICONS: Partial<Record<SourceBlock["kind"], LucideIcon>> = {
  heading: Heading,
  list: List,
  table: Table2,
  code: Code2,
  image: ImageIcon,
  blockquote: Quote,
  math: Sigma,
};

export type FileCommentPanelProps = {
  focus: Extract<FileCommentFocus, { kind: "place" }>;
  marks: readonly FileCommentMark[];
  port?: CommentsPort | null;
  delivery?: CommentDelivery | null;
  /**
   * The project a new thread is about when no linked folder holds the file
   * (the host's active project, whose agents `delivery` offers).
   */
  projectId?: string | null;
  /** The saved file's text: an exact placement is checked against it before a new thread. */
  contents?: string | null;
  /** The saved file was read cut short (its last line is incomplete). */
  truncated?: boolean;
  /**
   * The viewer's refusal now (what it shows is not the saved file): a new
   * thread on exact lines waits, even in a panel opened before.
   */
  sourceBlocked?: string | null;
  /**
   * A fresh read of the saved file (the exact lines are checked against it
   * when a new comment is saved, not against what was shown); null or a
   * failure is unreadable.
   */
  readSaved?: () => Promise<{ contents: string; truncated: boolean } | null>;
  onClose: () => void;
  /** Open another view of this file's comments (its change log entry). */
  onFocus: (focus: FileCommentFocus) => void;
};

export function FileCommentPanel({
  focus, marks, port, delivery, projectId, contents, truncated, sourceBlocked, readSaved, onClose, onFocus,
}: FileCommentPanelProps) {
  const { block, blocks, placement, path, threadAlias } = focus;
  const subject = useMemo<CommentSubjectInput>(
    () => (projectId ? { kind: "file", path, placement, projectId } : { kind: "file", path, placement }),
    [path, placement, projectId],
  );
  // The thread it was opened on is shown by its identity, wherever its
  // comment sits now. Exact lines show the threads that start in them, and
  // only those; a rendered block shows the threads whose section it is.
  const opened = focus.threadAliases;
  const inBlock = useCallback(
    (thread: CommentThreadView) => {
      // Opened on a set of threads: exactly that set, by identity.
      if (opened?.length) return opened.includes(thread.alias);
      if (thread.alias === threadAlias) return true;
      // The rendered document groups by section, also for exact table rows.
      if (!focus.exact || focus.rendered) return threadInBlock(thread, block, blocks);
      const location = thread.location;
      return Boolean(location && location.path === path && location.startLine >= block.start && location.startLine <= block.end);
    },
    [block, blocks, focus.exact, focus.rendered, opened, path, threadAlias],
  );
  const newThreadBlocked = focus.exact
    ? sourceBlocked || (typeof contents === "string" ? codeLineRefusal(contents, placement, { truncated }) : null)
    : null;
  // Each action (a new focus object) decides the composer: Comment opens it, Open closes it.
  const composeRequest = useMemo(
    () => (focus.intent ? { create: focus.intent === "create" } : null),
    [focus],
  );
  // At save: the exact lines against a fresh read of the file.
  const checkBeforeNew = useMemo(
    () => (focus.exact && readSaved
      ? async () => {
          let saved: { contents: string; truncated: boolean } | null;
          try {
            saved = await readSaved();
          } catch {
            saved = null;
          }
          if (!saved) return CODE_LINE_REFUSALS.unreadable;
          return codeLineRefusal(saved.contents, placement, { truncated: saved.truncated });
        }
      : undefined),
    [focus.exact, placement, readSaved],
  );
  // A draft, a recipient choice and an open composer belong to the placement
  // itself (its section and its own lines, and words), never only its section.
  const section = block.row ? "row:" : block.inner ? "table:" : "";
  const ownLines = placement.startLine !== block.start || placement.endLine !== block.end
    ? `@${placement.startLine}-${placement.endLine}`
    : "";
  const scope = `${section}${blockKey(block)}${ownLines}${placement.quote ? `#${placement.quote}` : ""}`;
  const moved = marks.filter((mark) => inBlock(mark.thread) && mark.thread.location?.state !== "placed");
  const Icon = BLOCK_ICONS[block.kind] ?? FileText;
  const lines = lineLabel(placement.startLine, placement.endLine);
  const kind = blockName(block.kind);
  return (
    <aside className="lens-file-comment-panel" aria-label="File comments">
      <header className="lens-file-comment-panel-head">
        {/* The section's kind is its icon; the word is the icon's hover and spoken text. */}
        <span className="lens-file-comment-panel-icon" role="img" aria-label={kind} title={kind}>
          <Icon aria-hidden="true" />
        </span>
        <span className="lens-file-comment-panel-lines" title={`${path}, ${lines}`}>{lines}</span>
        {placement.quote ? (
          <q className="lens-file-comment-panel-quote" title={placement.quote}>{placement.quote}</q>
        ) : null}
        <IconButton
          aria-label="Changes to this file"
          title="Changes to this file"
          className="lens-file-comment-panel-close"
          variant="ghost"
          onClick={() => onFocus({ kind: "changes", path })}
        >
          <History aria-hidden="true" />
        </IconButton>
        <IconButton
          aria-label="Close comments"
          title="Close comments"
          className="lens-file-comment-panel-action"
          variant="ghost"
          onClick={onClose}
        >
          <X aria-hidden="true" />
        </IconButton>
      </header>
      {moved.map(({ thread }) => {
        const location = thread.location!;
        const drifted = location.state === "drifted";
        const tip = drifted
          ? "The text this comment was placed on changed or is gone. This is the original text."
          : "The text this comment was placed on was edited. This is the original text.";
        const StateIcon = drifted ? TriangleAlert : PencilLine;
        return (
          <div key={thread.id} className="lens-file-comment-drift" data-state={location.state} title={tip}>
            <span className="lens-file-comment-drift-head">
              <StateIcon aria-hidden="true" />
              <span>{thread.alias}</span>
              <span className="lens-comments-sr-only">{drifted ? "drifted" : "edited"}</span>
              {location.changeAlias ? (
                <button
                  type="button"
                  className="lens-file-comment-chip"
                  aria-label={`Show change ${location.changeAlias}`}
                  onClick={() => onFocus({ kind: "changes", path, changeAlias: location.changeAlias ?? undefined })}
                >
                  {location.changeAlias}
                </button>
              ) : null}
            </span>
            <blockquote className="lens-file-comment-drift-anchor">{location.anchor}</blockquote>
          </div>
        );
      })}
      <CommentThreads
        subject={subject}
        port={port}
        delivery={delivery}
        presentation="discussion"
        marks
        threadFilter={inBlock}
        scope={scope}
        initialThreadRef={focus.threadAlias}
        newThreadBlocked={newThreadBlocked}
        checkBeforeNew={checkBeforeNew}
        composeRequest={composeRequest}
        label={`Comments on ${lines}`}
      />
    </aside>
  );
}
