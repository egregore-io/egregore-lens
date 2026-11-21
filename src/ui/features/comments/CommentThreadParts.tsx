import {
  forwardRef,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { Button, Disclosure, Textarea } from "@/ui/design/primitives";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import type {
  CommentEntryView,
  CommentRecipientView,
  CommentSubjectInput,
  CommentThreadView,
} from "@/ports/comments/CommentsPort";
import {
  KEPT_DRAFT_LABEL,
  NOT_SENT_MARKER,
  REPLY_DOOR_PROVENANCE_NOTE,
  UNRECOGNISED_SOURCE_TEXT,
  deliveryWords,
  fullTime,
  hasRecordedReceipt,
  isoTime,
  lineRangeLabel,
  replyDoorAuthorText,
} from "./commentFormat";
import type { CommentNotice } from "./useCommentThreads";

/** Informational only: it never reads, opens or fetches what it names. */
export function CommentSubjectChip({ subject }: { subject: CommentSubjectInput }) {
  if (subject.kind === "task") {
    return (
      <div className="lens-comments-subject" data-kind="task" aria-label="Comment subject">
        <span className="lens-comments-subject-alias">{subject.alias || "Task"}</span>
        <span className="lens-comments-subject-title">{subject.title || "Untitled task"}</span>
      </div>
    );
  }
  return (
    <div className="lens-comments-subject" data-kind="file_range" aria-label="Comment subject">
      <div className="lens-comments-subject-line">
        <span className="lens-comments-subject-path" title={subject.path}>
          {subject.path}
        </span>
        <span className="lens-comments-subject-range">{lineRangeLabel(subject.range)}</span>
      </div>
      <blockquote className="lens-comments-subject-quote">{subject.quote}</blockquote>
    </div>
  );
}

export function CopyAlias({ alias, what }: { alias: string; what: string }) {
  const [copied, setCopied] = useState<"copied" | "failed" | null>(null);
  useEffect(() => {
    if (!copied) return;
    const handle = window.setTimeout(() => setCopied(null), 1500);
    return () => window.clearTimeout(handle);
  }, [copied]);
  return (
    <span className="lens-comments-copy">
      <Button
        variant="ghost"
        size="xs"
        className="lens-comments-alias-button"
        title={`Copy ${alias}`}
        aria-label={`Copy ${what} alias ${alias}`}
        onClick={() => {
          const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard;
          if (!clipboard?.writeText) {
            setCopied("failed");
            return;
          }
          clipboard.writeText(alias).then(
            () => setCopied("copied"),
            () => setCopied("failed"),
          );
        }}
      >
        {alias}
      </Button>
      <span className="lens-comments-copy-status" role="status">
        {copied === "copied" ? "Copied" : copied === "failed" ? "Copy failed" : ""}
      </span>
    </span>
  );
}

export function CommentNoticeLine({
  notice,
  tone = "error",
}: {
  notice: CommentNotice;
  tone?: "error" | "info";
}) {
  return (
    <div className="lens-comments-notice" data-tone={tone} role={tone === "error" ? "alert" : "status"}>
      <span>{notice.message}</span>
      {notice.detail ? <span className="lens-comments-notice-detail">{notice.detail}</span> : null}
    </div>
  );
}

/**
 * One comment. Its author line follows the port's explicit provenance cases:
 * the user, a verified relay agent, a reply for a recipient via the Lens reply
 * command (with its provenance note), or an unrecognised source (no stored
 * label is shown as an identity).
 */
export function CommentEntryRow({ entry }: { entry: CommentEntryView }) {
  const kind = entry.author.kind;
  const [noteOpen, setNoteOpen] = useState(false);
  const noteId = useId();
  const door = kind === "reply_door";
  return (
    <li className="lens-comments-entry" data-author={kind} aria-label={`Comment ${entry.alias}`}>
      <div className="lens-comments-entry-head">
        <span className="lens-comments-author">
          {door
            ? replyDoorAuthorText(entry.author.label)
            : kind === "unrecognised"
              ? UNRECOGNISED_SOURCE_TEXT
              : entry.author.label}
        </span>
        {kind === "agent" ? <span className="lens-comments-badge">Agent, via relay</span> : null}
        {door ? (
          <Button
            variant="ghost"
            size="xs"
            className="lens-comments-provenance-toggle"
            aria-expanded={noteOpen}
            aria-controls={noteId}
            onClick={() => setNoteOpen((open) => !open)}
          >
            About this reply
          </Button>
        ) : null}
        <time
          className="lens-comments-time"
          dateTime={isoTime(entry.createdAt)}
          title={fullTime(entry.createdAt)}
        >
          {formatRelativeTime(entry.createdAt)}
        </time>
        <span className="lens-comments-entry-alias">{entry.alias}</span>
      </div>
      {door ? (
        <p id={noteId} className="lens-comments-provenance-note" hidden={!noteOpen}>
          {REPLY_DOOR_PROVENANCE_NOTE}
        </p>
      ) : null}
      <p className="lens-comments-body">{entry.body}</p>
      {entry.provenance === "local" ? <CommentDeliveryNote entry={entry} /> : null}
    </li>
  );
}

/** A draft kept while comments are read-only: shown, never sendable from here. */
export function CommentKeptDraft({ text }: { text: string }) {
  if (!text.trim()) return null;
  return (
    <div className="lens-comments-draft-kept" role="note" aria-label={KEPT_DRAFT_LABEL}>
      <span className="lens-comments-draft-kept-label">{KEPT_DRAFT_LABEL}</span>
      <p className="lens-comments-draft-kept-text">{text}</p>
    </div>
  );
}

function CommentDeliveryNote({ entry }: { entry: CommentEntryView }) {
  if (!hasRecordedReceipt(entry.delivery)) {
    return <p className="lens-comments-delivery">{NOT_SENT_MARKER}</p>;
  }
  return (
    <ul className="lens-comments-delivery" aria-label={`Delivery records for ${entry.alias}`}>
      {entry.delivery.map((recipient, index) => (
        <li key={`${recipient.recipientLabel}-${index}`}>
          {recipient.recipientLabel}: {deliveryWords(recipient.state)}
        </li>
      ))}
    </ul>
  );
}

export function CommentRecipientSelection({
  recipients,
  error,
}: {
  recipients: readonly CommentRecipientView[];
  error: string | null;
}) {
  if (error) {
    return <p className="lens-comments-recipients">Could not read this thread's recipients.</p>;
  }
  if (!recipients.length) return null;
  return (
    <p className="lens-comments-recipients">
      <span className="lens-comments-recipients-label">Selected for this thread:</span>{" "}
      {recipients.map((recipient, index) => (
        <span key={recipient.id} className="lens-comments-recipient">
          {index ? ", " : ""}
          {recipient.label}
          {recipient.kind ? ` (${recipient.kind})` : ""}
        </span>
      ))}
    </p>
  );
}

export type CommentComposerProps = {
  label: string;
  sendLabel: string;
  value: string;
  busy: boolean;
  acknowledgement: string | null;
  onChange: (text: string) => void;
  onSend: () => void;
  onCancel?: () => void;
};

export const CommentComposer = forwardRef<HTMLTextAreaElement, CommentComposerProps>(
  function CommentComposer(
    { label, sendLabel, value, busy, acknowledgement, onChange, onSend, onCancel },
    ref,
  ) {
    const canSend = Boolean(value.trim()) && !busy;
    const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
      if (event.key !== "Enter" || !(event.ctrlKey || event.metaKey)) return;
      event.preventDefault();
      if (canSend) onSend();
    };
    return (
      <div className="lens-comments-composer">
        <Textarea
          ref={ref}
          className="lens-comments-input"
          aria-label={label}
          placeholder="Write a comment"
          rows={3}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={onKeyDown}
        />
        <div className="lens-comments-composer-row">
          <span className="lens-comments-hint">Ctrl+Enter</span>
          {onCancel ? (
            <Button variant="ghost" size="xs" onClick={onCancel}>
              Cancel
            </Button>
          ) : null}
          <Button size="xs" disabled={!canSend} aria-label={sendLabel} onClick={onSend}>
            Send
          </Button>
        </div>
        <p className="lens-comments-ack" role="status" aria-live="polite">
          {acknowledgement ?? ""}
        </p>
      </div>
    );
  },
);

