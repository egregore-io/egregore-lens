import {
  forwardRef,
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
} from "react";
import {
  CircleHelp,
  CircleSlash,
  FileClock,
  Info,
  Lock,
  RadioTower,
  RotateCw,
  Send,
  SquareTerminal,
  Terminal,
  TriangleAlert,
  UserRound,
  type LucideIcon,
} from "lucide-react";
import {
  Button,
  Disclosure,
  Identicon,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Select,
  Textarea,
  TooltipContent,
  TooltipProvider,
  TooltipRoot,
  TooltipTrigger,
} from "@/ui/design/primitives";
import { formatRelativeTime } from "@/ui/design/utils/relativeTime";
import { Chip } from "@/ui/design/patterns";
import type {
  CommentEntryView,
  CommentProvenance,
  CommentRecipientInput,
  CommentRecipientView,
  CommentSubjectInput,
  CommentThreadView,
} from "@/ports/comments/CommentsPort";
import type { CommentDeliveryTarget } from "@/ports/comments/CommentDeliveryPort";
import { agentDisplayName } from "@/ports/comments/CommentDeliveryPort";
import {
  KEPT_DRAFT_LABEL,
  NOT_SENT_MARKER,
  NOT_SENT_TOOLTIP,
  RELAY_PROVENANCE_LABEL,
  SCRIPT_PROVENANCE_LABEL,
  REPLY_DOOR_PROVENANCE_NOTE,
  REPLY_DOOR_TOOLTIP,
  STORE_DETAILS_LABEL,
  STORE_READ_ONLY_TEXT,
  SAVE_ONLY_OPTION,
  SEND_TO_LABEL,
  STORE_UNAVAILABLE_TEXT,
  UNKNOWN_AUTHOR_NAME,
  UNRECOGNISED_SOURCE_TEXT,
  deliveryLine,
  fullTime,
  hasRecordedReceipt,
  isoTime,
  lineRangeLabel,
  replyDoorAuthorText,
  sendingWords,
  targetStateWord,
} from "./commentFormat";
import type { CommentDeliveryIssue, CommentDeliveryRequest, CommentNotice } from "./useCommentThreads";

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
  if (subject.kind === "file") {
    const placement = subject.placement;
    return (
      <div className="lens-comments-subject" data-kind="file" aria-label="Comment subject">
        <div className="lens-comments-subject-line">
          <span className="lens-comments-subject-path" title={subject.path}>
            {subject.path}
          </span>
          {placement ? (
            <span className="lens-comments-subject-range">
              {lineRangeLabel({ startLine: placement.startLine, endLine: placement.endLine })}
            </span>
          ) : null}
        </div>
        {placement?.quote ? (
          <blockquote className="lens-comments-subject-quote">{placement.quote}</blockquote>
        ) : null}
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
  // A refused store's outcome (a write not saved) stays visible as plain
  // text: the panel's announcer already speaks for that one refusal.
  if (notice.code === "store_unavailable") {
    return (
      <div className="lens-comments-notice" data-tone="read-only">
        <span>{notice.message}</span>
        {notice.detail ? <span className="lens-comments-notice-detail">{notice.detail}</span> : null}
      </div>
    );
  }
  return (
    <div className="lens-comments-notice" data-tone={tone} role={tone === "error" ? "alert" : "status"}>
      <span>{notice.message}</span>
      {notice.detail ? <span className="lens-comments-notice-detail">{notice.detail}</span> : null}
    </div>
  );
}

/** The gap an explanation popover keeps from the window edge (the `--lens-space-2` step). */
const EXPLAIN_EDGE_GAP_PX = 8;

/**
 * Focus an element by script with Lens's visible ring: script focus after a
 * mouse click does not match `:focus-visible`, so `data-focus-ring` carries
 * the ring until the element loses focus.
 */
export function focusWithRing(element: HTMLElement): void {
  element.setAttribute("data-focus-ring", "auto");
  element.addEventListener("blur", () => element.removeAttribute("data-focus-ring"), { once: true });
  element.focus({ focusVisible: true } as FocusOptions);
}

/** What a caller may do with an explanation button it must move focus to. */
export type ExplainButtonHandle = {
  button: () => HTMLButtonElement | null;
  /** Focus it as the app (not the person) did: a visible ring, no tooltip. */
  focusAutomatically: () => void;
};

/**
 * An icon button whose meaning is in its accessible name and in a tooltip on
 * a deliberate hover or keyboard focus, and whose explanation opens in a
 * popover on click, Enter or Space (a native button). Escape closes the
 * popover and focus returns to the button without reopening the tooltip, so a
 * second Escape is the host's. Nothing it says is hover-only, and a tooltip
 * that repeats the name is never attached as the button's description.
 */
function CommentExplainButton({
  icon: Icon,
  name,
  tooltip,
  title,
  provenance,
  handleRef,
  children,
}: {
  icon: LucideIcon;
  /** Accessible name: states the meaning on its own. */
  name: string;
  /** Hover and focus text. */
  tooltip: string;
  /** The popover's first line, which labels it. */
  title: string;
  /** Which provenance case the icon stands for (entry rows only). */
  provenance?: Exclude<CommentProvenance, "local">;
  /** For a caller that must move focus to the button. */
  handleRef?: Ref<ExplainButtonHandle>;
  children?: ReactNode;
}) {
  const titleId = useId();
  // A hint that says something the name does not (the door's) is the
  // button's one description: a stable id, rendered with the button from its
  // first render, never the tooltip. A hint equal to the name is visual only.
  const hintId = useId();
  const describes = tooltip !== name;
  const buttonEl = useRef<HTMLButtonElement>(null);
  const [tipOpen, setTipOpen] = useState(false);
  // The next focus is not deliberate (restored by the closing popover, or
  // moved here by the app): no tooltip for it. It expires after this task.
  const quietFocus = useRef(false);
  const quiet = () => {
    quietFocus.current = true;
    queueMicrotask(() => {
      quietFocus.current = false;
    });
  };
  useImperativeHandle(
    handleRef,
    () => ({
      button: () => buttonEl.current,
      focusAutomatically: () => {
        const element = buttonEl.current;
        if (!element) return;
        quiet();
        focusWithRing(element);
      },
    }),
    [],
  );
  return (
    <TooltipProvider>
      <Popover>
        <TooltipRoot
          open={tipOpen}
          onOpenChange={(next) => {
            if (next && quietFocus.current) {
              quietFocus.current = false;
              return;
            }
            setTipOpen(next);
          }}
        >
          <TooltipTrigger asChild>
            <PopoverTrigger asChild>
              <Button
                ref={buttonEl}
                variant="ghost"
                size="icon-xs"
                className="lens-comments-mark"
                aria-label={name}
                data-provenance={provenance}
                // Set on the button itself, so it overrides the tooltip's own
                // aria-describedby: the stable hint, or none at all.
                aria-describedby={describes ? hintId : undefined}
              >
                <Icon aria-hidden="true" className="lens-comments-mark-icon" />
              </Button>
            </PopoverTrigger>
          </TooltipTrigger>
          {/* Visual only: aria-hidden covers the text and Radix's role="tooltip" copy. */}
          <TooltipContent aria-hidden="true">{tooltip}</TooltipContent>
        </TooltipRoot>
        <PopoverContent
          align="start"
          collisionPadding={EXPLAIN_EDGE_GAP_PX}
          className="lens-comments-explain"
          aria-labelledby={titleId}
          onCloseAutoFocus={quiet}
        >
          <p id={titleId} className="lens-comments-explain-title">
            {title}
          </p>
          {children}
        </PopoverContent>
      </Popover>
      {describes ? (
        <span id={hintId} className="lens-comments-sr-only">
          {tooltip}
        </span>
      ) : null}
    </TooltipProvider>
  );
}

/** A standalone icon: its meaning is its accessible name and its tooltip (hover and focus). */
function CommentHintMark({ icon: Icon, label }: { icon: LucideIcon; label: string }) {
  return (
    <TooltipProvider>
      <TooltipRoot>
        <TooltipTrigger asChild>
          <span
            role="img"
            aria-label={label}
            // One accessible name: the tooltip says the same, so it is not a description.
            aria-describedby={undefined}
            tabIndex={0}
            className="lens-comments-hint-mark"
          >
            <Icon aria-hidden="true" className="lens-comments-mark-icon" />
          </span>
        </TooltipTrigger>
        {/* Visual only: the label is already the accessible name. */}
        <TooltipContent aria-hidden="true">{label}</TooltipContent>
      </TooltipRoot>
    </TooltipProvider>
  );
}

/**
 * The author's avatar, decorative beside the name. An agent row draws the
 * identicon from the stored author id (else the label); a door reply's is
 * muted, so a captured recipient's mark never reads as verified authorship.
 * The user gets a neutral user glyph; an unrecognised row a placeholder.
 */
export function CommentAuthorAvatar({ author }: { author: CommentEntryView["author"] }) {
  if (author.kind === "agent" || author.kind === "reply_door") {
    return (
      <span
        className="lens-comments-avatar"
        data-avatar="identicon"
        data-tone={author.kind === "reply_door" ? "muted" : undefined}
        aria-hidden="true"
      >
        <Identicon seed={author.id || author.label} className="lens-comments-avatar-mark" />
      </span>
    );
  }
  const user = author.kind === "user";
  const Glyph = user ? UserRound : CircleHelp;
  return (
    <span className="lens-comments-avatar" data-avatar={user ? "user" : "unknown"} aria-hidden="true">
      <Glyph aria-hidden="true" className="lens-comments-avatar-glyph" />
    </span>
  );
}

/** One icon per non-user provenance case, distinct by shape and by name. */
function CommentProvenanceMark({ author, provenance }: Pick<CommentEntryView, "author" | "provenance">) {
  switch (provenance) {
    case "script":
      return (
        <CommentExplainButton
          icon={Terminal}
          provenance="script"
          name={SCRIPT_PROVENANCE_LABEL}
          tooltip={SCRIPT_PROVENANCE_LABEL}
          title={SCRIPT_PROVENANCE_LABEL}
        />
      );
    case "relay":
      return (
        <CommentExplainButton
          icon={RadioTower}
          provenance="relay"
          name={RELAY_PROVENANCE_LABEL}
          tooltip={RELAY_PROVENANCE_LABEL}
          title={RELAY_PROVENANCE_LABEL}
        />
      );
    case "reply_door":
      return (
        <CommentExplainButton
          icon={SquareTerminal}
          provenance="reply_door"
          name={replyDoorAuthorText(author.label)}
          tooltip={REPLY_DOOR_TOOLTIP}
          title={REPLY_DOOR_TOOLTIP}
        >
          <p className="lens-comments-explain-note">{REPLY_DOOR_PROVENANCE_NOTE}</p>
        </CommentExplainButton>
      );
    case "unrecognised":
      return (
        <CommentExplainButton
          icon={TriangleAlert}
          provenance="unrecognised"
          name={UNRECOGNISED_SOURCE_TEXT}
          tooltip={UNRECOGNISED_SOURCE_TEXT}
          title={UNRECOGNISED_SOURCE_TEXT}
        />
      );
    default:
      return null;
  }
}

/**
 * One comment: avatar, name, provenance icon, time and alias. It follows the
 * port's explicit provenance cases: the user (no icon), a verified relay
 * agent, a reply for a recipient via the Lens reply command, or an
 * unrecognised source (shown as "Unknown"; no stored label is shown).
 */
export function CommentEntryRow({
  entry,
  delivery,
}: {
  entry: CommentEntryView;
  /** The host's delivery line for this comment (sending to an agent), else the plain note. */
  delivery?: ReactNode;
}) {
  const { author } = entry;
  const kind = author.kind;
  return (
    <li className="lens-comments-entry" data-author={kind} aria-label={`Comment ${entry.alias}`}>
      <div className="lens-comments-entry-head">
        <span className="lens-comments-entry-who">
          <CommentAuthorAvatar author={author} />
          <span className="lens-comments-author">
            {kind === "unrecognised" ? UNKNOWN_AUTHOR_NAME : author.label}
          </span>
          <CommentProvenanceMark author={author} provenance={entry.provenance} />
        </span>
        <span className="lens-comments-entry-meta">
          <time
            className="lens-comments-time"
            dateTime={isoTime(entry.createdAt)}
            title={fullTime(entry.createdAt)}
          >
            {formatRelativeTime(entry.createdAt)}
          </time>
          <span className="lens-comments-entry-alias">{entry.alias}</span>
        </span>
      </div>
      <p className="lens-comments-body">{entry.body}</p>
      {entry.provenance === "local" ? (delivery ?? <CommentDeliveryNote entry={entry} />) : null}
    </li>
  );
}

/**
 * The panel's one announcer: a polite, atomic status region that is always
 * rendered, empty until the store is refused, and then holds the full
 * sentences and the backend's reason. Updating text in a region that already
 * exists is what screen readers announce reliably; nothing interactive is in
 * it. Visually hidden: the banner below is what is seen.
 */
export function CommentStoreAnnouncer({ reason }: { reason: string | null }) {
  return (
    <div className="lens-comments-announcer lens-comments-sr-only" role="status" aria-live="polite" aria-atomic="true">
      {reason === null ? null : (
        <>
          <span>{STORE_UNAVAILABLE_TEXT}</span> <span>{reason}</span>
        </>
      )}
    </div>
  );
}

/**
 * A refused comment store, compact and seen: a lock, "Comments are
 * read-only" and the info button, whose popover shows the full sentences and
 * the backend's reason. Not a live region (`CommentStoreAnnouncer` is).
 */
export const CommentStoreReadOnly = forwardRef<ExplainButtonHandle, { reason: string }>(
  function CommentStoreReadOnly({ reason }, infoRef) {
    return (
      <div className="lens-comments-unavailable" data-reason="store">
        <Lock aria-hidden="true" data-icon="lock" className="lens-comments-state-icon" />
        <span className="lens-comments-unavailable-text">{STORE_READ_ONLY_TEXT}</span>
        <CommentExplainButton
          icon={Info}
          name={STORE_DETAILS_LABEL}
          tooltip={STORE_DETAILS_LABEL}
          title={STORE_READ_ONLY_TEXT}
          handleRef={infoRef}
        >
          <p className="lens-comments-explain-note">{STORE_UNAVAILABLE_TEXT}</p>
          <p className="lens-comments-explain-detail">{reason}</p>
        </CommentExplainButton>
      </div>
    );
  },
);

/** An unavailable subject (or no comments port): its own words, with a distinct icon. */
export function CommentUnavailableLine({ text, reason }: { text: string; reason: "subject" | "port" }) {
  return (
    <p className="lens-comments-unavailable" data-reason={reason} role="status">
      <CircleSlash aria-hidden="true" className="lens-comments-state-icon" />
      <span>{text}</span>
    </p>
  );
}

/** A draft kept while comments are read-only: shown with a lock, never sendable from here. */
export function CommentKeptDraft({ text }: { text: string }) {
  if (!text.trim()) return null;
  return (
    <div className="lens-comments-draft-kept" role="note" aria-label={KEPT_DRAFT_LABEL}>
      <CommentHintMark icon={Lock} label={KEPT_DRAFT_LABEL} />
      <p className="lens-comments-draft-kept-text">{text}</p>
    </div>
  );
}

/** What a host that can send offers on one of the user's comments. */
export type CommentDeliveryControls = {
  nameForRecipient: (recipient: CommentRecipientInput) => string;
  /** The target's label while a send is out, else `null`. */
  sendingTo: string | null;
  /** A send's outcome that is not a receipt. */
  notice: CommentDeliveryIssue | null;
  /** The linked PM and the composer's chosen target, once each. */
  sendTargets: readonly CommentDeliveryTarget[];
  /** False when the thread is closed or comments are read-only. */
  canAct: boolean;
  onDeliver: (request: CommentDeliveryRequest) => void;
};

function DeliveryIssue({
  summary,
  detail,
  retry,
}: {
  summary: string;
  detail: string;
  retry: ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  return (
    <div className="lens-comments-delivery-row">
      <span className="lens-comments-delivery-mark" data-tone="warning" title={detail || undefined}>
        <TriangleAlert aria-hidden="true" className="lens-comments-mark-icon" />
        {summary}
      </span>
      {retry}
      {detail && (
        <Button
          variant="ghost"
          size="xs"
          aria-expanded={expanded}
          aria-controls={detailsId}
          onClick={() => setExpanded((previous) => !previous)}
        >
          Details
        </Button>
      )}
      {expanded && <span id={detailsId} className="lens-comments-delivery-detail">{detail}</span>}
    </div>
  );
}

/**
 * A user comment's delivery, in words (C40 rule 4): saved and not sent, the
 * send in progress, or each recipient's record with its receipt or reason.
 * With `controls`, an unsent comment offers "send to the chosen target" and
 * a failed or unconfirmed record offers Retry; an admitted recipient with no
 * receipt yet (a send that was interrupted) is listed, never shown as sent.
 */
export function CommentDeliveryNote({
  entry,
  controls,
}: {
  entry: CommentEntryView;
  controls?: CommentDeliveryControls;
}) {
  if (controls?.sendingTo) {
    return (
      <p className="lens-comments-delivery" role="status">
        {sendingWords(controls.sendingTo)}
      </p>
    );
  }
  const retryButton = (request: CommentDeliveryRequest) => controls?.canAct && (
    <Button
      variant="ghost"
      size="xs"
      className="lens-comments-delivery-action"
      aria-label={`Send ${entry.alias} to ${request.kind === "target" ? request.target.label : request.displayLabel} again`}
      onClick={() => controls.onDeliver(request)}
    >
      <RotateCw aria-hidden="true" className="lens-comments-mark-icon" />
      Retry
    </Button>
  );
  const issue = controls?.notice;
  const retryId = issue?.request.kind === "retry" ? issue.request.threadRecipientId : undefined;
  // Another view may have recovered the missing receipt since this send failed.
  const accepted = entry.delivery.some((row) => row.threadRecipientId === retryId && row.state === "accepted_by_bus");
  const notice = issue && !accepted && (
    <DeliveryIssue summary={issue.summary} detail={issue.detail} retry={retryButton(issue.request)} />
  );
  const listed = controls ? entry.delivery.length > 0 : hasRecordedReceipt(entry.delivery);
  if (!listed) {
    if (notice) return notice;
    return (
      <div className="lens-comments-delivery-row">
        <span className="lens-comments-delivery-mark" title={NOT_SENT_TOOLTIP}>
          <FileClock aria-hidden="true" className="lens-comments-mark-icon" />
          {NOT_SENT_MARKER}
        </span>
        {controls?.canAct && controls.sendTargets.map((target) => (
          <Button
            key={target.linkId}
            variant="ghost"
            size="xs"
            className="lens-comments-delivery-action"
            aria-label={`Send ${entry.alias} to ${target.label}`}
            onClick={() => controls.onDeliver({ kind: "target", target })}
          >
            <Send aria-hidden="true" className="lens-comments-mark-icon" />
            Send to {target.label}
          </Button>
        ))}
      </div>
    );
  }
  const records = notice ? entry.delivery.filter((record) => record.threadRecipientId !== retryId) : entry.delivery;
  return (
    <>
      {records.length > 0 && (
        <ul className="lens-comments-delivery" aria-label={`Delivery records for ${entry.alias}`}>
          {records.map((record) => {
            const displayLabel = agentDisplayName(record.recipientLabel, record.targetId, record.recipient?.kind)
              ?? (record.recipient && controls?.nameForRecipient(record.recipient)) ?? "Agent";
            const retry = record.threadRecipientId !== null && record.state !== "accepted_by_bus" && record.state !== "not_sent"
              ? retryButton({ kind: "retry", threadRecipientId: record.threadRecipientId, label: record.recipientLabel, displayLabel })
              : null;
            return (
              <li key={record.snapshotId} className="lens-comments-delivery-record">
                {record.state === "failed" || record.state === "unknown" ? (
                  <DeliveryIssue
                    summary={record.state === "failed" ? "Not sent" : deliveryLine(record, displayLabel)}
                    detail={record.detail}
                    retry={retry}
                  />
                ) : (
                  record.state === "accepted_by_bus" ? (
                    <span className="lens-comments-delivery-sent" title={deliveryLine(record, displayLabel)}>
                      <span aria-hidden="true">✓</span> {displayLabel}
                    </span>
                  ) : (
                    <><span>{deliveryLine(record, displayLabel)}</span>{retry}</>
                  )
                )}
              </li>
            );
          })}
        </ul>
      )}
      {notice}
    </>
  );
}

/**
 * Who Send goes to (C40 "Sending to an agent"): the subject's linked agents,
 * first "Save only". Shown before every send; never a hidden default.
 */
export function CommentTargetPicker({
  targets,
  value,
  onChange,
}: {
  targets: readonly CommentDeliveryTarget[];
  value: string | undefined;
  onChange: (linkId: string) => void;
}) {
  // Link ids cannot contain surrounding whitespace. An unselected picker
  // must distinguish waiting for its first read from an explicit Save only.
  const pendingValue = " ";
  return (
    <span className="lens-comments-target">
      <Send aria-hidden="true" className="lens-comments-mark-icon" />
      <Select
        className="lens-comments-target-select"
        aria-label={SEND_TO_LABEL}
        value={value ?? pendingValue}
        onChange={(event) => onChange(event.target.value)}
      >
        {value === undefined && <option value={pendingValue} disabled hidden>…</option>}
        <option value="">{SAVE_ONLY_OPTION}</option>
        {targets.map((target) => {
          const word = targetStateWord(target.state);
          return (
            <option key={target.linkId} value={target.linkId}>
              {word ? `${target.label} (${word})` : target.label}
            </option>
          );
        })}
      </Select>
    </span>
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
    return <p className="lens-comments-recipients">Could not read this comment thread's recipients.</p>;
  }
  if (!recipients.length) return null;
  return (
    <div className="lens-comments-recipients" role="group" aria-label="Selected recipients">
      {recipients.map((recipient) => (
        <Chip key={recipient.id} title={recipient.targetId}>
          <Identicon seed={recipient.targetId} className="lens-comments-avatar" />
          {recipient.label}
        </Chip>
      ))}
    </div>
  );
}

export type CommentComposerProps = {
  label: string;
  sendLabel: string;
  /** Compact presentation names the recipient on the action itself. */
  sendText?: string;
  placeholder?: string;
  value: string;
  busy: boolean;
  acknowledgement: string | null;
  onChange: (text: string) => void;
  onSend: () => void;
  onCancel?: () => void;
  /** The target picker, shown beside Send when the host can send to agents. */
  target?: ReactNode;
  /** A quiet line under the row (why there is no agent to send to). */
  note?: string | null;
};

export const CommentComposer = forwardRef<HTMLTextAreaElement, CommentComposerProps>(
  function CommentComposer(
    { label, sendLabel, sendText, placeholder, value, busy, acknowledgement, onChange, onSend, onCancel, target, note },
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
          placeholder={placeholder ?? "Write a comment"}
          rows={3}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={onKeyDown}
        />
        <div className="lens-comments-composer-row">
          {!sendText && <span className="lens-comments-hint">Ctrl+Enter</span>}
          {onCancel ? (
            <Button variant="ghost" size="xs" onClick={onCancel}>
              Cancel
            </Button>
          ) : null}
          {!sendText && target}
          <Button size="xs" variant={sendText ? "primary" : "default"} disabled={!canSend} aria-label={sendLabel} onClick={onSend}>
            {sendText ?? "Send"}
          </Button>
          {sendText && target}
        </div>
        {note ? <p className="lens-comments-hint">{note}</p> : null}
        <p className="lens-comments-ack" role="status" aria-live="polite">
          {acknowledgement ?? ""}
        </p>
      </div>
    );
  },
);

export function CommentEntryList({
  entries,
  entryDelivery,
}: {
  entries: readonly CommentEntryView[];
  entryDelivery?: (entry: CommentEntryView) => ReactNode;
}) {
  if (!entries.length) return <p className="lens-comments-empty">No comments in this comment thread yet.</p>;
  return (
    <ol className="lens-comments-entries">
      {entries.map((entry) => (
        <CommentEntryRow
          key={entry.id}
          entry={entry}
          delivery={entryDelivery && entry.provenance === "local" ? entryDelivery(entry) : undefined}
        />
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
  entryDelivery,
  preview = false,
  initiallyExpanded = false,
  previewActions,
}: {
  thread: CommentThreadView;
  entries: readonly CommentEntryView[];
  recipients: readonly CommentRecipientView[];
  recipientsError: string | null;
  error: CommentNotice | null;
  actions?: ReactNode;
  composer?: ReactNode;
  earlier?: ReactNode;
  /** The host's delivery line for each of the user's comments. */
  entryDelivery?: (entry: CommentEntryView) => ReactNode;
  preview?: boolean;
  initiallyExpanded?: boolean;
  previewActions?: ReactNode;
}) {
  const head = (
    <div className="lens-comments-thread-head">
      <CopyAlias alias={thread.alias} what="comment thread" />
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
      <CommentEntryList entries={entries} entryDelivery={entryDelivery} />
    </>
  );
  const feedback = error ? <CommentNoticeLine notice={error} /> : null;
  if (preview) {
    const latest = entries.at(-1);
    return (
      <article className="lens-comments-discussion-thread" aria-label={`Comment thread ${thread.alias}`}>
        <Disclosure
          className="lens-comments-fold lens-comments-preview"
          defaultOpen={initiallyExpanded}
          label={<>
            <span className="lens-comments-state">Discuss · {thread.entryCount}</span>
            {thread.state === "closed" && <span className="lens-comments-state" data-state="closed">Closed</span>}
            {latest && <>
              <span className="lens-comments-preview-author"
                title={latest.author.kind === "reply_door" ? replyDoorAuthorText(latest.author.label) : undefined}>
                {latest.author.kind === "unrecognised" ? UNKNOWN_AUTHOR_NAME : latest.author.label}
              </span>
              <span className="lens-comments-preview-text">{latest.body}</span>
            </>}
          </>}
        >
          {head}
          {body}
        </Disclosure>
        {previewActions && <span className="lens-comments-preview-actions">{previewActions}</span>}
        {feedback}
        {composer}
      </article>
    );
  }
  if (thread.state === "closed") {
    return (
      <article className="lens-comments-thread" data-state="closed" aria-label={`Comment thread ${thread.alias}`}>
        <Disclosure
          className="lens-comments-fold"
          defaultOpen={false}
          label={`${thread.alias} closed`}
          meta={commentCountLabel(thread.entryCount)}
        >
          {head}
          {body}
          {feedback}
          {composer}
        </Disclosure>
      </article>
    );
  }
  return (
    <article className="lens-comments-thread" data-state="open" aria-label={`Comment thread ${thread.alias}`}>
      {head}
      {body}
      {feedback}
      {composer}
    </article>
  );
}

/**
 * Focus a textarea once it exists, for New thread and Reopen. While
 * `enabled` is false (comments are read-only) a request is retired, not kept,
 * so a later recovery never pulls focus back into a composer.
 */
export function useFocusRequest(enabled = true) {
  const targets = useRef(new Map<string, HTMLTextAreaElement>());
  const [request, setRequest] = useState<string | null>(null);
  useEffect(() => {
    if (!request) return;
    if (!enabled) {
      setRequest(null);
      return;
    }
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
