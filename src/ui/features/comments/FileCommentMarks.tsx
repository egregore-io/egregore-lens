// The file reader's comment margin (C40 port views only): a mark with a
// count beside each rendered block that has comments, an add mark on the
// block under the pointer, and the active block's faint highlight. Marks are
// absolutely placed in the reader's right gutter, so they never move the
// document. Clicking one asks the host to open the thread beside the file.
import "./file-comments.css";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { CircleCheck, MessageCircle, MessageSquarePlus, TriangleAlert } from "lucide-react";
import { CommentAuthorAvatar } from "./CommentThreadParts";
import { caretAt, findTextRange, paintHighlight } from "./fileCommentHighlights";
import {
  SOURCE_BLOCK_SELECTOR,
  SOURCE_END_ATTRIBUTE,
  SOURCE_START_ATTRIBUTE,
  blockForLine,
  blockKey,
  blockPlacement,
  lineLabel,
  readSourceBlock,
  selectionPlacement,
  sourceLines,
  type FileCommentFocus,
  type SourceBlock,
} from "./fileComments";
import type { FileCommentMark } from "./useFileComments";

/** A rendered block with where it sits in the document. */
type MeasuredBlock = SourceBlock & { key: string; top: number; height: number };

/** Selected words inside one block, and where the selection ends. */
type PendingSelection = { block: SourceBlock; text: string; top: number; left: number };

export const SAVED_HIGHLIGHT = "lens-file-comment";
export const PENDING_HIGHLIGHT = "lens-file-comment-pending";

function sourceElement(node: Node, content: Element): Element | null {
  const element = node instanceof Element ? node : node.parentElement;
  const found = element?.closest(SOURCE_BLOCK_SELECTOR) ?? null;
  return found && content.contains(found) ? found : null;
}

const BLOCK_NAMES: Record<SourceBlock["kind"], string> = {
  paragraph: "paragraph",
  heading: "heading",
  list: "list",
  table: "table",
  code: "code block",
  image: "image",
  blockquote: "quote",
  html: "block",
  rule: "divider",
  math: "formula",
  block: "block",
};

export function blockName(kind: SourceBlock["kind"]): string {
  return BLOCK_NAMES[kind] ?? "block";
}

function sameLayout(a: readonly MeasuredBlock[], b: readonly MeasuredBlock[]): boolean {
  return a.length === b.length && a.every((block, index) => {
    const other = b[index];
    return block.key === other.key && block.kind === other.kind
      && Math.abs(block.top - other.top) < 0.5 && Math.abs(block.height - other.height) < 0.5;
  });
}

export type FileCommentMarksProps = {
  path: string;
  /** The source text the rendered blocks were made from. */
  contents: string;
  marks: readonly FileCommentMark[];
  focus: FileCommentFocus | null;
  onFocus: (focus: FileCommentFocus) => void;
  /** Classes of the scrolling document (the host's reader surface). */
  scrollClassName?: string;
  /** No add marks (a read-only or unavailable store). */
  readOnly?: boolean;
  /** The source-mapped rendering. */
  children: ReactNode;
};

