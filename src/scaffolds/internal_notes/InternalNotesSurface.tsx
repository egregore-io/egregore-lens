import { useCallback, useState, type KeyboardEvent } from "react";
import { ChevronRight, Plus, RefreshCw, X } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeHighlight from "rehype-highlight";
import rehypeKatex from "rehype-katex";
import { PanelSurface } from "@/shell/PanelSurface";
import { useScaffold, useWorkspace } from "@/workspace/WorkspaceProvider";
import type { InternalNotesState, NoteBlock } from "@/lib/types";

// Internal notes — pathless markdown blocks the agent uses as a
// scratchpad. Three operations: append (new block), update (replace
// all), remove (delete by id). State exposes a `utilization` percentage
// of the configured token budget.

export function InternalNotesSurface() {
  const data = useScaffold("internal_notes");
  const { actions } = useWorkspace();
  const state = data?.state as InternalNotesState | undefined;
  const notes = state?.notes ?? [];
  const utilization = state?.utilization ?? 0;
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState<"append" | "update" | string | null>(null);

  const append = useCallback(async () => {
    const content = draft.trim();
    if (!content || busy) return;
    setBusy("append");
    try {
      await actions.invokeScaffold("internal_notes", "append", { content });
      setDraft("");
    } catch (e) {
      console.error("internal_notes.append failed", e);
    } finally {
      setBusy(null);
    }
  }, [actions, draft, busy]);

  const remove = useCallback(
    async (id: string) => {
      if (!id || busy) return;
      setBusy(id);
      try {
        await actions.invokeScaffold("internal_notes", "remove", { id });
      } catch (e) {
        console.error("internal_notes.remove failed", e);
      } finally {
        setBusy(null);
      }
    },
    [actions, busy],
  );

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      append();
    }
  };

  return (
    <PanelSurface>
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border px-3 text-xs">
        <span className="font-medium">Notes</span>
        {notes.length > 0 && (
          <span className="text-muted-foreground">
            {notes.length} block{notes.length === 1 ? "" : "s"}
          </span>
        )}
        <div className="flex-1" />
        <UtilizationPill pct={utilization} />
      </div>

      <div className="min-h-0 flex-1 overflow-auto px-3 py-3">
        {notes.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center gap-1 text-center text-xs text-muted-foreground">
            <span>No notes yet.</span>
            <span>The agent appends scratch text here as it thinks.</span>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            {notes.map((note, i) => (
              <NoteCard
                key={note.id ?? `note-${i}`}
                note={note}
                onRemove={
                  note.id ? () => remove(note.id!) : undefined
                }
                removing={!!note.id && busy === note.id}
              />
            ))}
          </div>
        )}
      </div>

      <div className="flex shrink-0 flex-col gap-1.5 border-t border-border px-3 py-2">
        <textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKey}
          rows={2}
          placeholder="Append a note · ⌘/Ctrl + Enter"
          className="min-h-[2.5rem] resize-none rounded-md border border-border bg-card px-2 py-1 text-xs leading-snug text-foreground outline-none placeholder:text-muted-foreground focus:border-border focus:ring-0"
        />
        <div className="flex items-center justify-end gap-1.5">
          <button
            type="button"
            onClick={append}
            disabled={!draft.trim() || !!busy}
            title="Append a new note"
            className="flex h-6 items-center gap-1 rounded-md bg-secondary px-2 text-[11px] text-foreground hover:bg-secondary/80 disabled:opacity-40"
          >
            {busy === "append" ? (
              <RefreshCw className="size-3 animate-spin" />
            ) : (
              <Plus className="size-3" />
            )}
            <span>Append</span>
          </button>
        </div>
      </div>
    </PanelSurface>
  );
}

function NoteCard({
  note,
  onRemove,
  removing,
}: {
  note: NoteBlock;
  onRemove?: () => void;
  removing?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const content = note.content ?? "";
  const opTone =
    note.operation_type === "update"
      ? "text-amber-400/80"
      : "text-muted-foreground";
  // Single-line preview for the collapsed state. Strips markdown syntax
  // crudely so the preview reads as plain text.
  const preview = previewLine(content);

  return (
    <div className="group flex flex-col rounded-md border border-border/60 bg-card/40 text-xs">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex min-w-0 items-center gap-2 px-2.5 py-1.5 text-left hover:bg-accent/30"
      >
        <ChevronRight
          className={`size-3 shrink-0 text-muted-foreground transition-transform ${
            open ? "rotate-90" : ""
          }`}
        />
        {note.operation_type && (
          <span
            className={`shrink-0 text-[10px] uppercase tracking-wider ${opTone}`}
          >
            {note.operation_type}
          </span>
        )}
        <span className="min-w-0 flex-1 truncate text-foreground">
          {preview || <span className="text-muted-foreground italic">empty note</span>}
        </span>
        <span className="flex shrink-0 items-center gap-2 text-[10px] text-muted-foreground">
          {note.turn != null && <span>turn {note.turn}</span>}
          {note.timestamp && (
            <span title={note.timestamp}>{formatRelative(note.timestamp)}</span>
          )}
        </span>
        {onRemove && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onRemove();
            }}
            disabled={removing}
            title="Delete note"
            aria-label="Delete note"
            className="flex size-4 shrink-0 items-center justify-center rounded opacity-0 transition-opacity hover:bg-background/60 group-hover:opacity-100 disabled:cursor-not-allowed"
          >
            <X className="size-3" />
          </button>
        )}
      </button>
      {open && (
        <div className="border-t border-border/40 px-3 py-2.5">
          <div className="markdown-body max-h-96 overflow-auto text-xs leading-relaxed">
            <ReactMarkdown
              remarkPlugins={[remarkGfm, remarkMath]}
              rehypePlugins={[rehypeKatex, rehypeHighlight]}
            >
              {content}
            </ReactMarkdown>
          </div>
        </div>
      )}
    </div>
  );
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
  const tone =
    pct >= 90 ? "text-[#c25555]" : pct >= 60 ? "text-[#c9a35a]" : "text-[#6b9b6b]";
  return (
    <span
      title={`Notes context utilization · ${pct.toFixed(1)}%`}
      className={`rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] ${tone}`}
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
