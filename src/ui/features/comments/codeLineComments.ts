// Comments on a code file's lines (the Files code view): the same `file`
// threads as the rendered Markdown margin, placed on a chosen line range
// instead of a rendered block. Where a comment is now (`thread.location`,
// relocated by the backend's file observation: placed, edited or drifted)
// is what the gutter draws; nothing here reads a file.
import type { CommentFileBlockKind } from "@/ports/comments/CommentsPort";
import { blockPlacement, lineLabel, sourceLines, type FileCommentFocus, type SourceBlock } from "./fileComments";
import type { FileCommentMark } from "./useFileComments";

/** A thread as the code view's gutter draws it (1-based inclusive lines). */
export type CodeLineThread = {
  start: number;
  end: number;
  alias: string;
  state: "open" | "resolved";
  drift?: "edited" | "drifted";
  label: string;
};

export function codeLineThreads(marks: readonly FileCommentMark[]): CodeLineThread[] {
  const threads: CodeLineThread[] = [];
  for (const { thread, latest } of marks) {
    const location = thread.location;
    if (!location) continue;
    const drift = location.state === "placed" ? undefined : location.state;
    const label = [`${thread.alias} on ${lineLabel(location.startLine, location.endLine)}`];
    if (thread.state !== "open") label.push("resolved");
    if (drift === "drifted") label.push("its text changed or is gone");
    if (drift === "edited") label.push("its text was edited");
    if (latest) label.push(latest.author.kind === "user" ? "last from you" : `last from ${latest.author.label || "an agent"}`);
    threads.push({
      start: location.startLine,
      end: Math.max(location.startLine, location.endLine),
      alias: thread.alias,
      state: thread.state === "open" ? "open" : "resolved",
      ...(drift ? { drift } : {}),
      label: label.join(", "),
    });
  }
  return threads;
}

/**
 * The panel for a chosen line range: the range is the "block" a new comment
 * is placed on (its lines' text is the anchor), and each existing thread's
 * range is a block of its own, so the panel shows exactly the threads whose
 * comment now starts inside the chosen lines.
 */
export function codeLineFocus({
  path,
  contents,
  range,
  marks,
  kind = "code",
  threadAlias,
}: {
  path: string;
  contents: string;
  range: { start: number; end: number };
  marks: readonly FileCommentMark[];
  kind?: CommentFileBlockKind;
  threadAlias?: string;
}): Extract<FileCommentFocus, { kind: "place" }> {
  const lines = sourceLines(contents);
  const end = Math.min(Math.max(range.end, range.start), Math.max(lines.length, 1));
  const start = Math.min(Math.max(range.start, 1), end);
  const block: SourceBlock = { start, end, kind };
  const others: SourceBlock[] = [];
  for (const thread of codeLineThreads(marks)) {
    if (thread.start >= start && thread.start <= end) continue;
    if (!others.some((other) => other.start === thread.start && other.end === thread.end)) {
      others.push({ start: thread.start, end: thread.end, kind });
    }
  }
  return {
    kind: "place",
    path,
    block,
    blocks: [block, ...others],
    placement: blockPlacement(lines, block),
    ...(threadAlias ? { threadAlias } : {}),
  };
}
