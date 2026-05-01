// InternalNotes body — notebook stack + a writeable input the user uses
// to add notes the LLM will read on its next turn.

import { useState } from "react";
import type { InternalNotesState, NoteBlock } from "../../lib/types";
import type { InvokeFn } from "./index";

interface Props {
  summary: string;
  state: InternalNotesState;
  onInvoke?: InvokeFn;
}

export function InternalNotesPanel({ state, onInvoke }: Props) {
  const notes = state.notes || [];
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);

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

  return (
    <div className="notes">
      {notes.length === 0 ? (
        <div className="muted">No notes yet.</div>
      ) : (
        <div className="notes-stack">
          {notes.map((note, i) => (
            <NoteCard key={i} note={note} />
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

function NoteCard({ note }: { note: NoteBlock }) {
  return (
    <article className="note-card">
      <div className="note-body">{note.content}</div>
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
