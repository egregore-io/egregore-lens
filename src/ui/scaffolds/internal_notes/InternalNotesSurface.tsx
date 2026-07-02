import { useCallback, useEffect, useState, type KeyboardEvent } from "react";
import {
  ArrowLeft,
  ChevronRight,
  Maximize2,
  Plus,
  RefreshCw,
  Save,
  X,
} from "lucide-react";
import StreamdownMarkdown from "@/ui/features/chat/rendering/StreamdownMarkdown";
import { PanelSurface } from "@/ui/design/patterns";
import {
  Button,
  IconButton,
  SkeletonList,
  Textarea,
} from "@/ui/design/primitives";
import { useScaffoldPortForSurface } from "@/stores/ai/scaffolds";
import { surfaceUserActionError } from "@/stores/userActions";
import {
  consumeNoteOpenRequest,
  useNoteOpenRequest,
} from "@/stores/workbench/notes";
import { requestPaneActivation } from "@/ui/workbench/routing";
import type { PaneContributionRenderProps } from "@/ui/workbench/protocol";
import type { InternalNotesState, NoteBlock } from "@/lib/types";
import "../scaffolds.css";

// Internal notes — pathless markdown blocks the agent uses as a
// scratchpad. Three operations: append (new block), update (replace
// all), remove (delete by id). State exposes a `utilization` percentage
// of the configured token budget.

