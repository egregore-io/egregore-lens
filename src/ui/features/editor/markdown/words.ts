import type { SyntaxNodeRef } from "@lezer/common";

/** Marks around words, by the name of what they make. */
export const WORD_MARKS: Readonly<Record<string, { mark: string; look: string }>> = {
  StrongEmphasis: { mark: "EmphasisMark", look: "lens-md-strong" },
  Emphasis: { mark: "EmphasisMark", look: "lens-md-em" },
  Strikethrough: { mark: "StrikethroughMark", look: "lens-md-strike" },
  Highlight: { mark: "HighlightMark", look: "lens-md-highlight" },
  InlineCode: { mark: "CodeMark", look: "lens-md-code" },
};

type Slice = (from: number, to: number) => string;
type Part = { from: number; to: number };

/** A link's words, its address, and what is hidden while it is not touched. Null when it leads nowhere known. */
export function readLink(ref: SyntaxNodeRef, slice: Slice): { words: Part; href: string; hidden: Part[] } | null {
  const node = ref.node;
  const marks = node.getChildren("LinkMark");
  const url = node.getChild("URL");
  if (!url) return null;
  const href = slice(url.from, url.to).replace(/^<|>$/g, "");
  if (node.name === "Autolink") {
    return { words: url, href, hidden: marks.map(({ from, to }) => ({ from, to })) };
  }
  const open = marks[0];
  const close = marks[1];
  if (!open || !close) return null;
  return {
    words: { from: open.to, to: close.from },
    href,
    hidden: [{ from: open.from, to: open.to }, { from: close.from, to: node.to }],
  };
}

/** Lens's way to follow a link while a click is for the cursor. */
export function wantsToFollow(event: MouseEvent): boolean {
  return event.button === 0 && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey;
}

export const FOLLOW_HINT = "Ctrl+click to open";