export function CommentEntryList({ entries }: { entries: readonly CommentEntryView[] }) {
  if (!entries.length) return <p className="lens-comments-empty">No comments in this thread yet.</p>;
  return (
    <ol className="lens-comments-entries">
      {entries.map((entry) => (
        <CommentEntryRow key={entry.id} entry={entry} />
      ))}
    </ol>
  );
}

export function commentCountLabel(count: number): string {
  return count === 1 ? "1 comment" : `${count} comments`;
}

/** A thread card. Open threads are expanded; closed threads are folded and read-only. */
export function CommentThreadCard({
  thread,
  entries,
  recipients,
  recipientsError,
  error,
  actions,
  composer,
  earlier,
}: {
  thread: CommentThreadView;
  entries: readonly CommentEntryView[];
  recipients: readonly CommentRecipientView[];
  recipientsError: string | null;
  error: CommentNotice | null;
  actions?: ReactNode;
  composer?: ReactNode;
  earlier?: ReactNode;
}) {
  const head = (
    <div className="lens-comments-thread-head">
      <CopyAlias alias={thread.alias} what="thread" />
      <span className="lens-comments-state" data-state={thread.state}>
        {thread.state === "open" ? "Open" : "Closed"}
      </span>
      {thread.title ? <span className="lens-comments-thread-title">{thread.title}</span> : null}
      <span className="lens-comments-count">{commentCountLabel(thread.entryCount)}</span>
      <span className="lens-comments-thread-actions">{actions}</span>
    </div>
  );
  const body = (
    <>
      <CommentRecipientSelection recipients={recipients} error={recipientsError} />
      {earlier}
      <CommentEntryList entries={entries} />
      {error ? <CommentNoticeLine notice={error} /> : null}
      {composer}
    </>
  );
  if (thread.state === "closed") {
    return (
      <article className="lens-comments-thread" data-state="closed" aria-label={`Thread ${thread.alias}`}>
        <Disclosure
          className="lens-comments-fold"
          defaultOpen={false}
          label={`${thread.alias} closed`}
          meta={commentCountLabel(thread.entryCount)}
        >
          {head}
          {body}
        </Disclosure>
      </article>
    );
  }
  return (
    <article className="lens-comments-thread" data-state="open" aria-label={`Thread ${thread.alias}`}>
      {head}
      {body}
    </article>
  );
}

/** Focus a textarea once it exists, for New thread and Reopen. */
export function useFocusRequest() {
  const targets = useRef(new Map<string, HTMLTextAreaElement>());
  const [request, setRequest] = useState<string | null>(null);
  useEffect(() => {
    if (!request) return;
    const target = targets.current.get(request);
    if (!target) return;
    target.focus();
    setRequest(null);
  });
  return {
    request: setRequest,
    register: (key: string) => (node: HTMLTextAreaElement | null) => {
      if (node) targets.current.set(key, node);
      else targets.current.delete(key);
    },
  };
}