export function InternalNotesSurface({
  contract,
  pane,
}: Partial<PaneContributionRenderProps>) {
  const scaffolds = useScaffoldPortForSurface(contract, pane, "internal_notes");
  const data = scaffolds.getScaffold("internal_notes");
  // Internal notes ARE the agent's memory — there is no off-model version. The
  // surface only authors/shows memory when a live session-scoped scaffold backs
  // it; with no backing (fresh chat, no session) it is inert, never an authoring
  // box. See internal/specs/2026-06-25-scaffold-surface-contract.md.
  const backed = data != null;
  const state = data?.state as InternalNotesState | undefined;
  const notes = state?.notes ?? [];
  const firstLoad = data?.status === "loading" && notes.length === 0;
  const utilization = state?.utilization ?? 0;
  const [draft, setDraft] = useState("");
  const [selectedNoteId, setSelectedNoteId] = useState<string | null>(null);
  const [editorDraft, setEditorDraft] = useState("");
  const [busy, setBusy] = useState<"append" | "update" | string | null>(null);
  const [pendingOpen, setPendingOpen] = useState<OpenNoteRequest | null>(null);
  const selectedNoteIndex = notes.findIndex(
    (note, index) => noteKey(note, index) === selectedNoteId,
  );
  const selectedNote = selectedNoteIndex >= 0 ? notes[selectedNoteIndex] : null;

  // Pending-open store instead of a window event: requests made before this
  // surface mounts are consumed here on mount, so nothing races the layout.
  const openRequest = useNoteOpenRequest();
  useEffect(() => {
    if (!openRequest) return;
    if (!consumeNoteOpenRequest(openRequest.nonce)) return;
    setPendingOpen({
      content: openRequest.content,
      noteId: openRequest.noteId,
      operation: openRequest.operation,
    });
  }, [openRequest]);

  useEffect(() => {
    if (!pendingOpen) return;
    const key = resolveOpenNote(notes, pendingOpen);
    if (!key) return;
    setSelectedNoteId(key);
    setPendingOpen(null);
  }, [notes, pendingOpen]);

  useEffect(() => {
    setEditorDraft(selectedNote?.content ?? "");
  }, [selectedNote?.content, selectedNoteId]);

  const closeSelectedNote = useCallback(() => {
    setSelectedNoteId(null);
    requestPaneActivation("explorer");
  }, []);

  useEffect(() => {
    if (!selectedNoteId || selectedNote) return;
    closeSelectedNote();
  }, [closeSelectedNote, selectedNote, selectedNoteId]);

  const append = useCallback(async () => {
    const content = draft.trim();
    if (!content || busy) return;
    setBusy("append");
    try {
      await scaffolds.invoke({
        scaffoldType: "internal_notes",
        operation: "append",
        params: { content },
      });
      setDraft("");
    } catch (e) {
      surfaceUserActionError(e, {
        area: "internal-notes",
        action: "note.append",
        message: "Could not add note.",
      });
    } finally {
      setBusy(null);
    }
  }, [scaffolds, draft, busy]);

  const remove = useCallback(
    async (id: string) => {
      if (!id || busy) return;
      setBusy(id);
      try {
        await scaffolds.invoke({
          scaffoldType: "internal_notes",
          operation: "remove",
          params: { id },
        });
      } catch (e) {
        surfaceUserActionError(e, {
          area: "internal-notes",
          action: "note.remove",
          details: { noteId: id },
          message: "Could not remove note.",
        });
      } finally {
        setBusy(null);
      }
    },
    [scaffolds, busy],
  );

  const saveSelected = useCallback(async () => {
    if (!selectedNote?.id || busy) return;
    const content = editorDraft.trim();
    if (!content) return;
    setBusy("update");
    try {
      await scaffolds.invoke({
        scaffoldType: "internal_notes",
        operation: "update_note",
        params: {
          id: selectedNote.id,
          content,
        },
      });
    } catch (e) {
      surfaceUserActionError(e, {
        area: "internal-notes",
        action: "note.update",
        details: { noteId: selectedNote.id },
        message: "Could not save note.",
      });
    } finally {
      setBusy(null);
    }
  }, [scaffolds, busy, editorDraft, selectedNote?.id]);

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      append();
    }
  };

  return (
    <PanelSurface>
      <div className="lens-scaffold-header">
        {selectedNote && (
          <IconButton
            type="button"
            onClick={closeSelectedNote}
            variant="ghost"
            size="icon-xs"
            className="lens-scaffold-header-back"
            title="Back to notes"
            aria-label="Back to notes"
          >
            <ArrowLeft className="lens-scaffold-oversee-glyph" />
          </IconButton>
        )}
        <span className="lens-scaffold-header-title">
          {selectedNote ? previewLine(selectedNote.content ?? "") || "Note" : "Notes"}
        </span>
        {notes.length > 0 && (
          <span className="lens-scaffold-header-count">
            {notes.length} block{notes.length === 1 ? "" : "s"}
          </span>
        )}
        <div className="u-flex-1" />
        {backed && <UtilizationPill pct={utilization} />}
      </div>

      {!backed ? (
        <div className="lens-scaffold-notes-body">
          <div className="lens-scaffold-notes-empty">
            <span>No agent memory yet.</span>
            <span>
              Internal notes are the agent's working memory. They appear here
              once a chat session is running.
            </span>
          </div>
        </div>
      ) : selectedNote ? (
        <>
          <div className="lens-scaffold-editor-body">
            <Textarea
              value={editorDraft}
              onChange={(event) => setEditorDraft(event.target.value)}
              className="lens-scaffold-editor-textarea"
              spellCheck={false}
            />
          </div>
          <div className="lens-scaffold-footer-end">
            <Button
              type="button"
              onClick={closeSelectedNote}
              variant="ghost"
              size="sm"
              className="lens-scaffold-footer-back"
            >
              Back
            </Button>
            <Button
              type="button"
              onClick={saveSelected}
              disabled={
                !selectedNote.id ||
                !editorDraft.trim() ||
                editorDraft === (selectedNote.content ?? "") ||
                busy === "update"
              }
              variant="secondary"
              size="sm"
              className="lens-scaffold-footer-save"
            >
              {busy === "update" ? (
                <RefreshCw className="lens-scaffold-spin" />
              ) : (
                <Save className="lens-scaffold-glyph-xs" />
              )}
              Save
            </Button>
          </div>
        </>
      ) : (
        <>
          <div className="lens-scaffold-notes-body">
            {firstLoad ? (
              <SkeletonList rows={4} leading rowHeight={56} />
            ) : notes.length === 0 ? (
              <div className="lens-scaffold-notes-empty">
                <span>No notes yet.</span>
                <span>The agent appends scratch text here as it thinks.</span>
              </div>
            ) : (
              <div className="lens-scaffold-note-list">
                {notes.map((note, i) => (
                  <NoteCard
                    key={note.id ?? `note-${i}`}
                    note={note}
                    onOpen={() => setSelectedNoteId(noteKey(note, i))}
                    onRemove={note.id ? () => remove(note.id!) : undefined}
                    removing={!!note.id && busy === note.id}
                  />
                ))}
              </div>
            )}
          </div>

          <div className="lens-scaffold-draft-footer">
            <Textarea
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={onKey}
              rows={2}
              placeholder="Append a note · ⌘/Ctrl + Enter"
              className="lens-scaffold-draft-textarea"
            />
            <div className="lens-scaffold-draft-actions">
              <Button
                type="button"
                onClick={append}
                disabled={!draft.trim() || !!busy}
                title="Append a new note"
                variant="secondary"
                size="xs"
                className="lens-scaffold-append-btn"
              >
                {busy === "append" ? (
                  <RefreshCw className="lens-scaffold-spin" />
                ) : (
                  <Plus className="lens-scaffold-glyph-xs" />
                )}
                <span>Append</span>
              </Button>
            </div>
          </div>
        </>
      )}
    </PanelSurface>
  );
}

