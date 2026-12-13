import { useCallback, useContext, useEffect, useRef, useState } from "react";
import {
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
import {
  MentionText,
  useCommentMentions,
  type CommentMentionControl,
  type MentionFieldElement,
} from "@/ui/features/comments/CommentMentions";
import { ReviewCardDragContext } from "./reviewCardDragContext";
import { ReviewAvatar, ReviewButton } from "./ReviewControls";
import { ReviewScreenshotToggle } from "./ReviewScreenshotToggle";
import type { ReviewNote, ReviewSendOptions } from "./reviewTypes";

interface CardProps {
  note: ReviewNote | null;
  number: number;
  ready: boolean;
  workingAgent?: string;
  showPage: boolean;
  missingPageVersion?: number;
  busy: boolean;
  minimized?: boolean;
  inline?: boolean;
  /** On phones, reading a saved thread must not open the keyboard. */
  focusThread?: boolean;
  value?: string;
  onValueChange?: (body: string) => void;
  mentions?: CommentMentionControl | null;
  mentionHint?: string;
  autoFocusMinimizedPin?: boolean;
  onAutoFocusMinimizedPinHandled?: () => void;
  onMinimize?: () => void;
  onRestore?: () => void;
  onClose: () => void;
  onReplyDraft: (dirty: boolean) => void;
  onDelete: () => void;
  onResolve: () => void;
  onKeep: () => void;
  /** T-1035c: show the "Include screenshot" camera beside this box's send control. */
  screenshotOption?: boolean;
  onSubmit: (body: string, options: ReviewSendOptions) => Promise<boolean>;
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
  inline = false,
  focusThread = false,
  value,
  onValueChange,
  mentions,
  mentionHint,
  autoFocusMinimizedPin = false,
  onAutoFocusMinimizedPinHandled,
  onMinimize,
  onRestore,
  onClose,
  onReplyDraft,
  onDelete,
  onResolve,
  onKeep,
  screenshotOption = false,
  onSubmit,
}: CardProps) {
  const dragContext = useContext(ReviewCardDragContext);
  const [localBody, setLocalBody] = useState("");
  // One send, one choice: off by default and off again after each send.
  const [includeScreenshot, setIncludeScreenshot] = useState(false);
  const body = value ?? localBody;
  const setBodyValue = useCallback(
    (next: string) => {
      if (value === undefined) setLocalBody(next);
      onValueChange?.(next);
    },
    [onValueChange, value],
  );
  const [field, setField] = useState<MentionFieldElement | null>(null);
  const fieldRef = useRef<MentionFieldElement | null>(null);
  const assignField = useCallback((el: MentionFieldElement | null) => {
    fieldRef.current = el;
    setField(el);
  }, []);
  const history = useRef<HTMLDivElement>(null);
  const restoreButton = useRef<HTMLButtonElement>(null);
  const wasMinimized = useRef(minimized);

  const mentionsUi = useCommentMentions({
    control: mentions,
    value: body,
    disabled: busy,
    onChange: (next) => {
      if (busy) return;
      setBodyValue(next);
      if (note) onReplyDraft(Boolean(next));
    },
    fieldRef,
  });

  const thread = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!minimized) (focusThread ? thread.current : field)?.focus({ preventScroll: true });
  }, [field, minimized, focusThread]);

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
    if (busy) return;
    const trimmed = body.trim();
    if (!trimmed) return;
    const options = { includeScreenshot: screenshotOption && includeScreenshot };
    if (await onSubmit(trimmed, options)) {
      setBodyValue("");
      setIncludeScreenshot(false);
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

  const screenshotToggle = screenshotOption ? (
    <ReviewScreenshotToggle
      on={includeScreenshot}
      scope="note"
      disabled={busy}
      onToggle={() => setIncludeScreenshot((on) => !on)}
    />
  ) : null;
  // T-1035 slice 1: Save never sends, so every saved note says whether it has gone yet.
  const showNotSentYet = Boolean(note && !note.resolved && note.state === "unsent");
  const showSent = Boolean(note && !note.resolved && note.state === "sent");

  return (
    <section
      className="review-note-card"
      ref={thread}
      tabIndex={focusThread ? -1 : undefined}
      data-inline={inline ? "true" : undefined}
      role={inline ? undefined : "dialog"}
      aria-label={"Note " + number}
    >
      <header
        className="review-card-head"
        data-draggable={!inline && dragContext?.draggable ? "true" : undefined}
        data-dragging={!inline && dragContext?.dragging ? "true" : undefined}
        {...(!inline && dragContext?.draggable ? dragContext.handleProps : undefined)}
      >
        {!inline && dragContext?.draggable && (
          <GripVertical
            className="review-card-grip"
            size={14}
            aria-hidden="true"
          />
        )}
        {(!inline || !note) && <span className="review-number">{number}</span>}
        <span className="review-card-meta">
          {note
            ? [
                // T-1035 r1.1: the version, as the mock-up's card head; the author is on each entry.
                "v" + note.version,
                showPage && "page " + note.anchor.page,
              ]
                .filter(Boolean)
                .join(" · ")
            : "New note"}
        </span>
        {showNotSentYet && (
          <span
            className="review-not-sent-badge"
            title="Saved here, not sent yet. Send it from the Send control on the page."
          >
            Not sent yet
          </span>
        )}
        {showSent && (
          <span className="review-sent-badge" title="Sent to the agent">
            <Check size={10} aria-hidden="true" />
            Sent
          </span>
        )}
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
        {!inline && onMinimize && (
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
                <ReviewAvatar
                  author={entry.author}
                  authorType={entry.authorType}
                />
                <div>
                  <small>
                    <strong>{entry.author}</strong>
                    {entry.time && " · " + entry.time}
                  </small>
                  <p>
                    <MentionText text={entry.body} candidates={mentions?.candidates ?? []} />
                  </p>
                </div>
              </article>
            ))}
          </div>
          <form onSubmit={submit} className="review-reply-form">
            <label className="review-reply">
              {mentionsUi.list(
                <input
                  ref={assignField}
                  value={body}
                  {...mentionsUi.fieldProps}
                  onChange={(e) => {
                    if (busy) return;
                    setBodyValue(e.target.value);
                    onReplyDraft(Boolean(e.target.value));
                    mentionsUi.handleChange(e);
                  }}
                  onKeyDown={(e) => {
                    if (mentionsUi.handleKeyDown(e)) return;
                    if (e.key === "Enter" && isImeComposing(e)) {
                      e.preventDefault();
                    }
                  }}
                  aria-label="Reply"
                  placeholder="Reply"
                  title={mentionHint}
                  readOnly={busy}
                />,
              )}
              {mentionsUi.button}
              {screenshotToggle}
              <button
                type="submit"
                className="review-action is-primary review-save-reply"
                aria-label="Save reply"
                title="Save the reply. Send it from the Send control on the page."
                disabled={!body.trim() || busy}
              >
                Save
              </button>
            </label>
            {mentionsUi.status}
          </form>
        </>
      ) : (
        <form onSubmit={submit} className="review-card-body review-draft">
          {mentionsUi.list(
            <textarea
              ref={assignField}
              aria-label="What should change, and how?"
              placeholder="What should change, and how?"
              title={mentionHint}
              value={body}
              {...mentionsUi.fieldProps}
              onChange={(e) => {
                if (busy) return;
                setBodyValue(e.target.value);
                mentionsUi.handleChange(e);
              }}
              readOnly={busy}
              onKeyDown={(e) => {
                if (mentionsUi.handleKeyDown(e)) return;
                if (shouldSubmitComposerKey(e, "mod-enter")) {
                  e.preventDefault();
                  e.currentTarget.form?.requestSubmit();
                }
              }}
            />,
          )}
          {mentionsUi.status}
          <div className="review-draft-foot">
            {mentionsUi.button}
            <span className="review-spacer" />
            {screenshotToggle}
            <button
              className="review-action is-primary"
              disabled={!body.trim() || busy}
              type="submit"
            >
              Save
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
