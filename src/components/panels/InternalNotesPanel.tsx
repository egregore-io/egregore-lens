// InternalNotes body — notebook stack + a writeable input the user uses
// to add notes the LLM will read on its next turn.
//
// Notes render as markdown (the agent often writes structured notes —
// headings, lists, code blocks — and rendering them as raw text loses
// all of that). Each card is clickable: when an `onOpenInEditor`
// callback is wired, clicking opens the note as an editor tab using
// the `note:<id>` URI scheme — same tab system as files, just with a
// different prefix the editor area uses to dispatch its viewer.

import { useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import "highlight.js/styles/github-dark.css";
import type { InternalNotesState, NoteBlock } from "../../lib/types";
import type { InvokeFn } from "./index";

interface Props {
  summary: string;
  state: InternalNotesState;
  onInvoke?: InvokeFn;
  // Same shape as FileManagerPanel.onOpenInEditor — when wired, a note
  // card click opens it as an editor tab. The id is `note:<noteId>`
  // so the editor area can distinguish from a file path.
  onOpenInEditor?: (id: string) => void;
}

export function InternalNotesPanel({ state, onInvoke, onOpenInEditor }: Props) {
  const notes = state.notes || [];
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [previewIdx, setPreviewIdx] = useState<number | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);

  const submit = async () => {
    if (!onInvoke || busy) return;
    const content = draft.trim();
    if (!content) return;
    setBusy(true);
    setDraft("");
    try {
      await onInvoke("internal_notes", "append", { content });
    } finally {
      setBusy(false);
    }
  };

  // Remove a single note via the scaffold's `remove(id)` operation.
  // The op is in `DEFAULT_DISABLED_OPERATIONS` on the Python side so
  // the LLM never sees it as a tool — but `invoke_scaffold` calls the
  // method directly, which is the user-only path Lens takes here.
  const remove = async (id: string) => {
    if (!onInvoke || removingId) return;
    setRemovingId(id);
    try {
      await onInvoke("internal_notes", "remove", { id });
    } finally {
      setRemovingId(null);
    }
  };

  return (
    <div className="notes">
      {notes.length === 0 ? (
        <div className="muted">No notes yet.</div>
      ) : (
        <div className="notes-stack">
          {notes.map((note, i) => (
            <NoteCard
              key={note.id ?? i}
              note={note}
              index={i}
              isPreviewing={previewIdx === i}
              onTogglePreview={() =>
                setPreviewIdx((cur) => (cur === i ? null : i))
              }
              onOpen={
                onOpenInEditor && note.id
                  ? () => onOpenInEditor(`note:${note.id}`)
                  : undefined
              }
              onRemove={
                onInvoke && note.id ? () => remove(note.id!) : undefined
              }
              isRemoving={removingId === note.id}
            />
          ))}
        </div>
      )}

      {onInvoke && (
        <form
          className="notes-input-row"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <textarea
            className="notes-input"
            placeholder="Write a note for the agent…"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                submit();
              }
            }}
            disabled={busy}
            rows={2}
          />
          <button type="submit" disabled={busy || !draft.trim()}>
            Add note
          </button>
        </form>
      )}
    </div>
  );
}

function NoteCard({
  note,
  index,
  isPreviewing,
  onTogglePreview,
  onOpen,
  onRemove,
  isRemoving,
}: {
  note: NoteBlock;
  index: number;
  isPreviewing: boolean;
  onTogglePreview: () => void;
  onOpen?: () => void;
  onRemove?: () => void;
  isRemoving?: boolean;
}) {
  const content = note.content ?? "";
  // Title = first non-empty line (trimmed, capped). Falls back to a
  // synthetic "Note N" so empty/whitespace-only notes still get a tab
  // label. Helps identify notes without expanding each one.
  const title =
    content.split("\n").find((l) => l.trim())?.trim().slice(0, 60) ||
    `Note ${index + 1}`;

  return (
    <article className="note-card">
      <div className="note-head">
        <button
          type="button"
          className="note-title"
          onClick={onTogglePreview}
          title={isPreviewing ? "Collapse" : "Expand inline preview"}
        >
          <span className="note-title-glyph" aria-hidden>
            {isPreviewing ? "▾" : "▸"}
          </span>
          <span className="note-title-text">{title}</span>
        </button>
        {onOpen && (
          <button
            type="button"
            className="note-open"
            onClick={onOpen}
            title="Open as editor tab"
            aria-label="Open as editor tab"
          >
            ↗
          </button>
        )}
        {onRemove && (
          <button
            type="button"
            className="note-remove"
            onClick={onRemove}
            disabled={isRemoving}
            title="Remove note"
            aria-label="Remove note"
          >
            ×
          </button>
        )}
      </div>
      {isPreviewing && (
        <div className="note-body markdown-body">
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            rehypePlugins={[rehypeHighlight]}
          >
            {content}
          </ReactMarkdown>
        </div>
      )}
      <div className="note-meta">
        <span>{note.operation_type}</span>
        {note.turn != null && <span>turn {note.turn}</span>}
        {note.timestamp && (
          <span className="mono">{note.timestamp.slice(11, 19)}</span>
        )}
      </div>
    </article>
  );
}
