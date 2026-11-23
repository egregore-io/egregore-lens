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
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { CircleCheck, MessageCircle, MessageSquarePlus, TriangleAlert } from "lucide-react";
import { CommentAuthorAvatar } from "./CommentThreadParts";
import {
  SOURCE_BLOCK_SELECTOR,
  blockForLine,
  blockKey,
  blockPlacement,
  lineLabel,
  readSourceBlock,
  sourceLines,
  type FileCommentFocus,
  type SourceBlock,
} from "./fileComments";
import type { FileCommentMark } from "./useFileComments";

/** A rendered block with where it sits in the document. */
type MeasuredBlock = SourceBlock & { key: string; top: number; height: number };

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
    if (!current || current.kind !== "block" || current.path !== path || !layout.length) return;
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
    >
      <div ref={contentRef} className="lens-file-comments-content">
        {children}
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
