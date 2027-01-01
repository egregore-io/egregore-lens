import { useState } from "react";
import { Copy, Highlighter, MessageSquare, Sparkles } from "lucide-react";
import type { RectBounds } from "../review/reviewCardPosition";
import type { PdfInlineAskSelection } from "./PdfInlineAskPopover";
import type { PdfPageRect } from "./pdfPageElements";

/** What is chosen on a page: words, or one thing that was clicked. */
export type PdfPick = Readonly<{ pageId: string; selection: PdfInlineAskSelection; lines: readonly PdfPageRect[]; words: boolean }>;

const HEIGHT = 34;
const WIDTH = 330;

/** What can be done with it, right above it. */
export function PdfSelectionBar({ pick, anchor, container, canHighlight, onComment, onHighlight, onAsk }: {
  pick: PdfPick;
  anchor: RectBounds;
  container: RectBounds;
  canHighlight: boolean;
  onComment: () => void;
  onHighlight: () => void;
  onAsk: () => void;
}) {
  const [said, setSaid] = useState("Copy");
  const { quote } = pick.selection;
  const above = anchor.top - HEIGHT - 8;
  const top = above >= container.top + 4 ? above : Math.min(anchor.bottom + 8, container.bottom - HEIGHT - 4);
  const left = Math.max(container.left + 8, Math.min(anchor.left, container.right - WIDTH - 8));
  return (
    <div className="pdf-pick-bar" role="toolbar" aria-label="What is selected" style={{ left, top }}
      // The words stay selected.
      onPointerDown={(event) => { event.preventDefault(); event.stopPropagation(); }}
      onMouseDown={(event) => event.preventDefault()}>
      <button type="button" data-first="" onClick={onComment}><MessageSquare size={13} aria-hidden="true" />Comment</button>
      {quote ? <button type="button" disabled={!canHighlight} onClick={onHighlight}><Highlighter size={13} aria-hidden="true" />Highlight</button> : null}
      <button type="button" onClick={onAsk}><Sparkles size={13} aria-hidden="true" />Ask</button>
      {quote ? <button type="button" onClick={() => {
        void navigator.clipboard.writeText(quote).then(() => setSaid("Copied"), () => setSaid("Not copied"));
      }}><Copy size={13} aria-hidden="true" />{said}</button> : null}
    </div>
  );
}
