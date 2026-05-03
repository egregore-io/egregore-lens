// NoteViewer — sibling of FileViewer for the editor area. Renders a
// note's content as markdown when an `note:<id>` tab is active.
// Same outer layout as FileViewer (header bar + scrollable body) so the
// editor area looks visually consistent regardless of whether you're
// looking at a file or a note.

import { memo } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import "highlight.js/styles/github-dark.css";
import type { NoteBlock } from "../lib/types";

interface Props {
  note: NoteBlock;
  // Title shown in the file-viewer-style header bar. Defaults to a
  // derived first-line summary if not provided.
  title?: string;
}

function NoteViewerImpl({ note, title }: Props) {
  const content = note.content ?? "";
  const derivedTitle =
    title ??
    content.split("\n").find((l) => l.trim())?.trim().slice(0, 80) ??
    "(empty note)";

  return (
    <div className="file-viewer">
      <div className="file-viewer-bar">
        <span className="file-viewer-icon" aria-hidden>📝</span>
        <span className="file-viewer-path">{derivedTitle}</span>
        <span className="file-viewer-meta">
          {note.timestamp && <span className="mono">{note.timestamp.slice(0, 19).replace("T", " ")}</span>}
          {note.turn != null && <span>turn {note.turn}</span>}
        </span>
      </div>
      <div className="file-viewer-body markdown-body" style={{ padding: "var(--s-5, 16px)" }}>
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          rehypePlugins={[rehypeHighlight]}
        >
          {content}
        </ReactMarkdown>
      </div>
    </div>
  );
}

export const NoteViewer = memo(NoteViewerImpl);
