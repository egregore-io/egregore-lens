import { useContext, useEffect, useRef, useState } from "react";
import {
  Check,
  Clock3,
  GripVertical,
  Maximize2,
  Minimize2, PanelRight,
  RotateCcw,
  Trash2,
  X,
} from "lucide-react";
import type { AttachmentRef } from "@/ports/attachments/AttachmentStore";
import { useRuntimeCommentsPort } from "@/ports/comments/runtimeCommentsPort";
import type { CommentMentionControl } from "@/ui/features/comments/CommentMentions";
import { DiscussionBox, DiscussionEntries, useDiscussionDraft } from "@/ui/features/comments/Discussion";
import { ResolveChoice, UnsentNote } from "@/ui/features/comments/UnsentComments";
import { reviewStartsWithMention } from "./reviewMentions";
import { ReviewCardDragContext } from "./reviewCardDragContext";
import { ReviewButton } from "./ReviewControls";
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
  /** Puts it into the column beside the page. */
  onDock?: () => void;
  onRestore?: () => void;
  onClose: () => void;
  /** Something is written, or no longer. */
  onReplyDraft?: (dirty: boolean) => void;
  onDelete: () => void;
  onResolve: () => void;
  /** Sends what waits here and then resolves it. Why it did not work comes back as `error`. */
  onSendAndResolve?: () => void;
  /** Why nothing can be sent now. */
  sendBlocked?: string;
  onKeep?: () => void;
  /** Why it was not saved or sent. */
  error?: string | null;
  onSendAgain?: () => void;
  /** c: show the "Include screenshot" camera beside this box's send control. */
  screenshotOption?: boolean;
  /** Where the new note is being written: what is added to it stays there. */
  draftPlace: string;
  onSubmit: (body: string, options: ReviewSendOptions, files: readonly AttachmentRef[]) => Promise<boolean>;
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
  onDock,
  onRestore,
  onClose,
  onReplyDraft,
  onDelete,
  onResolve: resolve,
  onSendAndResolve,
  sendBlocked,
  onKeep,
  error,
  onSendAgain,
  screenshotOption = false,
  draftPlace,
  onSubmit,
}: CardProps) {
  const dragContext = useContext(ReviewCardDragContext);
  // One send, one choice: off by default and off again after each send.
  const [includeScreenshot, setIncludeScreenshot] = useState(false);
  const [asking, setAsking] = useState(false);
  const port = useRuntimeCommentsPort();
  const draftKey = note?.id ?? `new|${draftPlace}`;
  const kept = useDiscussionDraft(port, draftKey);
  const body = value ?? kept.text;
  const setBodyValue = (next: string) => {
    // The card goes when the note is saved: what came in meanwhile would go with it.
    if (busy && next) return;
    if (value === undefined) kept.setText(next);
    onValueChange?.(next);
    if (note) onReplyDraft?.(Boolean(next));
  };
  const history = useRef<HTMLDivElement>(null);
  const restoreButton = useRef<HTMLButtonElement>(null);
  const wasMinimized = useRef(minimized);

  const thread = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!minimized && focusThread) thread.current?.focus({ preventScroll: true });
  }, [minimized, focusThread]);

  useEffect(() => {
    if (minimized && (!wasMinimized.current || autoFocusMinimizedPin)) {
      restoreButton.current?.focus({ preventScroll: true });
      if (autoFocusMinimizedPin) onAutoFocusMinimizedPinHandled?.();
    }
    wasMinimized.current = minimized;
  }, [minimized, autoFocusMinimizedPin, onAutoFocusMinimizedPinHandled]);

  useEffect(() => {
    const list = history.current;
    if (minimized || !list) return;
    // The newest stays in sight while the texts and pictures above it take their place, until the person scrolls.
    const follow = () => { list.scrollTop = list.scrollHeight; };
    follow();
    if (typeof ResizeObserver === "undefined") return;
    const sizes = new ResizeObserver(follow);
    for (const part of list.children) sizes.observe(part);
    const stop = () => sizes.disconnect();
    list.addEventListener("wheel", stop, { once: true, passive: true });
    list.addEventListener("pointerdown", stop, { once: true });
    return () => {
      stop();
      list.removeEventListener("wheel", stop);
      list.removeEventListener("pointerdown", stop);
    };
  }, [minimized, note?.entries.length]);

  async function save(text: string, files: readonly AttachmentRef[]) {
    if (!await onSubmit(text, { includeScreenshot: screenshotOption && includeScreenshot }, files)) return false;
    setIncludeScreenshot(false);
    return true;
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
  // slice 1: Save never sends, so every saved note says whether it has gone yet: under each comment that has not.
  const waits = note?.unsent?.length ?? 0;
  const showNotSentYet = Boolean(note && !note.resolved && note.state === "unsent" && !waits);
  const offersAgain = Boolean(onSendAgain && note?.resend && !ready && !note.resolved);
  const showSent = Boolean(note && !note.resolved && note.state === "sent" && !waits);
  const comments = note?.entries.map(({ comment }) => comment) ?? [];
  const left = note?.resolved ? 0 : waits;
  const asks = asking && left > 0;
  const onResolve = () => {
    if (left && onSendAndResolve) setAsking(!asks);
    else resolve();
  };

  const box = (<>
    {error && !asks ? <p className="review-card-error" role="alert">{error}</p> : null}
    <DiscussionBox
      port={port}
      draft={{ ...kept, text: body, setText: setBodyValue, settle: (text, files) => {
        kept.settle(text, files);
        setBodyValue("");
      } }}
      draftKey={draftKey}
      label={note ? "Reply" : "What should change, and how?"}
      placeholder={note ? "Reply" : "What should change, and how?"}
      saveText="Save"
      saveTitle={note ? "Save reply" : "Save"}
      saveHint={mentionHint}
      busy={busy}
      mentions={mentions?.owner && reviewStartsWithMention(body, mentions) ? { ...mentions, owner: null } : mentions}
      focused={!minimized && !focusThread}
      lead={screenshotToggle}
      onSave={save}
    />
  </>);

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
                // the version, as the mock-up's card head; the author is on each entry.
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
          onClick={() => {
            if (!note) kept.setFiles(() => []);
            onDelete();
          }}
          icon={Trash2}
        />
        {!inline && onDock && (
          <ReviewButton
            label="Dock"
            title="Beside the page, with the other comments"
            onClick={onDock}
            icon={PanelRight}
          />
        )}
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
            {offersAgain && (
              <div className="review-change">
                <span>The returned version was not taken.</span>
                <button
                  className="review-action"
                  disabled={busy}
                  onClick={onSendAgain}
                >
                  Send again
                </button>
              </div>
            )}
            {note.outdated && !offersAgain && !ready && !note.resolved && (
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
            <DiscussionEntries entries={comments} projectId={note.projectId ?? null} port={port} people={mentions?.candidates}
              delivery={(entry) => <UnsentNote entry={entry} unsent={note.unsent} />} />
          </div>
          {asks ? <ResolveChoice count={left} blocked={sendBlocked} busy={busy} problem={error}
            onSendAndResolve={() => onSendAndResolve?.()} onResolve={resolve} onCancel={() => setAsking(false)} /> : null}
          <div className="review-card-foot">{box}</div>
        </>
      ) : (
        <div className="review-card-foot">{box}</div>
      )}
    </section>
  );
}
