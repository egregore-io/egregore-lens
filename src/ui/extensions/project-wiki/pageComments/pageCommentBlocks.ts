// Page comments (C-056 to C-058): which blocks of a Nerve Center page carry
// comments, where a comment on one is placed, and who the page's owner is.
//
// A page is a file with an absolute path, so a page comment is an ordinary
// file comment (subject `file`): its block's source lines and their text as
// the anchor. The backend relocates it by that text when the page is edited
// and keeps it (drifted) when the text is gone, as for any file.
import type {
  CommentFileBlockKind,
  CommentFileOwnershipView,
  CommentFilePlacement,
  CommentThreadView,
} from "@/ports/comments/CommentsPort";
import type { PageNode, PageSourceRange, ParsedPage } from "../pageFormat/types";
import {
  blockForLine,
  blockPlacement,
  selectionPlacement,
  threadInBlock,
  type SourceBlock,
} from "./commentsDoor";

/** What a rendered page block is: a Markdown run, a component tag, or a finer Markdown kind. */
export type PageCommentBlockKind = "markdown" | "component" | CommentFileBlockKind;

/** One rendered block of a page that comments can sit on. */
export type PageCommentBlock = Readonly<{
  /** Stable within one rendering; the renderer marks the block's element with it. */
  id: string;
  range: PageSourceRange;
  kind: PageCommentBlockKind;
  /** A component's tag, shown in the panel's hover text. */
  tag?: string;
}>;

/**
 * The stored block kind of a comment on a component (subjects.py FILE_BLOCKS
 * and the frontend comments port both list `component`). Relocation is the
 * same as for any block: by its tag text.
 */
export const PAGE_COMPONENT_BLOCK_KIND: CommentFileBlockKind = "component";

/** The attribute a rendered page block carries so a text selection knows its block. */
export const PAGE_BLOCK_ID_ATTRIBUTE = "data-page-block-id";

/** The id of a page's top-level node (index in source order; a component also names its tag). */
export function pageBlockId(node: PageNode, index: number): string {
  return node.type === "component" ? `page-block-${index}-${node.tag}` : `page-block-${index}`;
}

/** `range` without its leading and trailing blank lines, or null when it holds no text. */
export function tightRange(lines: readonly string[], range: PageSourceRange): PageSourceRange | null {
  let start = Math.max(1, range.startLine);
  let end = Math.min(lines.length, range.endLine);
  while (start <= end && !(lines[start - 1] ?? "").trim()) start += 1;
  while (end >= start && !(lines[end - 1] ?? "").trim()) end -= 1;
  return start <= end ? { startLine: start, endLine: end } : null;
}

/** A parsed page's top-level blocks that can carry comments, in source order. */
export function pageCommentBlocks(page: ParsedPage, lines: readonly string[]): PageCommentBlock[] {
  const blocks: PageCommentBlock[] = [];
  page.nodes.forEach((node, index) => {
    const range = tightRange(lines, node.range);
    if (!range) return;
    blocks.push(
      node.type === "component"
        ? { id: pageBlockId(node, index), range, kind: "component", tag: node.tag }
        : { id: pageBlockId(node, index), range, kind: "markdown" },
    );
  });
  return blocks;
}

/** The kind a comment on this block is stored with. */
export function storedBlockKind(kind: PageCommentBlockKind): CommentFileBlockKind {
  if (kind === "markdown") return "block";
  if (kind === "component") return PAGE_COMPONENT_BLOCK_KIND;
  return kind;
}

export function pageSourceBlock(block: PageCommentBlock): SourceBlock {
  return { start: block.range.startLine, end: block.range.endLine, kind: storedBlockKind(block.kind) };
}

/** A comment on the whole block: its lines, its text as the anchor. */
export function pageBlockPlacement(lines: readonly string[], block: PageCommentBlock): CommentFilePlacement {
  return blockPlacement(lines, pageSourceBlock(block));
}

/** A comment on words selected inside the block: their lines, their text as the anchor, the words as the quote. */
export function pageSelectionPlacement(
  lines: readonly string[],
  block: PageCommentBlock,
  selected: string,
  before = "",
): CommentFilePlacement {
  return selectionPlacement(lines, pageSourceBlock(block), selected, before);
}

/**
 * The block a thread shows on now. A thread whose text is gone (drifted)
 * shows on the block nearest where it was, so it is never lost.
 */
export function pageBlockOfThread(
  thread: CommentThreadView,
  blocks: readonly PageCommentBlock[],
): PageCommentBlock | null {
  const location = thread.location;
  if (!location || !blocks.length) return null;
  const sections = blocks.map(pageSourceBlock);
  if (location.state !== "drifted") {
    const index = sections.findIndex((section) => threadInBlock(thread, section, sections));
    if (index >= 0) return blocks[index];
  }
  const near = blockForLine(sections, location.startLine);
  return near ? blocks[sections.indexOf(near)] ?? null : null;
}

/** Open threads on each block, by block id (a drifted thread counts on the block nearest it). */
export function threadsByBlock(
  threads: readonly CommentThreadView[],
  blocks: readonly PageCommentBlock[],
): ReadonlyMap<string, readonly CommentThreadView[]> {
  const out = new Map<string, CommentThreadView[]>();
  for (const thread of threads) {
    if (thread.state !== "open") continue;
    const block = pageBlockOfThread(thread, blocks);
    if (!block) continue;
    const list = out.get(block.id);
    if (list) list.push(thread);
    else out.set(block.id, [thread]);
  }
  return out;
}

/**
 * Whether the owner shown for a page is its header author standing in
 * (Visitor, iteration 6 answer 2). The backend decides: the file owner wins,
 * the author stands in only while no owner was ever set, and a cleared
 * owner stays cleared (`comments.file_owner_get` source `page_author`).
 */
export function ownerIsPageAuthor(ownership: CommentFileOwnershipView | null): boolean {
  return ownership?.source === "page_author" && Boolean(ownership.owner);
}