function NoteCard({
  note,
  onOpen,
  onRemove,
  removing,
}: {
  note: NoteBlock;
  onOpen?: () => void;
  onRemove?: () => void;
  removing?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const content = note.content ?? "";
  const opTone = note.operation_type === "update" ? "update" : "default";
  // Single-line preview for the collapsed state. Strips markdown syntax
  // crudely so the preview reads as plain text.
  const preview = previewLine(content);

  return (
    <div className="lens-scaffold-note-card">
      <div
        role="button"
        tabIndex={0}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            setOpen((v) => !v);
          }
        }}
        className="lens-scaffold-note-header"
      >
        <ChevronRight
          className="lens-scaffold-note-caret"
          data-open={open ? "true" : "false"}
        />
        {note.operation_type && (
          <span
            className="lens-scaffold-note-op"
            data-tone={opTone}
          >
            {note.operation_type}
          </span>
        )}
        <span className="lens-scaffold-note-preview">
          {preview || <span className="lens-scaffold-note-preview-empty">empty note</span>}
        </span>
        <span className="lens-scaffold-note-meta">
          {note.turn != null && <span>turn {note.turn}</span>}
          {note.timestamp && (
            <span title={note.timestamp}>{formatRelative(note.timestamp)}</span>
          )}
        </span>
        {onOpen && (
          <IconButton
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onOpen();
            }}
            title="Open note"
            aria-label="Open note"
            variant="ghost"
            size="icon-xs"
            className="lens-scaffold-note-action"
          >
            <Maximize2 className="lens-scaffold-glyph-xs" />
          </IconButton>
        )}
        {onRemove && (
          <IconButton
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onRemove();
            }}
            disabled={removing}
            title="Delete note"
            aria-label="Delete note"
            variant="ghost"
            size="icon-xs"
            className="lens-scaffold-note-action"
          >
            <X className="lens-scaffold-glyph-xs" />
          </IconButton>
        )}
      </div>
      {open && (
        <div className="lens-scaffold-note-body">
          <div className="lens-scaffold-note-markdown markdown-body">
            <StreamdownMarkdown content={content} />
          </div>
        </div>
      )}
    </div>
  );
}

interface OpenNoteRequest {
  noteId?: string;
  content?: string;
  operation?: string;
}

function noteKey(note: NoteBlock, index: number): string {
  return note.id ?? `note-${index}`;
}

function resolveOpenNote(
  notes: NoteBlock[],
  request: OpenNoteRequest,
): string | null {
  const noteId = request.noteId?.trim();
  if (noteId) {
    const index = notes.findIndex(
      (note, i) => noteKey(note, i) === noteId || note.id === noteId,
    );
    if (index >= 0) return noteKey(notes[index], index);
    // An explicit target that isn't loaded (yet): wait for the notes to
    // arrive rather than guessing — falling through used to open an
    // unrelated first/last note for stale ids.
    if (!normalizeNoteText(request.content ?? "")) return null;
  }

  const needle = normalizeNoteText(request.content ?? "");
  if (needle) {
    for (let i = notes.length - 1; i >= 0; i -= 1) {
      const haystack = normalizeNoteText(notes[i]?.content ?? "");
      if (haystack === needle) return noteKey(notes[i], i);
    }
    for (let i = notes.length - 1; i >= 0; i -= 1) {
      const haystack = normalizeNoteText(notes[i]?.content ?? "");
      if (haystack && (haystack.includes(needle) || needle.includes(haystack))) {
        return noteKey(notes[i], i);
      }
    }
    return null;
  }

  if (notes.length === 0) return null;
  const index = request.operation === "update" ? 0 : notes.length - 1;
  return noteKey(notes[index], index);
}

function normalizeNoteText(content: string): string {
  return content.replace(/\s+/g, " ").trim();
}

// Strip the loudest markdown syntax for a one-line preview. Not exact,
// just enough that the collapsed row reads as text instead of `# h1`.
function previewLine(content: string): string {
  const first = content.split(/\r?\n/).find((l) => l.trim().length > 0) ?? "";
  return first
    .replace(/^#{1,6}\s+/, "")
    .replace(/^[-*+]\s+/, "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .trim();
}

// Utilization is a percent of the configured token budget. Uses the
// same tone palette as the subscription ring so users learn one color
// language.
function UtilizationPill({ pct }: { pct: number }) {
  const tone = pct >= 90 ? "danger" : pct >= 60 ? "warn" : "good";
  return (
    <span
      title={`Notes context utilization · ${pct.toFixed(1)}%`}
      className="lens-scaffold-utilization"
      data-tone={tone}
    >
      {pct.toFixed(0)}%
    </span>
  );
}

function formatRelative(iso: string): string {
  try {
    const t = new Date(iso).getTime();
    if (!Number.isFinite(t)) return iso;
    const diff = Date.now() - t;
    if (diff < 60_000) return "now";
    if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
    if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h`;
    if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)}d`;
    return new Date(t).toLocaleDateString();
  } catch {
    return iso;
  }
}
