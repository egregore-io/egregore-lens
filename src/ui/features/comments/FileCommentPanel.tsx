// The file reader's comment panel, beside the document: the threads of one
// rendered section (or one highlight) through the shared CommentThreads
// component, plus a line for each comment whose text moved on. Delivery is
// the host's.
import "./file-comments.css";
import { useCallback } from "react";
import {
  Code2,
  FileText,
  Heading,
  History,
  Image as ImageIcon,
  List,
  Quote,
  Sigma,
  Table2,
  TriangleAlert,
  X,
  type LucideIcon,
} from "lucide-react";
import { IconButton } from "@/ui/design/primitives";
import type { CommentDelivery } from "@/ports/comments/CommentDeliveryPort";
import type { CommentThreadView, CommentsPort } from "@/ports/comments/CommentsPort";
import { CommentThreads } from "./CommentThreads";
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
  onClose: () => void;
  /** Open another view of this file's comments (its change log entry). */
  onFocus: (focus: FileCommentFocus) => void;
};

export function FileCommentPanel({ focus, marks, port, delivery, onClose, onFocus }: FileCommentPanelProps) {
  const { block, blocks, placement, path } = focus;
  const inBlock = useCallback(
    (thread: CommentThreadView) => threadInBlock(thread, block, blocks),
    [block, blocks],
  );
  const moved = marks.filter((mark) => inBlock(mark.thread) && mark.thread.location?.state !== "placed");
  const Icon = BLOCK_ICONS[block.kind] ?? FileText;
  const lines = lineLabel(placement.startLine, placement.endLine);
  return (
    <aside className="lens-file-comment-panel" aria-label="File comments">
      <header className="lens-file-comment-panel-head">
        <Icon aria-hidden="true" className="lens-file-comment-panel-icon" />
        <span className="lens-file-comment-panel-lines" title={`${path}, ${lines}`}>{lines}</span>
        {placement.quote ? (
          <q className="lens-file-comment-panel-quote" title={placement.quote}>{placement.quote}</q>
        ) : (
          <span className="lens-file-comment-panel-kind">{blockName(block.kind)}</span>
        )}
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
        return (
          <div key={thread.id} className="lens-file-comment-drift" data-state={location.state} title={tip}>
            <span className="lens-file-comment-drift-head">
              <TriangleAlert aria-hidden="true" />
              <span>{thread.alias}</span>
              <span className="lens-file-comment-drift-word">{drifted ? "drifted" : "edited"}</span>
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
        subject={{ kind: "file", path, placement }}
        port={port}
        delivery={delivery}
        presentation="discussion"
        threadFilter={inBlock}
        scope={`${blockKey(block)}${placement.quote ? `#${placement.quote}` : ""}`}
        initialThreadRef={focus.threadAlias}
        label={`Comments on ${lines}`}
      />
    </aside>
  );
}
