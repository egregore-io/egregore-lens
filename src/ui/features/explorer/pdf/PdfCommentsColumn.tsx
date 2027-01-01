import { useMemo, type ReactNode } from "react";
import { useRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import type { ReviewMark } from "@/runtime/types/reviews";
import { AttachmentStoreProvider, CommentFiles } from "@/ui/features/comments/CommentAttachments";
import { ReviewNotesRail } from "../review/ReviewNotesRail";
import type { ReviewNote } from "../review/reviewTypes";
import type { PdfPageItem } from "./pdfDocumentModel";
import { resolveMarkDisplayIndex } from "./pdfPageIdentity";
import { noteOf } from "./PdfMarkOverlay";

/** After every page: what a comment on a removed page is listed under. */
const REMOVED = Number.POSITIVE_INFINITY;
const pageName = (page: number) => (page === REMOVED ? "Page removed" : `Page ${page}`);

/** What the comment is about, in short: the words, or the picture of the area. */
function About({ note }: { note: ReviewNote }) {
  const files = note.entries[0]?.comment.attachments;
  const { quote } = note.anchor;
  return quote || files?.length ? (
    <div className="pdf-comment-about">
      {quote ? <q>{quote}</q> : null}
      <CommentFiles items={files} />
    </div>
  ) : null;
}

/** The comments on a PDF beside its pages, with Send under them. */
export function PdfCommentsColumn({ marks, pages, version, activeId, onSelect, onLeave, writing, draft, placement, onClose, send }: {
  marks: readonly ReviewMark[];
  pages: readonly PdfPageItem[];
  version: number;
  activeId: string | null;
  onSelect: (mark: ReviewMark) => void;
  /** Shuts the comment that is open in the list. */
  onLeave: () => void;
  /** The open comment or the new one. Null while it stands beside its mark on the page. */
  writing: ReactNode;
  /** `writing` is a new comment. */
  draft: boolean;
  placement?: { floating: boolean; toggle?: () => void };
  onClose?: () => void;
  send: ReactNode;
}) {
  const store = useRuntimeCommentsPort()?.attachments ?? null;
  const notes = useMemo(() => marks.map((mark) => {
    const at = resolveMarkDisplayIndex(mark, pages);
    return noteOf(mark, at === null ? REMOVED : at + 1);
  }), [marks, pages]);
  const jump = (id: string) => {
    const mark = marks.find(({ thread }) => thread.id === id);
    if (mark) onSelect(mark);
  };
  return (
    <AttachmentStoreProvider value={store}>
      <div className="review-layer pdf-comments">
        <ReviewNotesRail title="Comments" notes={notes} pages={pages.length} pageName={pageName} version={version}
          activeId={activeId} onJump={jump} onToggleActive={onLeave}
          inlineDraft={draft ? writing : null} inlineThread={draft ? null : writing}
          underRow={(note) => <About note={note} />}
          placement={placement} onClose={onClose} />
        <div className="pdf-ws-comments-foot">{send}</div>
      </div>
    </AttachmentStoreProvider>
  );
}