export function FileCommentMarks({
  path,
  contents,
  marks,
  focus,
  onFocus,
  scrollClassName,
  readOnly = false,
  children,
}: FileCommentMarksProps) {
  const contentRef = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState<readonly MeasuredBlock[]>([]);
  const [hovered, setHovered] = useState<string | null>(null);
  const lines = useMemo(() => sourceLines(contents), [contents]);

  const measure = useCallback(() => {
    const content = contentRef.current;
    if (!content) return;
    const origin = content.getBoundingClientRect();
    const next: MeasuredBlock[] = [];
    for (const element of content.querySelectorAll(SOURCE_BLOCK_SELECTOR)) {
      const block = readSourceBlock(element);
      if (!block) continue;
      const rect = element.getBoundingClientRect();
      next.push({ ...block, key: blockKey(block), top: rect.top - origin.top, height: rect.height });
    }
    setLayout((previous) => (sameLayout(previous, next) ? previous : next));
  }, []);

  useLayoutEffect(() => {
    measure();
  }, [measure, contents, marks]);

  useEffect(() => {
    const content = contentRef.current;
    if (!content || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => measure());
    observer.observe(content);
    return () => observer.disconnect();
  }, [measure]);

  // A comment belongs to the block its text is in now.
  const byBlock = useMemo(() => {
    const groups = new Map<string, FileCommentMark[]>();
    for (const mark of marks) {
      const location = mark.thread.location;
      if (!location || location.path !== path) continue;
      const home = blockForLine(layout, location.startLine);
      if (!home) continue;
      groups.set(home.key, [...(groups.get(home.key) ?? []), mark]);
    }
    return groups;
  }, [layout, marks, path]);

  const blocks = useMemo<SourceBlock[]>(
    () => layout.map(({ start, end, kind }) => ({ start, end, kind })),
    [layout],
  );

  // After the text changed, keep the open panel on the same block: follow
  // its thread, else the block with the same lines' text.
  const focusRef = useRef(focus);
  focusRef.current = focus;
  useEffect(() => {
    const current = focusRef.current;
    if (!current || current.path !== path || !layout.length) return;
    if (current.kind === "thread") {
      // Another view (the change log) asked for a thread: open its block.
      const location = marks.find((mark) => mark.thread.alias === current.threadAlias)?.thread.location;
      const home = location ? blockForLine(layout, location.startLine) : null;
      if (!home) return;
      const span = { start: home.start, end: home.end, kind: home.kind };
      onFocus({
        kind: "block", path, block: span, blocks, placement: blockPlacement(lines, span), threadAlias: current.threadAlias,
      });
      return;
    }
    if (current.kind !== "block") return;
    const sameSpan = layout.find((block) => block.start === current.block.start && block.end === current.block.end);
    const sameBlocks = current.blocks.length === blocks.length
      && current.blocks.every((block, index) => block.start === blocks[index].start && block.end === blocks[index].end);
    if (sameSpan && sameBlocks) return;
    const thread = current.threadAlias
      ? marks.find((mark) => mark.thread.alias === current.threadAlias)?.thread.location
      : null;
    const home = thread
      ? blockForLine(layout, thread.startLine)
      : layout.find((block) => blockPlacement(lines, block).anchor === current.placement.anchor) ?? sameSpan;
    if (!home) return;
    const placement = current.placement.quote ? current.placement : blockPlacement(lines, home);
    onFocus({ ...current, block: { start: home.start, end: home.end, kind: home.kind }, blocks, placement });
  }, [blocks, layout, lines, marks, onFocus, path]);

  const open = (block: MeasuredBlock, threadAlias?: string) => {
    const span = { start: block.start, end: block.end, kind: block.kind };
    onFocus({ kind: "block", path, block: span, blocks, placement: blockPlacement(lines, span), threadAlias });
  };

  // Highlighted words stay highlighted: every open, located comment with a
  // quote, plus the words of a highlight being written. Painted with the
  // Custom Highlight API, so the document's elements never change.
  const highlighted = useRef<{ range: Range; block: MeasuredBlock; alias: string }[]>([]);
  useEffect(() => {
    const content = contentRef.current;
    if (!content) return;
    const elementFor = (block: SourceBlock) =>
      content.querySelector(`[${SOURCE_START_ATTRIBUTE}="${block.start}"][${SOURCE_END_ATTRIBUTE}="${block.end}"]`);
    const found: { range: Range; block: MeasuredBlock; alias: string }[] = [];
    for (const mark of marks) {
      const location = mark.thread.location;
      if (!location?.quote || location.path !== path || location.state === "drifted" || mark.thread.state !== "open") continue;
      const home = blockForLine(layout, location.startLine);
      const element = home ? elementFor(home) : null;
      const range = element ? findTextRange(element, location.quote) : null;
      if (home && range) found.push({ range, block: home, alias: mark.thread.alias });
    }
    highlighted.current = found;
    const pendingQuote = focus?.kind === "block" && focus.path === path ? focus.placement.quote : undefined;
    const pendingElement = pendingQuote && focus?.kind === "block" ? elementFor(focus.block) : null;
    const pending = pendingElement && pendingQuote ? findTextRange(pendingElement, pendingQuote) : null;
    const clearSaved = paintHighlight(SAVED_HIGHLIGHT, found.map((entry) => entry.range));
    const clearPending = paintHighlight(PENDING_HIGHLIGHT, pending ? [pending] : []);
    return () => {
      clearSaved();
      clearPending();
    };
  }, [contents, focus, layout, marks, path]);

  // Opening a comment keeps its block in view while the panel takes its room.
  const shown = useRef<string | null>(null);
  useEffect(() => {
    if (focus?.kind !== "block" || focus.path !== path) {
      shown.current = null;
      return;
    }
    const key = `${blockKey(focus.block)}|${focus.threadAlias ?? ""}|${focus.placement.quote ?? ""}`;
    if (key === shown.current) return;
    shown.current = key;
    const selector = `[${SOURCE_START_ATTRIBUTE}="${focus.block.start}"][${SOURCE_END_ATTRIBUTE}="${focus.block.end}"]`;
    const timer = window.setTimeout(() => {
      contentRef.current?.querySelector(selector)?.scrollIntoView?.({ block: "nearest" });
    }, 80);
    return () => window.clearTimeout(timer);
  }, [focus, path]);

  // Selected words inside one block offer a Comment button beside them.
  const [selection, setSelection] = useState<PendingSelection | null>(null);
  const readSelection = useCallback(() => {
    const content = contentRef.current;
    const selected = typeof window === "undefined" ? null : window.getSelection();
    if (!content || !selected || selected.isCollapsed || selected.rangeCount === 0) {
      setSelection(null);
      return;
    }
    const range = selected.getRangeAt(0);
    const start = sourceElement(range.startContainer, content);
    const end = sourceElement(range.endContainer, content);
    const block = start && start === end ? readSourceBlock(start) : null;
    const text = selected.toString().trim();
    if (!start || !block || !text) {
      setSelection(null);
      return;
    }
    // Where the selection ends (its block when a range cannot be measured).
    const rect = typeof range.getBoundingClientRect === "function"
      ? range.getBoundingClientRect()
      : start.getBoundingClientRect();
    const origin = content.getBoundingClientRect();
    setSelection({ block, text, top: rect.top - origin.top, left: rect.right - origin.left });
  }, []);
  useEffect(() => {
    const collapse = () => {
      const selected = window.getSelection();
      if (!selected || selected.isCollapsed) setSelection(null);
    };
    document.addEventListener("selectionchange", collapse);
    return () => document.removeEventListener("selectionchange", collapse);
  }, []);
  const commentOnSelection = () => {
    if (!selection) return;
    onFocus({
      kind: "block", path, block: selection.block, blocks,
      placement: selectionPlacement(lines, selection.block, selection.text),
    });
    window.getSelection()?.removeAllRanges();
    setSelection(null);
  };

  // A click on highlighted words opens their thread.
  const openHighlight = (event: ReactMouseEvent<HTMLDivElement>) => {
    const selected = window.getSelection();
    if (selected && !selected.isCollapsed) return;
    const caret = caretAt(event.clientX, event.clientY);
    if (!caret) return;
    const hit = highlighted.current.find(({ range }) => {
      try {
        return range.isPointInRange(caret.node, caret.offset)
          && !(caret.node === range.endContainer && caret.offset === range.endOffset);
      } catch {
        return false;
      }
    });
    if (hit) open(hit.block, hit.alias);
  };

  const track = (event: ReactPointerEvent<HTMLDivElement>) => {
    const content = contentRef.current;
    if (!content) return;
    const y = event.clientY - content.getBoundingClientRect().top;
    const under = layout.find((block) => y >= block.top && y < block.top + Math.max(block.height, 1));
    setHovered(under?.key ?? null);
  };

  const active = focus?.kind === "block" && focus.path === path
    ? layout.find((block) => block.start === focus.block.start && block.end === focus.block.end) ?? null
    : null;

  return (
    <div
      className={["lens-file-comments-scroll", scrollClassName].filter(Boolean).join(" ")}
      onPointerMove={track}
      onPointerLeave={() => setHovered(null)}
      onPointerUp={() => window.setTimeout(readSelection, 0)}
      onKeyUp={(event) => {
        if (event.shiftKey) readSelection();
      }}
      onClick={openHighlight}
    >
      <div ref={contentRef} className="lens-file-comments-content">
        {children}
        {selection && !readOnly ? (
          <button
            type="button"
            className="lens-file-comment-select"
            data-placement={selection.top > 40 ? "above" : "below"}
            style={{ top: selection.top, left: selection.left } as CSSProperties}
            aria-label="Comment on the selected words"
            title="Comment on the selected words"
            // Keep the selection while the button is pressed.
            onPointerDown={(event) => event.preventDefault()}
            onMouseDown={(event) => event.preventDefault()}
            onClick={(event) => {
              event.stopPropagation();
              commentOnSelection();
            }}
          >
            <MessageSquarePlus aria-hidden="true" />
            <span>Comment</span>
          </button>
        ) : null}
        {active ? (
          <div
            className="lens-file-comments-active"
            aria-hidden="true"
            style={{ top: active.top, height: active.height } as CSSProperties}
          />
        ) : null}
        <div className="lens-file-comments-gutter" role="group" aria-label="Comments in the margin">
          {layout.map((block) => {
            const threads = byBlock.get(block.key);
            const style = { top: block.top } as CSSProperties;
            if (threads?.length) {
              return (
                <BlockMark
                  key={block.key}
                  block={block}
                  threads={threads}
                  active={active?.key === block.key}
                  style={style}
                  onOpen={() => open(block, firstOpen(threads))}
                />
              );
            }
            if (readOnly) return null;
            const label = `Comment on this ${blockName(block.kind)} (${lineLabel(block.start, block.end)})`;
            return (
              <button
                key={block.key}
                type="button"
                className="lens-file-comment-add"
                data-visible={hovered === block.key || active?.key === block.key ? "true" : "false"}
                style={style}
                aria-label={label}
                title={label}
                onClick={() => open(block)}
              >
                <MessageSquarePlus aria-hidden="true" />
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function firstOpen(threads: readonly FileCommentMark[]): string | undefined {
  return (threads.find((mark) => mark.thread.state === "open") ?? threads[0])?.thread.alias;
}

function BlockMark({
  block,
  threads,
  active,
  style,
  onOpen,
}: {
  block: MeasuredBlock;
  threads: readonly FileCommentMark[];
  active: boolean;
  style: CSSProperties;
  onOpen: () => void;
}) {
  const openThreads = threads.filter((mark) => mark.thread.state === "open");
  const shown = openThreads.length ? openThreads : threads;
  const latest = shown
    .map((mark) => mark.latest)
    .filter((entry) => entry !== null)
    .sort((a, b) => b.createdAt - a.createdAt)[0] ?? null;
  const drift = shown.some((mark) => mark.thread.location?.state === "drifted")
    ? "drifted"
    : shown.some((mark) => mark.thread.location?.state === "edited") ? "edited" : undefined;
  const fromAgent = latest?.author.kind === "agent" || latest?.author.kind === "reply_door";
  const count = shown.length;
  const label = [
    `${count} ${count === 1 ? "comment" : "comments"} on this ${blockName(block.kind)} (${lineLabel(block.start, block.end)})`,
  ];
  if (!openThreads.length) label.push("resolved");
  if (drift === "drifted") label.push("its text changed or is gone");
  if (drift === "edited") label.push("its text was edited");
  if (latest) label.push(latest.author.kind === "user" ? "last from you" : `last from ${latest.author.label || "an agent"}`);
  const Icon = drift ? TriangleAlert : openThreads.length ? MessageCircle : CircleCheck;
  return (
    <button
      type="button"
      className="lens-file-comment-mark"
      data-state={openThreads.length ? "open" : "resolved"}
      data-drift={drift}
      data-turn={openThreads.length && fromAgent ? "you" : undefined}
      data-active={active ? "true" : undefined}
      style={style}
      aria-label={label.join(", ")}
      title={latest ? `${latest.author.label || "Agent"}: ${latest.body}` : label.join(", ")}
      onClick={onOpen}
    >
      {fromAgent && latest && !drift ? <CommentAuthorAvatar author={latest.author} /> : <Icon aria-hidden="true" />}
      <span className="lens-file-comment-count">{count}</span>
    </button>
  );
}
