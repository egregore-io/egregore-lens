import { useContext, useEffect, useRef, useState } from "react";
import {
  ArrowUp,
  Check,
  Clock3,
  GripVertical,
  Maximize2,
  Minimize2,
  RotateCcw,
  Trash2,
  X,
} from "lucide-react";
import { isImeComposing, shouldSubmitComposerKey } from "@/ui/design/utils/composerKeys";
import { ReviewCardDragContext } from "./reviewCardDragContext";
import { ReviewAvatar, ReviewButton } from "./ReviewControls";
import type { ReviewNote } from "./reviewTypes";

interface CardProps {
  note: ReviewNote | null;
  number: number;
  ready: boolean;
  workingAgent?: string;
  showPage: boolean;
  missingPageVersion?: number;
  busy: boolean;
  minimized?: boolean;
  autoFocusMinimizedPin?: boolean;
  onAutoFocusMinimizedPinHandled?: () => void;
  onMinimize?: () => void;
  onRestore?: () => void;
  onClose: () => void;
  onReplyDraft: (dirty: boolean) => void;
  onDelete: () => void;
  onResolve: () => void;
  onKeep: () => void;
  onSubmit: (body: string) => Promise<boolean>;
}

export function ReviewNoteCard({
  note,
  number,
  ready,
  workingAgent,
  showPage,
  missingPageVersion,
  busy,
  minimized = false,
  autoFocusMinimizedPin = false,
  onAutoFocusMinimizedPinHandled,
  onMinimize,
  onRestore,
  onClose,
  onReplyDraft,
  onDelete,
  onResolve,
  onKeep,
  onSubmit,
}: CardProps) {
  const dragContext = useContext(ReviewCardDragContext);
  const [body, setBody] = useState("");
  const [field, setField] = useState<
    HTMLInputElement | HTMLTextAreaElement | null
  >(null);
  const history = useRef<HTMLDivElement>(null);
  const restoreButton = useRef<HTMLButtonElement>(null);
  const wasMinimized = useRef(minimized);

  useEffect(() => {
    if (!minimized) field?.focus({ preventScroll: true });
  }, [field, minimized]);

  useEffect(() => {
    if (minimized && (!wasMinimized.current || autoFocusMinimizedPin)) {
      restoreButton.current?.focus({ preventScroll: true });
      if (autoFocusMinimizedPin) onAutoFocusMinimizedPinHandled?.();
    }
    wasMinimized.current = minimized;
  }, [minimized, autoFocusMinimizedPin, onAutoFocusMinimizedPinHandled]);

  useEffect(() => {
    if (!minimized && history.current)
      history.current.scrollTop = history.current.scrollHeight;
  }, [minimized, note?.entries.length]);

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!busy && body.trim() && (await onSubmit(body.trim()))) {
      setBody("");
      if (note) onReplyDraft(false);
    }
  }

  if (minimized) {
    return (
      <button
        ref={restoreButton}
        type="button"
        className="review-note-pin-badge"
        aria-label={"Restore Note " + number}
        title={"Restore Note " + number}
        data-review-minimized-pin={note?.id ?? "draft"}
        onClick={onRestore}
      >
        <span className="review-number">{ready ? "✓" : number}</span>
        <span className="review-pin-badge-label">
          {note ? "Note " + number : "Draft"}
        </span>
        <Maximize2 size={12} aria-hidden="true" />
      </button>
    );
  }

  return (
    <section
      className="review-note-card"
      role="dialog"
      aria-label={"Note " + number}
    >
      <header
        className="review-card-head"
        data-draggable={dragContext?.draggable ? "true" : undefined}
        data-dragging={dragContext?.dragging ? "true" : undefined}
        {...(dragContext?.draggable ? dragContext.handleProps : undefined)}
      >
        {dragContext?.draggable && (
          <GripVertical
            className="review-card-grip"
            size={14}
            aria-hidden="true"
          />
        )}
        <span className="review-number">{number}</span>
        <span className="review-card-meta">
          {note
            ? [
                note.entries[0]?.author,
                "v" + note.version,
                showPage && "page " + note.anchor.page,
              ]
                .filter(Boolean)
                .join(" · ")
            : "New note"}
        </span>
        {note && (
          <ReviewButton
            label={note.resolved ? "Reopen" : "Resolve"}
            title={ready ? "Accept the change" : undefined}
            disabled={busy}
            onClick={onResolve}
            icon={note.resolved ? RotateCcw : Check}
          />
        )}
        <ReviewButton
          label="Delete"
          title={note ? "Delete the note" : "Discard the note"}
          disabled={busy}
          onClick={onDelete}
          icon={Trash2}
        />
        {onMinimize && (
          <ReviewButton
            label="Minimize"
            title="Minimize to pin"
            onClick={onMinimize}
            icon={Minimize2}
          />
        )}
        <ReviewButton
          label="Close"
          title="Close (Esc)"
          onClick={onClose}
          icon={X}
        />
      </header>
      {note ? (
        <>
          <div className="review-card-body" ref={history}>
            {missingPageVersion !== undefined && (
              <div className="review-change">
                <span>
                  Page {note.anchor.page} is not in v{missingPageVersion}.
                </span>
              </div>
            )}
            {workingAgent && (
              <div className="review-change">
                <i className="review-spinner" />
                Waiting for {workingAgent}
              </div>
            )}
            {ready && (
              <div className="review-change">
                <span>Changed in v{note.addressedVersion}.</span>
                <button
                  className="review-action"
                  disabled={busy}
                  onClick={onResolve}
                >
                  Accept
                </button>
              </div>
            )}
            {note.outdated && !ready && !note.resolved && (
              <div className="review-change">
                <Clock3 size={13} />
                <span>
                  Written on v{note.version}. This text changed since.
                </span>
                <button
                  className="review-action"
                  disabled={busy}
                  onClick={onKeep}
                >
                  Still applies
                </button>
              </div>
            )}
            {note.entries.map((entry, index) => (
              <article className="review-entry" key={index}>
                <ReviewAvatar author={entry.author} />
                <div>
                  <small>
                    <strong>{entry.author}</strong>
                    {entry.time && " · " + entry.time}
                  </small>
                  <p>{entry.body}</p>
                </div>
              </article>
            ))}
          </div>
          <form onSubmit={submit} className="review-reply-form">
            <label className="review-reply">
              <input
                ref={setField}
                value={body}
                onChange={(e) => {
                  setBody(e.target.value);
                  onReplyDraft(Boolean(e.target.value));
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && isImeComposing(e)) {
                    e.preventDefault();
                  }
                }}
                aria-label="Reply"
                placeholder="Reply"
                readOnly={busy}
              />
              <button
                type="submit"
                className="review-icon"
                aria-label="Send reply"
                title="Reply"
                disabled={!body.trim() || busy}
              >
                <ArrowUp size={15} />
              </button>
            </label>
          </form>
        </>
      ) : (
        <form onSubmit={submit} className="review-card-body review-draft">
          <textarea
            ref={setField}
            aria-label="What should change, and how?"
            placeholder="What should change, and how?"
            value={body}
            onChange={(e) => setBody(e.target.value)}
            readOnly={busy}
            onKeyDown={(e) => {
              if (shouldSubmitComposerKey(e, "mod-enter")) {
                e.preventDefault();
                e.currentTarget.form?.requestSubmit();
              }
            }}
          />
          <button
            className="review-action is-primary"
            disabled={!body.trim() || busy}
            type="submit"
          >
            Save
          </button>
        </form>
      )}
    </section>
  );
}
